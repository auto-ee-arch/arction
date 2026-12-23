use crate::diagnostics::{BudgetReport, CheckStatus, CheckSummary, Diagnostic};
use crate::diff::{EntityKind, EntityLayer};
use crate::loader::{check_loaded_project, load_project, normalize_rel_path};
use crate::model::{
    Domain, FunctionAllocation, Interface, InterfaceRoute, Link, LoadedProject, LogicalFunction,
    Network, Node, PowerChannel, PowerRail, ProjectMetadata, Sourced, Team,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

pub const PAGES_BUNDLE_VERSION: u32 = 1;
pub const DEFAULT_VIEWS_LAYOUT_DIR: &str = ".arction/views";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildPagesError {
    LoadFailed(Vec<Diagnostic>),
    LayoutError { file: String, message: String },
    IoError(String),
    SerializeError(String),
}

impl fmt::Display for BuildPagesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LoadFailed(diags) => {
                if diags.is_empty() {
                    write!(f, "failed to load Architecture Project")
                } else {
                    let messages: Vec<String> = diags
                        .iter()
                        .map(|d| match (&d.file, d.line) {
                            (Some(file), Some(line)) => format!("{file}:{line}: {}", d.message),
                            (Some(file), None) => format!("{file}: {}", d.message),
                            (None, _) => d.message.clone(),
                        })
                        .collect();
                    write!(
                        f,
                        "failed to load Architecture Project: {}",
                        messages.join("; ")
                    )
                }
            }
            Self::LayoutError { file, message } => {
                write!(f, "invalid layout override '{file}': {message}")
            }
            Self::IoError(msg) => write!(f, "I/O error: {msg}"),
            Self::SerializeError(msg) => write!(f, "failed to serialize model.json: {msg}"),
        }
    }
}

impl std::error::Error for BuildPagesError {}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BundleGovernanceEntity<T> {
    #[serde(flatten)]
    pub item: T,
    pub source_file: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BundleOwnedEntity<T> {
    #[serde(flatten)]
    pub item: T,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_owner: Option<String>,
    pub source_file: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BundleModel {
    pub teams: Vec<BundleGovernanceEntity<Team>>,
    pub domains: Vec<BundleGovernanceEntity<Domain>>,
    pub functions: Vec<BundleOwnedEntity<LogicalFunction>>,
    pub interfaces: Vec<BundleOwnedEntity<Interface>>,
    pub nodes: Vec<BundleOwnedEntity<Node>>,
    pub networks: Vec<BundleOwnedEntity<Network>>,
    pub links: Vec<BundleOwnedEntity<Link>>,
    pub power_rails: Vec<BundleOwnedEntity<PowerRail>>,
    pub power_channels: Vec<BundleOwnedEntity<PowerChannel>>,
    pub function_allocations: Vec<BundleOwnedEntity<FunctionAllocation>>,
    pub interface_routes: Vec<BundleOwnedEntity<InterfaceRoute>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct TraceabilityEntry {
    pub entity_id: String,
    pub kind: EntityKind,
    pub layer: EntityLayer,
    pub upstream: Vec<String>,
    pub downstream: Vec<String>,
    pub related: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NodeLayout {
    pub x: f64,
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ViewLayout {
    pub view: String,
    pub nodes: BTreeMap<String, NodeLayout>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct LayoutFile {
    #[serde(default)]
    view: Option<String>,
    #[serde(default)]
    nodes: BTreeMap<String, NodeLayout>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PagesModelBundle {
    pub bundle_version: u32,
    pub schema_version: u32,
    pub project: ProjectMetadata,
    pub status: CheckStatus,
    pub summary: CheckSummary,
    pub power_modes: Vec<String>,
    pub resolved_owners: BTreeMap<String, String>,
    pub model: BundleModel,
    pub budgets: BudgetReport,
    pub diagnostics: Vec<Diagnostic>,
    pub traceability: BTreeMap<String, TraceabilityEntry>,
    pub layouts: BTreeMap<String, ViewLayout>,
}

pub fn build_pages_bundle(project_root: &Path) -> Result<PagesModelBundle, BuildPagesError> {
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(BuildPagesError::LoadFailed(loaded.diagnostics));
    };

    let layouts = load_view_layouts(project_root)?;
    let report = check_loaded_project(
        &project,
        loaded.schema_version,
        String::new(),
        loaded.diagnostics,
    );

    let project_meta = project
        .manifest
        .project
        .clone()
        .unwrap_or_else(|| ProjectMetadata {
            id: "architecture-project".to_string(),
            name: "Architecture Project".to_string(),
            description: None,
        });

    let model = build_bundle_model(&project, &report.resolved_owners);
    let traceability = build_traceability_index(&project, &report.budgets);

    Ok(PagesModelBundle {
        bundle_version: PAGES_BUNDLE_VERSION,
        schema_version: report.schema_version,
        project: project_meta,
        status: report.status,
        summary: report.summary,
        power_modes: report.budgets.power.power_modes.clone(),
        resolved_owners: report.resolved_owners,
        model,
        budgets: report.budgets,
        diagnostics: report.diagnostics,
        traceability,
        layouts,
    })
}

pub fn resolve_model_json_path(out: &Path) -> PathBuf {
    let is_json_file = !out.is_dir()
        && out
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
    if is_json_file {
        out.to_path_buf()
    } else {
        out.join("model.json")
    }
}

pub fn write_pages_bundle(project_root: &Path, out: &Path) -> Result<PathBuf, BuildPagesError> {
    let bundle = build_pages_bundle(project_root)?;
    let target_file = resolve_model_json_path(out);
    if let Some(parent) = target_file.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to create output directory '{}': {err}",
                    parent.display()
                ))
            })?;
        }
    }

