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
    classify_ethernet_links, segment_vertices, socket_covered_eth_links, SegVertex,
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
const DEFAULT_VARIABLE_PDU_MAX_BYTES: u64 = 1472;
const DEFAULT_UDP_SOCKET_PORT_START: u16 = 5000;
const DEFAULT_SOMEIP_PORT_START: u16 = 30500;
const SOMEIP_SD_RESERVED_PORT: u16 = 30490;
const DEFAULT_SOMEIP_SERVICE_ID_START: u16 = 0x1001;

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

fn resolve_target_file(
    project: &LoadedProject,
    explicit: Option<&str>,
) -> Result<String, PackError> {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let clean = validate_target_file_path(raw).map_err(|err| PackError::InvalidTargetFile {
            path: raw.to_string(),
            message: err.to_string(),
        })?;
        validate_target_file_matches_layer(project, EntityKind::Pdu, &clean).map_err(|err| {
            PackError::InvalidTargetFile {
                path: clean.clone(),
                message: err.to_string(),
            }
        })?;
        return Ok(clean);
    }

    if validate_target_file_matches_layer(project, EntityKind::Pdu, DEFAULT_AUTOPACK_FILE).is_ok() {
        return Ok(DEFAULT_AUTOPACK_FILE.to_string());
    }

    default_target_file(project, EntityKind::Pdu).map_err(|err| PackError::InvalidTargetFile {
        path: DEFAULT_AUTOPACK_FILE.to_string(),
        message: err.to_string(),
    })
}

fn interface_period_ms(iface: &Interface) -> f64 {
    if let Some(hz) = iface.rate_hz.filter(|v| v.is_finite() && *v > 0.0) {
        return 1000.0 / hz;
    }
    if let Some(pb) = iface.payload_bytes.filter(|&n| n > 0) {
        let (_, peak_hz) = iface.pdu_rate_hz(Some(pb));
        if peak_hz.is_finite() && peak_hz > 0.0 {
            return 1000.0 / peak_hz;
        }
    }
    if let Some(lat) = iface.max_latency_ms.filter(|v| v.is_finite() && *v > 0.0) {
        return lat;
    }
    f64::INFINITY
}

fn round_ms(ms: f64) -> f64 {
    (ms * 1_000_000.0).round() / 1_000_000.0
}

fn valid_can_fd_length(bytes: u64) -> u64 {
    if bytes <= 8 {
        return bytes.max(1);
    }
    for dlc_len in [12, 16, 20, 24, 32, 48, 64] {
        if bytes <= dlc_len {
            return dlc_len;
        }
    }
    bytes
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

fn alloc_entity_id(prefix: &str, stem: &str, used: &mut BTreeSet<String>) -> String {
    let base = format!("{prefix}-{stem}");
    if used.insert(base.clone()) {
        return base;
    }
    let mut suffix = 2u32;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

type NodeVlanKey = (String, Option<String>, Option<u16>);
type VlanScopeKey = (Option<String>, Option<u16>);

struct IdAllocator {
    used_entity_ids: BTreeSet<String>,
    used_can_ids: BTreeMap<String, BTreeSet<i64>>,
    used_lin_ids: BTreeMap<String, BTreeSet<i64>>,
    used_someip_ids: BTreeSet<(u16, u16)>,
    node_vlan_ip: BTreeMap<NodeVlanKey, Ipv4Addr>,
    used_ips_in_scope: BTreeMap<VlanScopeKey, BTreeSet<Ipv4Addr>>,
    used_ports: BTreeSet<(Ipv4Addr, u16, SocketProtocol)>,
    next_udp_socket_port: u16,
    next_someip_port: u16,
}

type EndpointIps<'a> = (Ipv4Addr, Vec<(&'a str, Ipv4Addr)>);

impl IdAllocator {
    fn new(project: &LoadedProject, routes: &BTreeMap<String, ResolvedInterfaceRoute>) -> Self {
        let used_entity_ids = project.all_entity_ids();
        let mut used_can_ids: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
        let mut used_lin_ids: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
        for f in &project.frames {
            match f.item.fields {
                FrameFields::Can { can_id, .. } => {
                    used_can_ids
                        .entry(f.item.network.clone())
                        .or_default()
                        .insert(can_id);
                }
                FrameFields::Lin { frame_id, .. } => {
                    used_lin_ids
                        .entry(f.item.network.clone())
                        .or_default()
                        .insert(frame_id);
                }
            }
        }

        let mut used_someip_ids: BTreeSet<(u16, u16)> = BTreeSet::new();
        for sb in &project.service_bindings {
            if let Some(someip) = &sb.item.someip {
                used_someip_ids.insert((someip.service_id, someip.instance_id));
            }
        }

        let eth_net_ids: BTreeSet<&str> = project
            .networks
            .iter()
            .filter(|n| n.item.is_ethernet())
            .map(|n| n.item.id.as_str())
            .collect();
        let mut node_vlan_ip: BTreeMap<NodeVlanKey, Ipv4Addr> = BTreeMap::new();
        let mut used_ips_in_scope: BTreeMap<VlanScopeKey, BTreeSet<Ipv4Addr>> = BTreeMap::new();
        let mut used_ports: BTreeSet<(Ipv4Addr, u16, SocketProtocol)> = BTreeSet::new();
        let mut max_udp_socket_port: Option<u16> = None;
        let mut max_someip_port: Option<u16> = None;

        for subject in all_addressing_subjects(project) {
            let eff_vlan = subject.vlan_id.or_else(|| {
                subject
                    .interface_ids
                    .iter()
                    .find_map(|id| routes.get(*id).and_then(|r| r.vlan_id))
            });
            let eff_net = subject.network.or_else(|| {
                if let Some(vid) = eff_vlan {
                    let matches: Vec<&str> = project
                        .networks
                        .iter()
                        .filter(|n| {
                            n.item.is_ethernet()
                                && n.item
                                    .ethernet
                                    .as_ref()
                                    .is_some_and(|e| e.vlans.iter().any(|v| v.id == vid))
                        })
                        .map(|n| n.item.id.as_str())
                        .collect();
                    if matches.len() == 1 {
                        return Some(matches[0]);
                    }
                }
                subject.interface_ids.iter().find_map(|id| {
                    let nets: Vec<&str> = routes
                        .get(*id)?
                        .traversed_networks
                        .iter()
                        .map(String::as_str)
                        .filter(|n| eth_net_ids.contains(n))
                        .collect();
                    match nets.as_slice() {
                        [only] => Some(*only),
                        _ => None,
                    }
                })
            });

            for ep in &subject.endpoints {
                let Ok(ip) = parse_ip(ep.ip) else {
                    continue;
                };
                if !ip.is_multicast() {
                    let scope = (eff_net.map(str::to_string), eff_vlan);
                    node_vlan_ip
                        .entry((ep.node.to_string(), scope.0.clone(), scope.1))
                        .or_insert(ip);
                    used_ips_in_scope.entry(scope).or_default().insert(ip);
                }
                if let L4Port::Fixed(port) = ep.l4_port {
                    if port > 0 {
                        used_ports.insert((ip, port, ep.protocol));
                        if subject.entity_kind == "SocketConnection"
                            && ep.protocol == SocketProtocol::Udp
                            && (DEFAULT_UDP_SOCKET_PORT_START..60000).contains(&port)
                        {
                            max_udp_socket_port =
                                Some(max_udp_socket_port.map_or(port, |m| m.max(port)));
                        } else if subject.entity_kind == "ServiceBinding"
                            && ep.is_provider
                            && (DEFAULT_SOMEIP_PORT_START..60000).contains(&port)
                        {
                            max_someip_port = Some(max_someip_port.map_or(port, |m| m.max(port)));
                        }
                    }
                }
            }
        }

        let next_udp_socket_port = max_udp_socket_port
            .map(|m| m.saturating_add(1))
            .unwrap_or(DEFAULT_UDP_SOCKET_PORT_START);
        let next_someip_port = max_someip_port
            .map(|m| m.saturating_add(1))
            .unwrap_or(DEFAULT_SOMEIP_PORT_START);

        Self {
            used_entity_ids,
            used_can_ids,
            used_lin_ids,
            used_someip_ids,
            node_vlan_ip,
            used_ips_in_scope,
            used_ports,
            next_udp_socket_port,
            next_someip_port,
        }
    }

