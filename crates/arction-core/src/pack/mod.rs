use crate::addressing::{all_addressing_subjects, parse_ip, IpCidr};
use crate::loader::{check_loaded_project_with_unpacked, load_semantic_project};
use crate::model::{
    BusProtocol, ByteOrder, CommunicationFile, EntityKind, Frame, FrameFields, IdFormat, Interface,
    InterfaceKind, L4Port, LengthKind, Link, LoadedProject, Network, NodeKind, Pdu, PortNetworks,
    ScheduleSlot, ScheduleTable, SendType, ServiceBinding, ServiceEndpoint, ServiceProtocol,
    SignalMapping, SocketConnection, SocketEndpoint, SocketProtocol, SomeIpConfig, SomeIpTransport,
    Sourced,
};
use crate::mutation::{
    atomic_write_checked, default_target_file, validate_target_file_matches_layer,
    validate_target_file_path, EntityRecord, MutationError, WriteObserver,
};
use crate::network_budget::{
    classify_ethernet_links, segment_vertices, PackingCompletenessIndex, SegVertex,
    SocketTopologyContext,
};
use crate::problems::{
    CheckStatus, Problem, ResolvedInterfaceRoute, RouteKind, Severity, UnpackedInterface,
};
use crate::yaml_edit::append_section_item;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::net::Ipv4Addr;
use std::path::Path;

pub const DEFAULT_AUTOPACK_FILE: &str = "communication/auto-pack.yaml";

mod allocator;
mod ethernet;
mod lin;
mod planner;
mod preview;
mod service;
mod signal;
use allocator::{alloc_entity_id, IdAllocator};
pub use preview::{apply_pack, apply_pack_guarded, apply_pack_observed, suggest_pack};
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct PackOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interface_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_file: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PlannedPackEntity {
    pub kind: EntityKind,
    pub id: String,
    pub name: String,
    pub target_file: String,
    pub interface_id: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct SkippedPackInterface {
    pub interface_id: String,
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PackFilePatch {
    pub file: String,
    pub existed: bool,
    pub content: String,
    pub patch_yaml: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackPlan {
    pub plan_revision: String,
    pub target_file: String,
    pub ordered_interface_ids: Vec<String>,
    pub entities: Vec<PlannedPackEntity>,
    pub skipped: Vec<SkippedPackInterface>,
    pub draft_yaml: String,
    pub file_patches: Vec<PackFilePatch>,
    pub preview_status: CheckStatus,
    pub preview_problems: Vec<Problem>,
    pub remaining_unpacked: Vec<UnpackedInterface>,
    pub has_conflicts: bool,
    pub conflict_messages: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackApplyOutcome {
    pub written_files: Vec<String>,
    pub created_entities: Vec<PlannedPackEntity>,
    pub status: CheckStatus,
    pub problems: Vec<Problem>,
    pub remaining_unpacked: Vec<UnpackedInterface>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PackError {
    StalePreview,
    Conflicts(Vec<String>),
    RequiresSchemaV2 { schema_version: u32 },
    ProjectLoadFailed(Vec<Problem>),
    UnknownInterface { interface_id: String },
    InvalidTargetFile { path: String, message: String },
    Mutation(MutationError),
    IoError(String),
}

impl fmt::Display for PackError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::StalePreview => write!(f, "Project or Auto-pack options changed. Refresh Preview before applying."),
            Self::Conflicts(messages) => write!(f, "Auto-pack blocked: {}", messages.join("; ")),
            Self::RequiresSchemaV2 { schema_version } => write!(
                f,
                "Auto-pack requires schema_version: 2 (project uses schema_version: {schema_version})"
            ),
            Self::ProjectLoadFailed(problems) => write!(
                f,
                "failed to load Architecture Project ({} problems)",
                problems.len()
            ),
            Self::UnknownInterface { interface_id } => {
                write!(f, "Interface '{interface_id}' not found in Architecture Project")
            }
            Self::InvalidTargetFile { path, message } => {
                write!(f, "invalid target communication file '{path}': {message}")
            }
            Self::Mutation(err) => write!(f, "{err}"),
            Self::IoError(msg) => write!(f, "I/O error: {msg}"),
        }
    }
}

impl std::error::Error for PackError {}

impl From<MutationError> for PackError {
    fn from(value: MutationError) -> Self {
        Self::Mutation(value)
    }
}

#[derive(Default)]
struct Draft {
    target_file: String,
    records: Vec<EntityRecord>,
    planned: Vec<PlannedPackEntity>,
    skipped: Vec<SkippedPackInterface>,
    conflict_messages: Vec<String>,
}

struct Planner<'a> {
    project: &'a LoadedProject,
    fn_to_node: BTreeMap<&'a str, &'a str>,
    networks_by_id: BTreeMap<&'a str, &'a Network>,
    links_by_id: BTreeMap<&'a str, &'a Link>,
    port_networks: PortNetworks<'a>,
    eth_links: BTreeSet<&'a str>,
    node_kinds: BTreeMap<&'a str, NodeKind>,
    coverage: PackingCompletenessIndex<'a>,
    pdu_lengths: BTreeMap<String, Option<u64>>,
    allocator: IdAllocator,
    pending_lin_slots: BTreeMap<String, Vec<lin::PendingLinSlot>>,
    draft: Draft,
}
fn slugify(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

fn iface_stem(iface_id: &str) -> String {
    let stripped = iface_id
        .strip_prefix("if-")
        .or_else(|| iface_id.strip_prefix("if_"))
        .unwrap_or(iface_id);
    let stem = slugify(stripped);
    if stem.is_empty() {
        "signal".to_string()
    } else {
        stem
    }
}

fn find_first_matching_node_on_route<'a>(
    start_node: &'a str,
    target_nodes: &BTreeSet<&'a str>,
    route: &ResolvedInterfaceRoute,
    links_by_id: &BTreeMap<&'a str, &'a Link>,
) -> Option<&'a str> {
    if target_nodes.contains(start_node) {
        return Some(start_node);
    }
    let mut adj: BTreeMap<SegVertex<'a>, BTreeSet<SegVertex<'a>>> = BTreeMap::new();
    for link_id in &route.traversed_links {
        let Some(link) = links_by_id.get(link_id.as_str()) else {
            continue;
        };
        let Some([u, v]) = segment_vertices(link) else {
            continue;
        };
        adj.entry(u).or_default().insert(v);
        adj.entry(v).or_default().insert(u);
    }
    let mut visited: BTreeSet<SegVertex<'a>> = BTreeSet::new();
    let mut queue: VecDeque<SegVertex<'a>> = VecDeque::new();
    visited.insert(SegVertex::Node(start_node));
    queue.push_back(SegVertex::Node(start_node));
    while let Some(curr) = queue.pop_front() {
        if let SegVertex::Node(node_id) = curr {
            if target_nodes.contains(node_id) {
                return Some(node_id);
            }
        }
        if let Some(neighbors) = adj.get(&curr) {
            for &next in neighbors {
                if visited.insert(next) {
                    queue.push_back(next);
                }
            }
        }
    }
    None
}