    let mut json = serde_json::to_string_pretty(&bundle)
        .map_err(|err| BuildPagesError::SerializeError(err.to_string()))?;
    json.push('\n');

    fs::write(&target_file, json).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to write '{}': {err}",
            target_file.display()
        ))
    })?;

    Ok(target_file)
}

fn load_view_layouts(project_root: &Path) -> Result<BTreeMap<String, ViewLayout>, BuildPagesError> {
    let views_dir = project_root.join(DEFAULT_VIEWS_LAYOUT_DIR);
    if !views_dir.exists() {
        return Ok(BTreeMap::new());
    }
    if !views_dir.is_dir() {
        return Err(BuildPagesError::LayoutError {
            file: DEFAULT_VIEWS_LAYOUT_DIR.to_string(),
            message: "expected a directory".to_string(),
        });
    }

    let mut files: Vec<PathBuf> = Vec::new();
    let entries = fs::read_dir(&views_dir).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to read layout directory '{}': {err}",
            views_dir.display()
        ))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to iterate layout directory '{}': {err}",
                views_dir.display()
            ))
        })?;
        let path = entry.path();
        if path.is_file() && layout_view_stem(&path).is_some() {
            files.push(path);
        }
    }
    files.sort();

    let mut layouts = BTreeMap::new();
    for path in files {
        let rel = normalize_rel_path(project_root, &path);
        let default_view = layout_view_stem(&path).unwrap_or_default();
        let content = fs::read_to_string(&path).map_err(|err| {
            BuildPagesError::IoError(format!("failed to read layout file '{rel}': {err}"))
        })?;
        if content.trim().is_empty() {
            layouts.insert(
                default_view.clone(),
                ViewLayout {
                    view: default_view,
                    nodes: BTreeMap::new(),
                },
            );
            continue;
        }
        let parsed: LayoutFile =
            serde_yaml_ng::from_str(&content).map_err(|err| BuildPagesError::LayoutError {
                file: rel.clone(),
                message: err.to_string(),
            })?;

        let view_name = match parsed.view {
            Some(v) if !v.trim().is_empty() => v,
            Some(_) => {
                return Err(BuildPagesError::LayoutError {
                    file: rel,
                    message: "'view' must not be empty".to_string(),
                })
            }
            None => default_view,
        };

        for (node_id, pos) in &parsed.nodes {
            if !pos.x.is_finite() || !pos.y.is_finite() {
                return Err(BuildPagesError::LayoutError {
                    file: rel,
                    message: format!("node '{node_id}' has non-finite x/y coordinates"),
                });
            }
            if let Some(w) = pos.width {
                if !w.is_finite() || w <= 0.0 {
                    return Err(BuildPagesError::LayoutError {
                        file: rel,
                        message: format!("node '{node_id}' width must be a finite positive number"),
                    });
                }
            }
            if let Some(h) = pos.height {
                if !h.is_finite() || h <= 0.0 {
                    return Err(BuildPagesError::LayoutError {
                        file: rel,
                        message: format!(
                            "node '{node_id}' height must be a finite positive number"
                        ),
                    });
                }
            }
        }

        if layouts.contains_key(&view_name) {
            return Err(BuildPagesError::LayoutError {
                file: rel,
                message: format!("duplicate layout override for view '{view_name}'"),
            });
        }

        layouts.insert(
            view_name.clone(),
            ViewLayout {
                view: view_name,
                nodes: parsed.nodes,
            },
        );
    }

    Ok(layouts)
}