    fn alloc_someip_service_id(&mut self) -> Option<(u16, u16)> {
        let max_sid = self
            .used_someip_ids
            .iter()
            .filter(|&&(_, inst)| inst == 1)
            .map(|&(sid, _)| sid)
            .max();
        let start = max_sid
            .map(|m| m.saturating_add(1))
            .unwrap_or(DEFAULT_SOMEIP_SERVICE_ID_START)
            .max(DEFAULT_SOMEIP_SERVICE_ID_START);
        for inst in 1u16..=0xFFFE {
            let sid_start = if inst == 1 {
                start
            } else {
                DEFAULT_SOMEIP_SERVICE_ID_START
            };
            for sid in (sid_start..=0xFFFE).chain(1..sid_start) {
                if self.used_someip_ids.insert((sid, inst)) {
                    return Some((sid, inst));
                }
            }
        }
        None
    }

    fn alloc_someip_port(&mut self, ip: Ipv4Addr) -> Option<u16> {
        let start = self.next_someip_port.max(1);
        for port in (start..=65535).chain(1..start) {
            if port == SOMEIP_SD_RESERVED_PORT {
                continue;
            }
            if self.used_ports.insert((ip, port, SocketProtocol::Udp)) {
                self.next_someip_port = port.checked_add(1).unwrap_or(DEFAULT_SOMEIP_PORT_START);
                return Some(port);
            }
        }
        None
    }

    fn alloc_ip(
        &mut self,
        node: &str,
        network: Option<&str>,
        vlan_id: Option<u16>,
        networks_by_id: &BTreeMap<&str, &Network>,
    ) -> Option<Ipv4Addr> {
        let resolved_net = network.or_else(|| {
            let vid = vlan_id?;
            let matches: Vec<&str> = networks_by_id
                .values()
                .filter(|n| {
                    n.is_ethernet()
                        && n.ethernet
                            .as_ref()
                            .is_some_and(|e| e.vlans.iter().any(|v| v.id == vid))
                })
                .map(|n| n.id.as_str())
                .collect();
            match matches.as_slice() {
                [only] => Some(*only),
                _ => None,
            }
        });
        let net_opt = resolved_net.map(str::to_string);
        let key = (node.to_string(), net_opt.clone(), vlan_id);
        if let Some(&existing) = self.node_vlan_ip.get(&key) {
            return Some(existing);
        }
        // Also reuse if an existing unscoped entry exists for the same node & VLAN.
        if net_opt.is_some() {
            if let Some(&existing) = self.node_vlan_ip.get(&(node.to_string(), None, vlan_id)) {
                self.node_vlan_ip.insert(key, existing);
                self.used_ips_in_scope
                    .entry((net_opt, vlan_id))
                    .or_default()
                    .insert(existing);
                return Some(existing);
            }
        }

        let cidr = resolved_net.zip(vlan_id).and_then(|(net_id, vid)| {
            let net = networks_by_id.get(net_id)?;
            let raw = net
                .ethernet
                .as_ref()?
                .vlans
                .iter()
                .find(|v| v.id == vid)?
                .subnet
                .as_deref()?;
            IpCidr::parse(raw).ok()
        });

        let scope = (net_opt.clone(), vlan_id);
        let used = self.used_ips_in_scope.entry(scope).or_default();

        let chosen = if let Some(cidr) = cidr {
            pick_host_in_cidr(cidr, used)
        } else {
            let second = vlan_id.map_or(0, |v| (v % 250) as u8);
            (10..=254)
                .map(|host| Ipv4Addr::new(10, second, 0, host))
                .find(|ip| !used.contains(ip))
        }?;

        used.insert(chosen);
        self.node_vlan_ip.insert(key, chosen);
        Some(chosen)
    }

    fn endpoint_ips<'a>(
        &mut self,
        provider: &str,
        consumers: BTreeSet<&'a str>,
        network: Option<&str>,
        vlan_id: Option<u16>,
        networks: &BTreeMap<&str, &Network>,
    ) -> Option<EndpointIps<'a>> {
        let ip = self.alloc_ip(provider, network, vlan_id, networks)?;
        let consumers = consumers
            .into_iter()
            .map(|node| {
                self.alloc_ip(node, network, vlan_id, networks)
                    .map(|addr| (node, addr))
            })
            .collect::<Option<Vec<_>>>()?;
        Some((ip, consumers))
    }

    fn alloc_udp_socket_port(&mut self, ip: Ipv4Addr) -> Option<u16> {
        let start = self.next_udp_socket_port.max(1);
        for port in (start..=65535).chain(1..start) {
            if self.used_ports.insert((ip, port, SocketProtocol::Udp)) {
                self.next_udp_socket_port =
                    port.checked_add(1).unwrap_or(DEFAULT_UDP_SOCKET_PORT_START);
                return Some(port);
            }
        }
        None
    }

    fn alloc_lin_id(&mut self, network_id: &str) -> Option<i64> {
        let used = self.used_lin_ids.entry(network_id.to_string()).or_default();
        let max_uncond = used.range(0..=59).next_back().copied();
        let start = max_uncond.map(|m| m + 1).unwrap_or(1);
        for id in start..=59 {
            if used.insert(id) {
                return Some(id);
            }
        }
        for id in 0..start.min(60) {
            if used.insert(id) {
                return Some(id);
            }
        }
        (60..=63).find(|&id| used.insert(id))
    }

    fn alloc_can_id(&mut self, network_id: &str) -> Option<(i64, IdFormat)> {
        let used = self.used_can_ids.entry(network_id.to_string()).or_default();
        let max_std = used.range(0..=0x7FF).next_back().copied();
        let start = max_std.map(|m| m + 1).unwrap_or(0x100).max(0x100);
        for id in start..=0x7FF {
            if used.insert(id) {
                return Some((id, IdFormat::Standard));
            }
        }
        for id in (1..start.min(0x800)).chain(std::iter::once(0)) {
            if used.insert(id) {
                return Some((id, IdFormat::Standard));
            }
        }
        let max_ext = used.range(0x800..=0x1FFF_FFFF).next_back().copied();
        let ext_start = max_ext.map(|m| m + 1).unwrap_or(0x800).max(0x800);
        for id in ext_start..=0x1FFF_FFFF {
            if used.insert(id) {
                return Some((id, IdFormat::Extended));
            }
        }
        for id in 0x800..ext_start {
            if used.insert(id) {
                return Some((id, IdFormat::Extended));
            }
        }
        None
    }
}

fn pick_host_in_cidr(cidr: IpCidr, used: &BTreeSet<Ipv4Addr>) -> Option<Ipv4Addr> {
    let mask = if cidr.prefix_len == 0 {
        0u32
    } else {
        u32::MAX << (32 - u32::from(cidr.prefix_len))
    };
    let network = u32::from(cidr.addr) & mask;
    let broadcast = network | !mask;
    let (first_host, last_host) = if cidr.prefix_len >= 31 {
        (network, broadcast)
    } else {
        (network.saturating_add(1), broadcast.saturating_sub(1))
    };
    let preferred_start = if cidr.prefix_len <= 24 {
        network.saturating_add(10).min(last_host)
    } else {
        first_host
    };
    (preferred_start..=last_host)
        .chain(first_host..preferred_start)
        .map(Ipv4Addr::from)
        .find(|ip| !ip.is_multicast() && !used.contains(ip))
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

fn find_bus_entry_node<'a>(
    project: &'a LoadedProject,
    producer_node: &'a str,
    bus_net_id: &'a str,
    route: &ResolvedInterfaceRoute,
    links_by_id: &BTreeMap<&'a str, &'a Link>,
    port_networks: &PortNetworks<'a>,
) -> Option<&'a str> {
    let mut bus_attached_nodes: BTreeSet<&str> = BTreeSet::new();
    for link in &project.links {
        if port_networks.effective(&link.item) == Some(bus_net_id) {
            bus_attached_nodes.insert(link.item.from_node.as_str());
            if let Some(to) = link.item.to_node.as_deref() {
                bus_attached_nodes.insert(to);
            }
        }
    }
    find_first_matching_node_on_route(producer_node, &bus_attached_nodes, route, links_by_id)
        .or_else(|| bus_attached_nodes.into_iter().next())
}

fn uncovered_eth_components<'a>(
    uncovered_links: &BTreeSet<&'a str>,
    links_by_id: &BTreeMap<&'a str, &'a Link>,
    port_networks: &PortNetworks<'a>,
) -> Vec<(Option<&'a str>, BTreeSet<&'a str>)> {
    let mut incident_links: BTreeMap<SegVertex<'a>, Vec<&'a str>> = BTreeMap::new();
    for &lid in uncovered_links {
        if let Some(vertices) = links_by_id.get(lid).and_then(|link| segment_vertices(link)) {
            for vertex in vertices {
                incident_links.entry(vertex).or_default().push(lid);
            }
        }
    }

    let mut components = Vec::new();
    let mut seen_links: BTreeSet<&'a str> = BTreeSet::new();
    // Seed named-network links first so unattached-network p2p links (effective == None)
    // merge into their adjacent Ethernet Network segment rather than splitting it.
    let mut ordered_seeds: Vec<&'a str> = uncovered_links.iter().copied().collect();
    ordered_seeds.sort_by_key(|lid| {
        let net = links_by_id
            .get(lid)
            .and_then(|link| port_networks.effective(link));
        (net.is_none(), net.unwrap_or(""), *lid)
    });

    for seed in ordered_seeds {
        if !seen_links.insert(seed) {
            continue;
        }
        let mut comp_net = links_by_id
            .get(seed)
            .and_then(|link| port_networks.effective(link));
        let mut comp_links: BTreeSet<&'a str> = BTreeSet::new();
        let mut queue: VecDeque<&'a str> = VecDeque::new();
        comp_links.insert(seed);
        queue.push_back(seed);
        while let Some(lid) = queue.pop_front() {
            if let Some(link) = links_by_id.get(lid) {
                let Some(endpoints) = segment_vertices(link) else {
                    continue;
                };
                for vertex in endpoints {
                    if let Some(incident) = incident_links.get(&vertex) {
                        for &next_lid in incident {
                            if seen_links.contains(next_lid) {
                                continue;
                            }
                            let next_net = links_by_id
                                .get(next_lid)
                                .and_then(|l| port_networks.effective(l));
                            let compatible = match (comp_net, next_net) {
                                (Some(a), Some(b)) => a == b,
                                _ => true,
                            };
                            if compatible {
                                if comp_net.is_none() {
                                    comp_net = next_net;
                                }
                                seen_links.insert(next_lid);
                                comp_links.insert(next_lid);
                                queue.push_back(next_lid);
                            }
                        }
                    }
                }
            }
        }
        components.push((comp_net, comp_links));
    }
    components
}

fn apply_records_to_file_content(
    target_file: &str,
    original: &str,
    records: &[EntityRecord],
) -> Result<String, PackError> {
    let mut current = original.to_string();
    for rec in records {
        let val = rec.to_clean_yaml_value()?;
        current = append_section_item(&current, rec.section_key(), &val)
            .map_err(|message| MutationError::InvalidPatch { message })?;
    }
    let _: CommunicationFile = serde_yaml_ng::from_str(current.trim_start_matches('\u{feff}'))
        .map_err(|err| MutationError::SchemaValidationFailed {
            file: target_file.to_owned(),
            message: err.to_string(),
        })?;
    Ok(current)
}

struct DraftBuildResult {
    plan: PackPlan,
    input_revision: u64,
}

// A local change detector, valid only for the lifetime of a preview.
fn load_pack_inputs(root: &Path) -> (crate::LoadResult, u64) {
    let mut revision = DefaultHasher::new();
    root.hash(&mut revision);
    let loaded = crate::loader::load_semantic_project_observed(root, &mut |path, text| {
        path.hash(&mut revision);
        text.hash(&mut revision);
    });
    (loaded, revision.finish())
}