fn layout_view_stem(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let lower = name.to_ascii_lowercase();
    let suffix_len = if lower.ends_with(".layout.yaml") {
        ".layout.yaml".len()
    } else if lower.ends_with(".layout.yml") {
        ".layout.yml".len()
    } else {
        return None;
    };
    let stem = &name[..name.len() - suffix_len];
    if stem.is_empty() {
        None
    } else {
        Some(stem.to_string())
    }
}

fn build_governance_list<T: Clone>(
    items: &[Sourced<T>],
    id_of: impl Fn(&T) -> &str,
) -> Vec<BundleGovernanceEntity<T>> {
    let mut out: Vec<BundleGovernanceEntity<T>> = items
        .iter()
        .map(|s| BundleGovernanceEntity {
            item: s.item.clone(),
            source_file: s.file.clone(),
        })
        .collect();
    out.sort_by(|a, b| {
        (id_of(&a.item), a.source_file.as_str()).cmp(&(id_of(&b.item), b.source_file.as_str()))
    });
    out
}

fn build_owned_list<T: Clone>(
    items: &[Sourced<T>],
    resolved_owners: &BTreeMap<String, String>,
    id_of: impl Fn(&T) -> &str,
) -> Vec<BundleOwnedEntity<T>> {
    let mut out: Vec<BundleOwnedEntity<T>> = items
        .iter()
        .map(|s| {
            let id = id_of(&s.item);
            BundleOwnedEntity {
                item: s.item.clone(),
                resolved_owner: resolved_owners.get(id).cloned(),
                source_file: s.file.clone(),
            }
        })
        .collect();
    out.sort_by(|a, b| {
        (id_of(&a.item), a.source_file.as_str()).cmp(&(id_of(&b.item), b.source_file.as_str()))
    });
    out
}

fn build_bundle_model(
    project: &LoadedProject,
    resolved_owners: &BTreeMap<String, String>,
) -> BundleModel {
    BundleModel {
        teams: build_governance_list(&project.teams, |t| &t.id),
        domains: build_governance_list(&project.domains, |d| &d.id),
        functions: build_owned_list(&project.functions, resolved_owners, |f| &f.id),
        interfaces: build_owned_list(&project.interfaces, resolved_owners, |i| &i.id),
        nodes: build_owned_list(&project.nodes, resolved_owners, |n| &n.id),
        networks: build_owned_list(&project.networks, resolved_owners, |n| &n.id),
        links: build_owned_list(&project.links, resolved_owners, |l| &l.id),
        power_rails: build_owned_list(&project.power_rails, resolved_owners, |r| &r.id),
        power_channels: build_owned_list(&project.power_channels, resolved_owners, |c| &c.id),
        function_allocations: build_owned_list(
            &project.function_allocations,
            resolved_owners,
            |a| &a.id,
        ),
        interface_routes: build_owned_list(&project.interface_routes, resolved_owners, |r| &r.id),
    }
}

struct TraceBuilder {
    kinds: BTreeMap<String, (EntityKind, EntityLayer)>,
    upstream: BTreeMap<String, BTreeSet<String>>,
    downstream: BTreeMap<String, BTreeSet<String>>,
    related: BTreeMap<String, BTreeSet<String>>,
}

impl TraceBuilder {
    fn new() -> Self {
        Self {
            kinds: BTreeMap::new(),
            upstream: BTreeMap::new(),
            downstream: BTreeMap::new(),
            related: BTreeMap::new(),
        }
    }

    fn register(&mut self, id: &str, kind: EntityKind, layer: EntityLayer) {
        self.kinds.entry(id.to_string()).or_insert((kind, layer));
    }

    fn add_directed(&mut self, upstream_id: &str, downstream_id: &str) {
        if upstream_id == downstream_id
            || !self.kinds.contains_key(upstream_id)
            || !self.kinds.contains_key(downstream_id)
        {
            return;
        }
        self.downstream
            .entry(upstream_id.to_string())
            .or_default()
            .insert(downstream_id.to_string());
        self.upstream
            .entry(downstream_id.to_string())
            .or_default()
            .insert(upstream_id.to_string());
        self.add_related(upstream_id, downstream_id);
    }

    fn add_related(&mut self, a: &str, b: &str) {
        if a == b || !self.kinds.contains_key(a) || !self.kinds.contains_key(b) {
            return;
        }
        self.related
            .entry(a.to_string())
            .or_default()
            .insert(b.to_string());
        self.related
            .entry(b.to_string())
            .or_default()
            .insert(a.to_string());
    }