fn build_pack_plan(
    project_root: &Path,
    options: &PackOptions,
) -> Result<DraftBuildResult, PackError> {
    let (loaded, input_revision) = load_pack_inputs(project_root);
    let Some(project) = loaded.project else {
        return Err(PackError::ProjectLoadFailed(loaded.problems));
    };
    if !project.manifest.supports_v2_packing() {
        return Err(PackError::RequiresSchemaV2 {
            schema_version: project.manifest.schema_version,
        });
    }

    let iface_by_id: BTreeMap<&str, &Interface> = project
        .interfaces
        .iter()
        .map(|i| (i.item.id.as_str(), &i.item))
        .collect();

    let filter_set: Option<BTreeSet<String>> = options
        .interface_ids
        .as_ref()
        .filter(|ids| !ids.is_empty())
        .map(|ids| ids.iter().cloned().collect());
    if let Some(ref wanted) = filter_set {
        for id in wanted {
            if !iface_by_id.contains_key(id.as_str()) {
                return Err(PackError::UnknownInterface {
                    interface_id: id.clone(),
                });
            }
        }
    }

    let target_file = resolve_target_file(&project, options.target_file.as_deref())?;
    let (baseline, unpacked) = check_loaded_project_with_unpacked(
        &project,
        loaded.schema_version,
        project_root.display().to_string(),
        loaded.problems.clone(),
    );
    let routes = &baseline.budgets.network.routes;
    let unpacked_list = unpacked.unwrap_or_default();

    let mut candidate_ifaces: Vec<&Interface> = unpacked_list
        .iter()
        .filter(|u| {
            filter_set
                .as_ref()
                .is_none_or(|wanted| wanted.contains(&u.interface_id))
        })
        .filter_map(|u| iface_by_id.get(u.interface_id.as_str()).copied())
        .collect();

    candidate_ifaces.sort_by(|a, b| {
        interface_period_ms(a)
            .total_cmp(&interface_period_ms(b))
            .then_with(|| a.id.cmp(&b.id))
    });

    let ordered_interface_ids: Vec<String> =
        candidate_ifaces.iter().map(|i| i.id.clone()).collect();

    let fn_to_node: BTreeMap<&str, &str> = project
        .function_allocations
        .iter()
        .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
        .collect();
    let networks_by_id: BTreeMap<&str, &Network> = project
        .networks
        .iter()
        .map(|n| (n.item.id.as_str(), &n.item))
        .collect();
    let eth_networks: BTreeMap<&str, Option<&crate::model::Ethernet>> = project
        .networks
        .iter()
        .filter(|n| n.item.is_ethernet())
        .map(|n| (n.item.id.as_str(), n.item.ethernet.as_ref()))
        .collect();
    let links_by_id: BTreeMap<&str, &Link> = project
        .links
        .iter()
        .map(|l| (l.item.id.as_str(), &l.item))
        .collect();
    let node_kinds: BTreeMap<&str, NodeKind> = project
        .nodes
        .iter()
        .map(|n| (n.item.id.as_str(), n.item.kind))
        .collect();
    let port_networks = project.port_networks();
    let eth_links = classify_ethernet_links(&project, &eth_networks, &links_by_id, &port_networks);
    let signals = project.signal_index();

    let mut sockets_by_pdu: BTreeMap<String, Vec<SocketConnection>> = BTreeMap::new();
    for sc in &project.socket_connections {
        for pdu_id in &sc.item.pdus {
            sockets_by_pdu
                .entry(pdu_id.clone())
                .or_default()
                .push(sc.item.clone());
        }
    }

    let mut mapped_elements: BTreeSet<String> = BTreeSet::new();
    let mut existing_signal_pdus: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut pdu_lengths: BTreeMap<String, (LengthKind, Option<u64>)> = BTreeMap::new();
    for p in &project.pdus {
        pdu_lengths.insert(p.item.id.clone(), (p.item.length_kind, p.item.length_bytes));
        for m in &p.item.mappings {
            if let Some(target) = signals.resolve(m) {
                if let Some(elem) = target.element {
                    mapped_elements.insert(elem.id.clone());
                }
                let list = existing_signal_pdus
                    .entry(target.signal.id.clone())
                    .or_default();
                if !list.contains(&p.item.id) {
                    list.push(p.item.id.clone());
                }
            }
        }
    }

    let mut framed_segments: BTreeSet<(String, String)> = project
        .frames
        .iter()
        .map(|f| (f.item.pdu.clone(), f.item.network.clone()))
        .collect();

    let mut allocator = IdAllocator::new(&project, routes);
    let mut records: Vec<EntityRecord> = Vec::new();
    let mut planned: Vec<PlannedPackEntity> = Vec::new();
    let mut skipped: Vec<SkippedPackInterface> = Vec::new();
    let mut conflict_messages: Vec<String> = Vec::new();
    // Pending LIN frames per LIN Network: (frame_id, interface_id, delay_ms, max_period_ms)
    let mut pending_lin_slots: BTreeMap<String, Vec<(String, String, f64, f64)>> = BTreeMap::new();

    for iface in candidate_ifaces {
        let Some(&producer_node) = iface.producer_id().and_then(|p| fn_to_node.get(p)) else {
            continue;
        };
        let route = routes
            .get(&iface.id)
            .filter(|r| r.kind != RouteKind::Unrouted);

        let Some(route) = route else {
            let msg = format!(
                "Interface '{}' has no resolved route; carrier generation skipped",
                iface.id
            );
            skipped.push(SkippedPackInterface {
                interface_id: iface.id.clone(),
                name: iface.name.clone(),
                reason: msg.clone(),
            });
            conflict_messages.push(msg);
            continue;
        };

        match iface.kind {
            InterfaceKind::Signal => {
                let bus_nets: Vec<&Network> = route
                    .traversed_networks
                    .iter()
                    .filter_map(|nid| networks_by_id.get(nid.as_str()).copied())
                    .filter(|n| n.bus_protocol().is_some())
                    .collect();
                let crosses_can_fd = bus_nets
                    .iter()
                    .any(|n| n.bus_protocol() == Some(BusProtocol::CanFd));

                let mut iface_pdus = existing_signal_pdus
                    .get(&iface.id)
                    .cloned()
                    .unwrap_or_default();

                // 1. Draft PDU for unmapped DataElements or unmapped opaque Signal.
                if !iface.data_elements.is_empty() {
                    let unmapped: Vec<_> = iface
                        .data_elements
                        .iter()
                        .filter(|e| !mapped_elements.contains(&e.id))
                        .collect();
                    if !unmapped.is_empty() {
                        let mut start_bit = 0u64;
                        let mut mappings = Vec::with_capacity(unmapped.len());
                        for elem in &unmapped {
                            mappings.push(SignalMapping {
                                element: Some(elem.id.clone()),
                                interface: None,
                                start_bit,
                                byte_order: ByteOrder::LittleEndian,
                            });
                            start_bit += elem.length_bits;
                            mapped_elements.insert(elem.id.clone());
                        }
                        let min_bytes = start_bit.div_ceil(8).max(1);
                        let raw_bytes = if unmapped.len() == iface.data_elements.len() {
                            iface.payload_bytes.unwrap_or(min_bytes).max(min_bytes)
                        } else {
                            min_bytes
                        };
                        let length_bytes = if crosses_can_fd {
                            valid_can_fd_length(raw_bytes)
                        } else {
                            raw_bytes
                        };
                        let pdu_id = alloc_entity_id(
                            "pdu",
                            &iface_stem(&iface.id),
                            &mut allocator.used_entity_ids,
                        );
                        let pdu = Pdu {
                            id: pdu_id.clone(),
                            name: iface.name.clone(),
                            owner: None,
                            domain: None,
                            length_kind: LengthKind::Fixed,
                            length_bytes: Some(length_bytes),
                            max_length_bytes: None,
                            e2e: None,
                            secoc: None,
                            mappings,
                        };
                        pdu_lengths.insert(pdu_id.clone(), (LengthKind::Fixed, Some(length_bytes)));
                        iface_pdus.push(pdu_id.clone());
                        planned.push(PlannedPackEntity {
                            kind: EntityKind::Pdu,
                            id: pdu_id,
                            name: pdu.name.clone(),
                            target_file: target_file.clone(),
                            interface_id: iface.id.clone(),
                            summary: format!(
                                "fixed {length_bytes} B ({} DataElement mapping(s))",
                                pdu.mappings.len()
                            ),
                        });
                        records.push(EntityRecord::Pdu(pdu));
                    }
                } else if iface_pdus.is_empty() {
                    let is_variable_media = iface.payload_bytes.is_none() && bus_nets.is_empty();
                    let pdu_id = alloc_entity_id(
                        "pdu",
                        &iface_stem(&iface.id),
                        &mut allocator.used_entity_ids,
                    );
                    let (length_kind, length_bytes, max_length_bytes, summary) =
                        if is_variable_media {
                            (
                            LengthKind::Variable,
                            None,
                            Some(DEFAULT_VARIABLE_PDU_MAX_BYTES),
                            format!("variable (max {DEFAULT_VARIABLE_PDU_MAX_BYTES} B, opaque Signal)"),
                        )
                        } else {
                            let raw_bytes = iface.payload_bytes.unwrap_or(8).max(1);
                            let len = if crosses_can_fd {
                                valid_can_fd_length(raw_bytes)
                            } else {
                                raw_bytes
                            };
                            (
                                LengthKind::Fixed,
                                Some(len),
                                None,
                                format!("fixed {len} B (opaque Signal)"),
                            )
                        };
                    let pdu = Pdu {
                        id: pdu_id.clone(),
                        name: iface.name.clone(),
                        owner: None,
                        domain: None,
                        length_kind,
                        length_bytes,
                        max_length_bytes,
                        e2e: None,
                        secoc: None,
                        mappings: vec![SignalMapping {
                            element: None,
                            interface: Some(iface.id.clone()),
                            start_bit: 0,
                            byte_order: ByteOrder::LittleEndian,
                        }],
                    };
                    pdu_lengths.insert(pdu_id.clone(), (length_kind, length_bytes));
                    iface_pdus.push(pdu_id.clone());
                    planned.push(PlannedPackEntity {
                        kind: EntityKind::Pdu,
                        id: pdu_id,
                        name: pdu.name.clone(),
                        target_file: target_file.clone(),
                        interface_id: iface.id.clone(),
                        summary,
                    });
                    records.push(EntityRecord::Pdu(pdu));
                }

                // 2. Draft Frames for uncovered bus segments.
                for pdu_id in &iface_pdus {
                    let Some((_, Some(pdu_len))) = pdu_lengths.get(pdu_id).copied() else {
                        continue;
                    };
                    for net in &bus_nets {
                        if framed_segments.contains(&(pdu_id.clone(), net.id.clone())) {
                            continue;
                        }
                        let Some(sender) = find_bus_entry_node(
                            &project,
                            producer_node,
                            &net.id,
                            route,
                            &links_by_id,
                            &port_networks,
                        ) else {
                            let msg = format!(
                                "cannot determine transmitter Node for '{}' on Network '{}'",
                                iface.id, net.id
                            );
                            conflict_messages.push(msg);
                            continue;
                        };
                        match net.bus_protocol() {
                            Some(BusProtocol::Can | BusProtocol::CanFd) => {
                                let Some((can_id, id_format)) = allocator.alloc_can_id(&net.id)
                                else {
                                    conflict_messages.push(format!(
                                        "no free CAN IDs remaining on Network '{}'",
                                        net.id
                                    ));
                                    continue;
                                };
                                let fd = net.bus_protocol() == Some(BusProtocol::CanFd);
                                let brs = fd
                                    && net.can_fd.as_ref().is_none_or(|c| {
                                        c.data_bitrate_kbps > c.arbitration_bitrate_kbps
                                    });
                                let (_, peak_hz) = iface.pdu_rate_hz(Some(pdu_len));
                                let (send_type, cycle_ms) = if peak_hz > 0.0 {
                                    (SendType::Cyclic, Some(round_ms(1000.0 / peak_hz)))
                                } else {
                                    (SendType::Event, None)
                                };
                                let frame_stem = if bus_nets.len() > 1 {
                                    format!(
                                        "{}-{}",
                                        iface_stem(&iface.id),
                                        slugify(net.id.strip_prefix("net-").unwrap_or(&net.id))
                                    )
                                } else {
                                    iface_stem(&iface.id)
                                };
                                let frame_id = alloc_entity_id(
                                    "frame",
                                    &frame_stem,
                                    &mut allocator.used_entity_ids,
                                );
                                let frame = Frame {
                                    id: frame_id.clone(),
                                    name: iface.name.clone(),
                                    network: net.id.clone(),
                                    pdu: pdu_id.clone(),
                                    length_bytes: pdu_len,
                                    fields: FrameFields::Can {
                                        can_id,
                                        id_format,
                                        fd,
                                        brs,
                                        send_type,
                                        cycle_ms,
                                        transmitter: sender.to_string(),
                                    },
                                };
                                framed_segments.insert((pdu_id.clone(), net.id.clone()));
                                planned.push(PlannedPackEntity {
                                    kind: EntityKind::Frame,
                                    id: frame_id,
                                    name: frame.name.clone(),
                                    target_file: target_file.clone(),
                                    interface_id: iface.id.clone(),
                                    summary: format!(
                                        "{} on {} (CAN ID 0x{:X}, {} B, tx {})",
                                        if fd { "CAN-FD" } else { "CAN" },
                                        net.id,
                                        can_id,
                                        pdu_len,
                                        sender
                                    ),
                                });
                                records.push(EntityRecord::Frame(frame));
                            }
                            Some(BusProtocol::Lin) => {
                                let Some(lin_id) = allocator.alloc_lin_id(&net.id) else {
                                    conflict_messages.push(format!(
                                        "no free LIN frame IDs remaining on Network '{}'",
                                        net.id
                                    ));
                                    continue;
                                };
                                let frame_stem = if bus_nets.len() > 1 {
                                    format!(
                                        "{}-{}",
                                        iface_stem(&iface.id),
                                        slugify(net.id.strip_prefix("net-").unwrap_or(&net.id))
                                    )
                                } else {
                                    iface_stem(&iface.id)
                                };
                                let frame_id = alloc_entity_id(
                                    "frame",
                                    &frame_stem,
                                    &mut allocator.used_entity_ids,
                                );
                                let frame = Frame {
                                    id: frame_id.clone(),
                                    name: iface.name.clone(),
                                    network: net.id.clone(),
                                    pdu: pdu_id.clone(),
                                    length_bytes: pdu_len,
                                    fields: FrameFields::Lin {
                                        frame_id: lin_id,
                                        publisher: sender.to_string(),
                                    },
                                };
                                let speed_mbps = net
                                    .capacity_mbps()
                                    .filter(|v| v.is_finite() && *v > 0.0)
                                    .unwrap_or(0.0192);
                                let min_delay = frame.min_lin_slot_ms(speed_mbps);
                                let safe_min = (min_delay * 2.0).ceil() / 2.0;
                                let (_, peak_hz) = iface.pdu_rate_hz(Some(pdu_len));
                                let max_period_ms = if peak_hz > 0.0 {
                                    1000.0 / peak_hz
                                } else {
                                    f64::INFINITY
                                };
                                if min_delay > max_period_ms {
                                    conflict_messages.push(format!("[lin_rate_violation] Interface '{}' on '{}' needs a slot of at least {min_delay:.4} ms but its period is {max_period_ms:.4} ms", iface.id, net.id));
                                    continue;
                                }
                                let preferred = safe_min.max(10.0);
                                let delay_ms =
                                    if max_period_ms.is_finite() && preferred > max_period_ms {
                                        safe_min.min(max_period_ms)
                                    } else {
                                        preferred
                                    };
                                framed_segments.insert((pdu_id.clone(), net.id.clone()));
                                planned.push(PlannedPackEntity {
                                    kind: EntityKind::Frame,
                                    id: frame_id.clone(),
                                    name: frame.name.clone(),
                                    target_file: target_file.clone(),
                                    interface_id: iface.id.clone(),
                                    summary: format!(
                                        "LIN on {} (frame ID {}, {} B, pub {})",
                                        net.id, lin_id, pdu_len, sender
                                    ),
                                });
                                pending_lin_slots.entry(net.id.clone()).or_default().push((
                                    frame_id,
                                    iface.id.clone(),
                                    delay_ms,
                                    max_period_ms,
                                ));
                                records.push(EntityRecord::Frame(frame));
                            }
                            None => {}
                        }
                    }
                }

                // 3. Draft UDP SocketConnections for uncovered IP-terminating Ethernet segments.
                let traversed_net_set: BTreeSet<&str> = route
                    .traversed_networks
                    .iter()
                    .map(String::as_str)
                    .collect();
                let route_eth_links: BTreeSet<&str> = route
                    .traversed_links
                    .iter()
                    .filter_map(|id| eth_links.get(id.as_str()).copied())
                    .collect();
                if !route_eth_links.is_empty() {
                    let remote_consumer_nodes: BTreeSet<&str> = iface
                        .consumers
                        .iter()
                        .filter_map(|c| fn_to_node.get(c.as_str()).copied())
                        .filter(|&cn| cn != producer_node)
                        .collect();

                    for pdu_id in &iface_pdus {
                        let mut covered_eth: BTreeSet<&str> = BTreeSet::new();
                        if let Some(existing_socks) = sockets_by_pdu.get(pdu_id.as_str()) {
                            for sc in existing_socks {
                                covered_eth.extend(socket_covered_eth_links(
                                    sc,
                                    &traversed_net_set,
                                    &route_eth_links,
                                    &links_by_id,
                                    &port_networks,
                                ));
                            }
                        }
                        let uncovered_eth: BTreeSet<&str> =
                            route_eth_links.difference(&covered_eth).copied().collect();
                        if uncovered_eth.is_empty() {
                            continue;
                        }

                        let components =
                            uncovered_eth_components(&uncovered_eth, &links_by_id, &port_networks);
                        let vlan_id = iface.vlan_id.or(route.vlan_id);

                        for (comp_net, comp_links) in components {
                            let mut comp_nodes: BTreeSet<&str> = BTreeSet::new();
                            for &lid in &comp_links {
                                if let Some(link) = links_by_id.get(lid) {
                                    comp_nodes.insert(link.from_node.as_str());
                                    if let Some(to) = link.to_node.as_deref() {
                                        comp_nodes.insert(to);
                                    }
                                }
                            }
                            let ip_nodes: BTreeSet<&str> = comp_nodes
                                .iter()
                                .copied()
                                .filter(|n| node_kinds.get(n) != Some(&NodeKind::Switch))
                                .collect();
                            let endpoint_pool = if ip_nodes.is_empty() {
                                &comp_nodes
                            } else {
                                &ip_nodes
                            };

                            let Some(sock_provider_node) = find_first_matching_node_on_route(
                                producer_node,
                                endpoint_pool,
                                route,
                                &links_by_id,
                            ) else {
                                conflict_messages.push(format!(
                                    "cannot determine Ethernet provider endpoint for '{}'",
                                    iface.id
                                ));
                                continue;
                            };

                            let mut sock_consumer_nodes: BTreeSet<&str> = BTreeSet::new();
                            for &c_node in &remote_consumer_nodes {
                                if let Some(ep_node) = find_first_matching_node_on_route(
                                    c_node,
                                    endpoint_pool,
                                    route,
                                    &links_by_id,
                                ) {
                                    if ep_node != sock_provider_node {
                                        sock_consumer_nodes.insert(ep_node);
                                    }
                                }
                            }
                            if sock_consumer_nodes.is_empty() {
                                conflict_messages.push(format!(
                                    "cannot determine Ethernet consumer endpoints for '{}'",
                                    iface.id
                                ));
                                continue;
                            }

                            let Some((prov_ip, consumer_ips)) = allocator.endpoint_ips(
                                sock_provider_node,
                                sock_consumer_nodes,
                                comp_net,
                                vlan_id,
                                &networks_by_id,
                            ) else {
                                conflict_messages.push(format!(
                        "[ip_pool_exhausted] No free IP for Interface '{}' on Network {:?}, VLAN {:?}",
                        iface.id, comp_net, vlan_id
                    ));
                                continue;
                            };
                            let mut consumers = Vec::with_capacity(consumer_ips.len());
                            let mut port_exhausted = false;
                            for (c_node, cons_ip) in consumer_ips {
                                let Some(port) = allocator.alloc_udp_socket_port(cons_ip) else {
                                    conflict_messages.push(format!(
                                        "no free UDP L4 ports remaining on IP {cons_ip} for '{}'",
                                        iface.id
                                    ));
                                    port_exhausted = true;
                                    break;
                                };
                                consumers.push(SocketEndpoint {
                                    node: c_node.to_string(),
                                    ip: cons_ip.to_string(),
                                    l4_port: L4Port::Fixed(port),
                                });
                            }
                            if port_exhausted {
                                continue;
                            }

                            let sock_id = alloc_entity_id(
                                "sock",
                                &iface_stem(&iface.id),
                                &mut allocator.used_entity_ids,
                            );
                            let consumer_summary: Vec<String> = consumers
                                .iter()
                                .map(|c| match c.l4_port {
                                    L4Port::Fixed(p) => format!("{} ({}:{p})", c.node, c.ip),
                                    L4Port::Dynamic => format!("{} ({}:dynamic)", c.node, c.ip),
                                })
                                .collect();
                            let sc = SocketConnection {
                                id: sock_id.clone(),
                                name: format!("{} UDP", iface.name),
                                protocol: SocketProtocol::Udp,
                                network: comp_net.map(str::to_string),
                                vlan_id,
                                priority: iface.priority,
                                pdus: vec![pdu_id.clone()],
                                provider: SocketEndpoint {
                                    node: sock_provider_node.to_string(),
                                    ip: prov_ip.to_string(),
                                    l4_port: L4Port::Dynamic,
                                },
                                consumers,
                                tcp: None,
                                owner: None,
                            };
                            planned.push(PlannedPackEntity {
                                kind: EntityKind::SocketConnection,
                                id: sock_id,
                                name: sc.name.clone(),
                                target_file: target_file.clone(),
                                interface_id: iface.id.clone(),
                                summary: format!(
                                    "UDP {} ({}:dynamic) → {}",
                                    sock_provider_node,
                                    prov_ip,
                                    consumer_summary.join(", ")
                                ),
                            });
                            sockets_by_pdu
                                .entry(pdu_id.clone())
                                .or_default()
                                .push(sc.clone());
                            records.push(EntityRecord::SocketConnection(sc));
                        }
                    }
                }
            }
            InterfaceKind::Service => {
                let eth_net = route
                    .traversed_networks
                    .iter()
                    .map(String::as_str)
                    .find(|nid| eth_networks.contains_key(nid));
                let vlan_id = iface.vlan_id.or(route.vlan_id);
                let remote_consumer_nodes: BTreeSet<&str> = iface
                    .consumers
                    .iter()
                    .filter_map(|c| fn_to_node.get(c.as_str()).copied())
                    .filter(|&cn| cn != producer_node)
                    .collect();
                if remote_consumer_nodes.is_empty() {
                    continue;
                }
                let Some((service_id, instance_id)) = allocator.alloc_someip_service_id() else {
                    conflict_messages.push(format!(
                        "no free SOME/IP (service_id, instance_id) pairs remaining for '{}'",
                        iface.id
                    ));
                    continue;
                };
                let Some((prov_ip, consumer_ips)) = allocator.endpoint_ips(
                    producer_node,
                    remote_consumer_nodes,
                    eth_net,
                    vlan_id,
                    &networks_by_id,
                ) else {
                    conflict_messages.push(format!(
                "[ip_pool_exhausted] No free IP for Interface '{}' on Network {:?}, VLAN {:?}",
                iface.id, eth_net, vlan_id
            ));
                    continue;
                };
                let Some(prov_port) = allocator.alloc_someip_port(prov_ip) else {
                    conflict_messages.push(format!(
                        "no free UDP L4 ports remaining on IP {prov_ip} for Service '{}'",
                        iface.id
                    ));
                    continue;
                };
                let consumers: Vec<ServiceEndpoint> = consumer_ips
                    .into_iter()
                    .map(|(c_node, cons_ip)| ServiceEndpoint {
                        node: c_node.to_string(),
                        ip: cons_ip.to_string(),
                        l4_port: L4Port::Dynamic,
                        l4_protocol: SocketProtocol::Udp,
                        major_version: Some(1),
                    })
                    .collect();
                let sb_id = alloc_entity_id(
                    "sb",
                    &format!("{}-someip", iface_stem(&iface.id)),
                    &mut allocator.used_entity_ids,
                );
                let sb = ServiceBinding {
                    id: sb_id.clone(),
                    name: format!("{} SOME/IP", iface.name),
                    interface: iface.id.clone(),
                    protocol: ServiceProtocol::Someip,
                    network: eth_net.map(str::to_string),
                    vlan_id,
                    priority: iface.priority,
                    provider: ServiceEndpoint {
                        node: producer_node.to_string(),
                        ip: prov_ip.to_string(),
                        l4_port: L4Port::Fixed(prov_port),
                        l4_protocol: SocketProtocol::Udp,
                        major_version: None,
                    },
                    consumers,
                    someip: Some(SomeIpConfig {
                        service_id,
                        instance_id,
                        major_version: 1,
                        minor_version: 0,
                        transport: SomeIpTransport::Udp,
                        sd: None,
                        methods: Vec::new(),
                        events: Vec::new(),
                        fields: Vec::new(),
                        eventgroups: Vec::new(),
                    }),
                    dds: None,
                    owner: None,
                };
                planned.push(PlannedPackEntity {
                    kind: EntityKind::ServiceBinding,
                    id: sb_id,
                    name: sb.name.clone(),
                    target_file: target_file.clone(),
                    interface_id: iface.id.clone(),
                    summary: format!(
                        "SOME/IP 0x{service_id:04X}/0x{instance_id:04X} v1.0 ({producer_node} {prov_ip}:{prov_port})"
                    ),
                });
                records.push(EntityRecord::ServiceBinding(sb));
            }
        }
    }

    // Emit LIN ScheduleTables for any drafted LIN Frames, grouping into one table per LIN Network
    // whenever combined cycle time satisfies every frame's period, and splitting only if needed.
    for (net_id, slots_info) in pending_lin_slots {
        let mut groups: Vec<Vec<(String, String, f64, f64)>> = Vec::new();
        for item in slots_info {
            let placed = groups.iter_mut().find(|group| {
                let next_total: f64 = group.iter().map(|g| g.2).sum::<f64>() + item.2;
                let min_period = group.iter().map(|g| g.3).fold(item.3, f64::min);
                next_total <= min_period + 1e-9
            });
            if let Some(group) = placed {
                group.push(item);
            } else {
                groups.push(vec![item]);
            }
        }

        let net_name = networks_by_id
            .get(net_id.as_str())
            .map(|n| n.name.as_str())
            .unwrap_or(net_id.as_str());
        let net_stem = slugify(net_id.strip_prefix("net-").unwrap_or(&net_id));
        for group in groups {
            let sched_id = alloc_entity_id(
                "schedule",
                &format!("{net_stem}-autopack"),
                &mut allocator.used_entity_ids,
            );
            let primary_iface = group[0].1.clone();
            let slots: Vec<ScheduleSlot> = group
                .iter()
                .map(|(frame_id, _, delay_ms, _)| ScheduleSlot {
                    frame: frame_id.clone(),
                    delay_ms: *delay_ms,
                })
                .collect();
            let total_ms: f64 = slots.iter().map(|s| s.delay_ms).sum();
            let table = ScheduleTable {
                id: sched_id.clone(),
                name: format!("{net_name} Auto-Pack Schedule"),
                network: net_id.clone(),
                slots,
            };
            planned.push(PlannedPackEntity {
                kind: EntityKind::ScheduleTable,
                id: sched_id,
                name: table.name.clone(),
                target_file: target_file.clone(),
                interface_id: primary_iface,
                summary: format!(
                    "LIN schedule on {net_id} ({} slot(s), {total_ms:.1} ms cycle)",
                    table.slots.len()
                ),
            });
            records.push(EntityRecord::ScheduleTable(table));
        }
    }

    let draft_yaml = if records.is_empty() {
        String::new()
    } else {
        apply_records_to_file_content(&target_file, "", &records)?
    };
    let abs_target = project_root.join(&target_file);
    let existed = abs_target.exists();
    let original_content = if existed {
        fs::read_to_string(&abs_target)
            .map_err(|err| PackError::IoError(format!("failed to read '{target_file}': {err}")))?
    } else {
        String::new()
    };

    let file_patches = if records.is_empty() {
        Vec::new()
    } else {
        let updated_content = if original_content.is_empty() {
            draft_yaml.clone()
        } else {
            apply_records_to_file_content(&target_file, &original_content, &records)?
        };
        vec![PackFilePatch {
            file: target_file.clone(),
            existed,
            content: updated_content,
            patch_yaml: draft_yaml.clone(),
        }]
    };

    // Validate the resulting project in memory without mutating disk.
    let mut preview_project = project.clone();
    for rec in &records {
        match rec {
            EntityRecord::Pdu(v) => preview_project.pdus.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::Frame(v) => preview_project.frames.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::ScheduleTable(v) => preview_project.schedule_tables.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::SocketConnection(v) => preview_project.socket_connections.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::ServiceBinding(v) => preview_project.service_bindings.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            _ => {}
        }
    }

    let (preview_report, remaining_opt) = check_loaded_project_with_unpacked(
        &preview_project,
        loaded.schema_version,
        project_root.to_string_lossy().to_string(),
        loaded.problems,
    );
    let remaining_unpacked = remaining_opt.unwrap_or_default();

    for problem in &preview_report.problems {
        if problem.severity == Severity::Error && !baseline.problems.contains(problem) {
            conflict_messages.push(format!("[{}] {}", problem.code, problem.message));
        }
    }
    for item in &remaining_unpacked {
        if ordered_interface_ids.contains(&item.interface_id) {
            conflict_messages.push(format!(
                "Interface '{}' remains unpacked: {}",
                item.interface_id,
                item.reasons.join("; ")
            ));
        }
    }
    let has_conflicts = !conflict_messages.is_empty();

    let mut revision = DefaultHasher::new();
    input_revision.hash(&mut revision);
    options.interface_ids.hash(&mut revision);
    target_file.hash(&mut revision);
    existed.hash(&mut revision);
    original_content.hash(&mut revision);
    draft_yaml.hash(&mut revision);

    Ok(DraftBuildResult {
        plan: PackPlan {
            plan_revision: format!("{:016x}", revision.finish()),
            target_file,
            ordered_interface_ids,
            entities: planned,
            skipped,
            draft_yaml,
            file_patches,
            preview_status: preview_report.status,
            preview_problems: preview_report.problems,
            remaining_unpacked,
            has_conflicts,
            conflict_messages,
        },
        input_revision,
    })
}