    fn finish(self) -> BTreeMap<String, TraceabilityEntry> {
        self.kinds
            .into_iter()
            .map(|(id, (kind, layer))| {
                let upstream = self
                    .upstream
                    .get(&id)
                    .map(|s| s.iter().cloned().collect())
                    .unwrap_or_default();
                let downstream = self
                    .downstream
                    .get(&id)
                    .map(|s| s.iter().cloned().collect())
                    .unwrap_or_default();
                let related = self
                    .related
                    .get(&id)
                    .map(|s| s.iter().cloned().collect())
                    .unwrap_or_default();
                (
                    id.clone(),
                    TraceabilityEntry {
                        entity_id: id,
                        kind,
                        layer,
                        upstream,
                        downstream,
                        related,
                    },
                )
            })
            .collect()
    }
}

fn build_traceability_index(
    project: &LoadedProject,
    budgets: &BudgetReport,
) -> BTreeMap<String, TraceabilityEntry> {
    let mut tb = TraceBuilder::new();

    for s in &project.functions {
        tb.register(&s.item.id, EntityKind::LogicalFunction, EntityLayer::Logical);
    }
    for s in &project.interfaces {
        tb.register(&s.item.id, EntityKind::Interface, EntityLayer::Logical);
    }
    for s in &project.nodes {
        tb.register(&s.item.id, EntityKind::Node, EntityLayer::Physical);
    }
    for s in &project.networks {
        tb.register(&s.item.id, EntityKind::Network, EntityLayer::Physical);
    }
    for s in &project.links {
        tb.register(&s.item.id, EntityKind::Link, EntityLayer::Physical);
    }
    for s in &project.power_rails {
        tb.register(&s.item.id, EntityKind::PowerRail, EntityLayer::Physical);
    }
    for s in &project.power_channels {
        tb.register(&s.item.id, EntityKind::PowerChannel, EntityLayer::Physical);
    }
    for s in &project.function_allocations {
        tb.register(
            &s.item.id,
            EntityKind::FunctionAllocation,
            EntityLayer::Allocation,
        );
    }
    for s in &project.interface_routes {
        tb.register(
            &s.item.id,
            EntityKind::InterfaceRoute,
            EntityLayer::Allocation,
        );
    }

    // Logical dataflow: producer -> Interface -> consumers
    for s in &project.interfaces {
        if let Some(producer) = s.item.producer_id() {
            tb.add_directed(producer, &s.item.id);
        }
        for consumer in &s.item.consumers {
            tb.add_directed(&s.item.id, consumer);
        }
    }

    // Physical communication connectivity: Nodes <-> Links <-> Networks
    for s in &project.links {
        let link = &s.item;
        tb.add_related(&link.from_node, &link.id);
        if let Some(to_node) = link.to_node.as_deref() {
            tb.add_related(&link.id, to_node);
            tb.add_related(&link.from_node, to_node);
        }
        if let Some(net) = link.network.as_deref() {
            tb.add_related(&link.id, net);
            tb.add_related(&link.from_node, net);
            if let Some(to_node) = link.to_node.as_deref() {
                tb.add_related(to_node, net);
            }
        }
    }

    // Physical power flow: source (PowerRail | Node | PowerChannel) -> PowerChannel -> targets
    for s in &project.power_channels {
        let ch = &s.item;
        tb.add_directed(&ch.source, &ch.id);
        for target in &ch.targets {
            tb.add_directed(&ch.id, target);
        }
    }

    // Compute hosting: Node -> LogicalFunction (and FunctionAllocation relations)
    for s in &project.function_allocations {
        let alloc = &s.item;
        tb.add_directed(&alloc.node, &alloc.function);
        tb.add_related(&alloc.id, &alloc.node);
        tb.add_related(&alloc.id, &alloc.function);
    }

    // Resolved network routes: Network/Link -> Interface
    for (iface_id, route) in &budgets.network.routes {
        for net_id in &route.traversed_networks {
            tb.add_directed(net_id, iface_id);
        }
        for link_id in &route.traversed_links {
            tb.add_directed(link_id, iface_id);
        }
    }

    // Explicit InterfaceRoute relations
    for s in &project.interface_routes {
        let route = &s.item;
        tb.add_related(&route.id, &route.interface);
        for hop in &route.path {
            tb.add_related(&route.id, hop);
        }
    }

    tb.finish()
}