pub fn suggest_pack(project_root: &Path, options: &PackOptions) -> Result<PackPlan, PackError> {
    build_pack_plan(project_root, options).map(|res| res.plan)
}

pub fn apply_pack(
    project_root: &Path,
    options: &PackOptions,
) -> Result<PackApplyOutcome, PackError> {
    apply_pack_observed(project_root, options, None)
}

pub fn apply_pack_observed(
    project_root: &Path,
    options: &PackOptions,
    observer: Option<&dyn WriteObserver>,
) -> Result<PackApplyOutcome, PackError> {
    apply_pack_guarded(project_root, options, observer, None)
}

pub fn apply_pack_guarded(
    project_root: &Path,
    options: &PackOptions,
    observer: Option<&dyn WriteObserver>,
    expected_revision: Option<&str>,
) -> Result<PackApplyOutcome, PackError> {
    let built = build_pack_plan(project_root, options)?;
    if expected_revision.is_some_and(|expected| expected != built.plan.plan_revision) {
        return Err(PackError::StalePreview);
    }
    if built.plan.has_conflicts {
        return Err(PackError::Conflicts(built.plan.conflict_messages));
    }
    let mut written_files = Vec::new();
    for patch in &built.plan.file_patches {
        let abs = project_root.join(&patch.file);
        if let Some(obs) = observer {
            obs.before_write(&patch.file, patch.content.as_bytes());
        }
        atomic_write_checked(&abs, patch.content.as_bytes(), || {
            if load_pack_inputs(project_root).1 != built.input_revision {
                return Err(std::io::Error::other(PackError::StalePreview));
            }
            Ok(())
        })
        .map_err(|err| PackError::IoError(format!("failed to write '{}': {err}", patch.file)))?;
        written_files.push(patch.file.clone());
    }

    let loaded = load_semantic_project(project_root);
    let Some(project) = loaded.project else {
        return Err(PackError::ProjectLoadFailed(loaded.problems));
    };
    let (report, remaining) = check_loaded_project_with_unpacked(
        &project,
        loaded.schema_version,
        project_root.to_string_lossy().to_string(),
        loaded.problems,
    );

    Ok(PackApplyOutcome {
        written_files,
        created_entities: built.plan.entities,
        status: report.status,
        problems: report.problems,
        remaining_unpacked: remaining.unwrap_or_default(),
    })
}
