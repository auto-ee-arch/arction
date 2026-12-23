use crate::diagnostics::{
    BandwidthUtilization, BudgetReport, CheckReport, CheckStatus, ComputeBudgetReport,
    ComputeDimensionUtilization, Diagnostic, NetworkBudgetReport, PowerBudgetReport,
    PowerModeUtilization, Severity,
};
use crate::git_snapshot::resolve_target_dir;
use crate::impact::{analyze_impact, DirectOwnerChange, ImpactedTeam};
use crate::loader::{check_loaded_project, load_project};
use crate::model::{LoadedProject, Sourced};
use crate::ownership::{OwnedEntity, OwnedEntityRef, OwnerResolver};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntityLayer {
    Governance,
    Logical,
    Physical,
    Allocation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntityKind {
    Team,
    Domain,
    LogicalFunction,
    Interface,
    Node,
    Network,
    Link,
    PowerRail,
    PowerChannel,
    FunctionAllocation,
    InterfaceRoute,
}

impl EntityKind {
    pub fn layer(self) -> EntityLayer {
        match self {
            Self::Team | Self::Domain => EntityLayer::Governance,
            Self::LogicalFunction | Self::Interface => EntityLayer::Logical,
            Self::Node | Self::Network | Self::Link | Self::PowerRail | Self::PowerChannel => {
                EntityLayer::Physical
            }
            Self::FunctionAllocation | Self::InterfaceRoute => EntityLayer::Allocation,
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Team => "Team",
            Self::Domain => "Domain",
            Self::LogicalFunction => "LogicalFunction",
            Self::Interface => "Interface",
            Self::Node => "Node",
            Self::Network => "Network",
            Self::Link => "Link",
            Self::PowerRail => "PowerRail",
            Self::PowerChannel => "PowerChannel",
            Self::FunctionAllocation => "FunctionAllocation",
            Self::InterfaceRoute => "InterfaceRoute",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct FieldChange {
    pub field: String,
    pub before: Value,
    pub after: Value,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct EntityDiff {
    pub layer: EntityLayer,
    pub kind: EntityKind,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub change: ChangeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_owner: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub field_changes: Vec<FieldChange>,
}

const DELTA_EPSILON: f64 = 1e-9;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BudgetStateChange {
    Unchanged,
    IntroducedWarning,
    IntroducedError,
    ResolvedWarning,
    ResolvedError,
    DowngradedToWarning,
}

impl BudgetStateChange {
    pub fn classify(before: Option<CheckStatus>, after: Option<CheckStatus>) -> Self {
        match (before, after) {
            (Some(CheckStatus::Warning), Some(CheckStatus::Warning))
            | (Some(CheckStatus::Error), Some(CheckStatus::Error))
            | (None | Some(CheckStatus::Ok), None | Some(CheckStatus::Ok)) => Self::Unchanged,
            (None | Some(CheckStatus::Ok), Some(CheckStatus::Warning)) => Self::IntroducedWarning,
            (None | Some(CheckStatus::Ok) | Some(CheckStatus::Warning), Some(CheckStatus::Error)) => {
                Self::IntroducedError
            }
            (Some(CheckStatus::Warning), None | Some(CheckStatus::Ok)) => Self::ResolvedWarning,
            (Some(CheckStatus::Error), None | Some(CheckStatus::Ok)) => Self::ResolvedError,
            (Some(CheckStatus::Error), Some(CheckStatus::Warning)) => Self::DowngradedToWarning,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkResourceKind {
    Network,
    Link,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct NetworkBudgetDelta {
    pub kind: NetworkResourceKind,
    pub id: String,
    pub before_avg_mbps: Option<f64>,
    pub after_avg_mbps: Option<f64>,
    pub delta_avg_mbps: f64,
    pub before_peak_mbps: Option<f64>,
    pub after_peak_mbps: Option<f64>,
    pub delta_peak_mbps: f64,
    pub before_max_bandwidth_mbps: Option<f64>,
    pub after_max_bandwidth_mbps: Option<f64>,
    pub before_avg_utilization_pct: Option<f64>,
    pub after_avg_utilization_pct: Option<f64>,
    pub delta_avg_utilization_pct: Option<f64>,
    pub before_peak_utilization_pct: Option<f64>,
    pub after_peak_utilization_pct: Option<f64>,
    pub delta_peak_utilization_pct: Option<f64>,
    pub before_status: Option<CheckStatus>,
    pub after_status: Option<CheckStatus>,
    pub state_change: BudgetStateChange,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub added_interfaces: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_interfaces: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PowerResourceKind {
    PowerRail,
    PowerChannel,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct PowerBudgetDelta {
    pub kind: PowerResourceKind,
    pub id: String,
    pub mode: String,
    pub before_power_w: Option<f64>,
    pub after_power_w: Option<f64>,
    pub delta_power_w: f64,
    pub before_current_a: Option<f64>,
    pub after_current_a: Option<f64>,
    pub delta_current_a: Option<f64>,
    pub before_utilization_pct: Option<f64>,
    pub after_utilization_pct: Option<f64>,
    pub delta_utilization_pct: Option<f64>,
    pub before_status: Option<CheckStatus>,
    pub after_status: Option<CheckStatus>,
    pub state_change: BudgetStateChange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputeResourceKind {
    Node,
    ComputePartition,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ComputeBudgetDelta {
    pub kind: ComputeResourceKind,
    pub node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partition_id: Option<String>,
    pub dimension: String,
    pub before_demand: Option<f64>,
    pub after_demand: Option<f64>,
    pub delta_demand: f64,
    pub before_capacity: Option<f64>,
    pub after_capacity: Option<f64>,
    pub before_utilization_pct: Option<f64>,
    pub after_utilization_pct: Option<f64>,
    pub delta_utilization_pct: Option<f64>,
    pub before_status: Option<CheckStatus>,
    pub after_status: Option<CheckStatus>,
    pub state_change: BudgetStateChange,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct BudgetDeltas {
    pub network: Vec<NetworkBudgetDelta>,
    pub power: Vec<PowerBudgetDelta>,
    pub compute: Vec<ComputeBudgetDelta>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct DiffSummary {
    pub added: usize,
    pub modified: usize,
    pub removed: usize,
    pub budget_changes: usize,
    pub introduced_warnings: usize,
    pub introduced_errors: usize,
    pub resolved_warnings: usize,
    pub resolved_errors: usize,
    pub direct_teams: usize,
    pub impacted_teams: usize,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct DiffReport {
    pub base: String,
    pub head: String,
    pub base_status: CheckStatus,
    pub head_status: CheckStatus,
    pub summary: DiffSummary,
    pub entities: Vec<EntityDiff>,
    pub budgets: BudgetDeltas,
    pub direct_changes: Vec<DirectOwnerChange>,
    pub impacted_teams: Vec<ImpactedTeam>,
}

#[derive(Debug)]
pub enum DiffError {
    LoadFailed {
        side: &'static str,
        target: String,
        diagnostics: Vec<Diagnostic>,
    },
    InvalidTarget {
        side: &'static str,
        target: String,
        reason: String,
    },
}

impl fmt::Display for DiffError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LoadFailed {
                side,
                target,
                diagnostics,
            } => {
                writeln!(f, "failed to load {side} Architecture Project '{target}':")?;
                for d in diagnostics {
                    let loc = d.file.as_deref().unwrap_or("<project>");
                    writeln!(f, "  [{}] {loc}: {}", d.code, d.message)?;
                }
                Ok(())
            }
            Self::InvalidTarget {
                side,
                target,
                reason,
            } => write!(f, "failed to resolve {side} '{target}': {reason}"),
        }
    }
}

impl std::error::Error for DiffError {}

pub fn diff_directories(base_dir: &Path, head_dir: &Path) -> Result<DiffReport, DiffError> {
    let base_label = base_dir.to_string_lossy().to_string();
    let head_label = head_dir.to_string_lossy().to_string();

    let (base_project, base_check) = load_and_check_dir("base", &base_label, base_dir)?;
    let (head_project, head_check) = load_and_check_dir("head", &head_label, head_dir)?;

    Ok(compute_diff(
        base_label,
        &base_project,
        &base_check,
        head_label,
        &head_project,
        &head_check,
    ))
}

pub fn diff_revisions(repo_root: &Path, base: &str, head: &str) -> Result<DiffReport, DiffError> {
    let resolved_base = resolve_target_dir("base", base, repo_root)?;
    let resolved_head = resolve_target_dir("head", head, repo_root)?;

    let (base_project, base_check) = load_and_check_dir("base", base, resolved_base.path())?;
    let (head_project, head_check) = load_and_check_dir("head", head, resolved_head.path())?;

    Ok(compute_diff(
        base.to_string(),
        &base_project,
        &base_check,
        head.to_string(),
        &head_project,
        &head_check,
    ))
}

fn load_and_check_dir(
    side: &'static str,
    label: &str,
    dir: &Path,
) -> Result<(LoadedProject, CheckReport), DiffError> {
    if !dir.is_dir() {
        return Err(DiffError::InvalidTarget {
            side,
            target: label.to_string(),
            reason: "directory does not exist".to_string(),
        });
    }

    let loaded = load_project(dir);
    let load_errors: Vec<Diagnostic> = loaded
        .diagnostics
        .iter()
        .filter(|d| d.severity == Severity::Error)
        .cloned()
        .collect();
    if !load_errors.is_empty() {
        return Err(DiffError::LoadFailed {
            side,
            target: label.to_string(),
            diagnostics: load_errors,
        });
    }

    let Some(project) = loaded.project else {
        return Err(DiffError::LoadFailed {
            side,
            target: label.to_string(),
            diagnostics: loaded.diagnostics,
        });
    };

    let check = check_loaded_project(
        &project,
        loaded.schema_version,
        label.to_string(),
        loaded.diagnostics,
    );
    Ok((project, check))
}

pub fn compute_diff(
    base_label: String,
    base_project: &LoadedProject,
    base_check: &CheckReport,
    head_label: String,
    head_project: &LoadedProject,
    head_check: &CheckReport,
) -> DiffReport {
    let entities = diff_entities(base_project, head_project);
    let budgets = diff_budgets(&base_check.budgets, &head_check.budgets);
    let impact = analyze_impact(
        base_project,
        base_check,
        head_project,
        head_check,
        &entities,
        &budgets,
    );

    let mut summary = DiffSummary::default();
    for e in &entities {
        match e.change {
            ChangeKind::Added => summary.added += 1,
            ChangeKind::Modified => summary.modified += 1,
            ChangeKind::Removed => summary.removed += 1,
        }
    }

    let state_changes = budgets
        .network
        .iter()
        .map(|d| d.state_change)
        .chain(budgets.power.iter().map(|d| d.state_change))
        .chain(budgets.compute.iter().map(|d| d.state_change));

    summary.budget_changes =
        budgets.network.len() + budgets.power.len() + budgets.compute.len();
    for sc in state_changes {
        match sc {
            BudgetStateChange::IntroducedWarning => summary.introduced_warnings += 1,
            BudgetStateChange::IntroducedError => summary.introduced_errors += 1,
            BudgetStateChange::ResolvedWarning => summary.resolved_warnings += 1,
            BudgetStateChange::ResolvedError | BudgetStateChange::DowngradedToWarning => {
                summary.resolved_errors += 1;
            }
            BudgetStateChange::Unchanged => {}
        }
    }
    summary.direct_teams = impact.direct_changes.len();
    summary.impacted_teams = impact.impacted_teams.len();

    DiffReport {
        base: base_label,
        head: head_label,
        base_status: base_check.status,
        head_status: head_check.status,
        summary,
        entities,
        budgets,
        direct_changes: impact.direct_changes,
        impacted_teams: impact.impacted_teams,
    }
}

struct SnapshotEntry {
    name: Option<String>,
    file: String,
    owner: Option<String>,
    value: Value,
}

fn diff_entities(base: &LoadedProject, head: &LoadedProject) -> Vec<EntityDiff> {
    let base_resolver = OwnerResolver::from_project(base);
    let head_resolver = OwnerResolver::from_project(head);

    let mut diffs = Vec::new();

    diff_slice(
        EntityKind::Team,
        snapshot_unowned(&base.teams, |t| (&t.id, Some(t.name.clone()), Some(t.id.clone()))),
        snapshot_unowned(&head.teams, |t| (&t.id, Some(t.name.clone()), Some(t.id.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Domain,
        snapshot_unowned(&base.domains, |d| {
            (&d.id, Some(d.name.clone()), d.default_owner.clone())
        }),
        snapshot_unowned(&head.domains, |d| {
            (&d.id, Some(d.name.clone()), d.default_owner.clone())
        }),
        &mut diffs,
    );
    diff_slice(
        EntityKind::LogicalFunction,
        snapshot_owned(&base.functions, &base_resolver, |f| Some(f.name.clone())),
        snapshot_owned(&head.functions, &head_resolver, |f| Some(f.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Interface,
        snapshot_owned(&base.interfaces, &base_resolver, |i| Some(i.name.clone())),
        snapshot_owned(&head.interfaces, &head_resolver, |i| Some(i.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Node,
        snapshot_owned(&base.nodes, &base_resolver, |n| Some(n.name.clone())),
        snapshot_owned(&head.nodes, &head_resolver, |n| Some(n.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Network,
        snapshot_owned(&base.networks, &base_resolver, |n| Some(n.name.clone())),
        snapshot_owned(&head.networks, &head_resolver, |n| Some(n.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Link,
        snapshot_owned(&base.links, &base_resolver, |l| Some(l.name.clone())),
        snapshot_owned(&head.links, &head_resolver, |l| Some(l.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::PowerRail,
        snapshot_owned(&base.power_rails, &base_resolver, |r| Some(r.name.clone())),
        snapshot_owned(&head.power_rails, &head_resolver, |r| Some(r.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::PowerChannel,
        snapshot_owned(&base.power_channels, &base_resolver, |c| {
            Some(c.name.clone())
        }),
        snapshot_owned(&head.power_channels, &head_resolver, |c| {
            Some(c.name.clone())
        }),
        &mut diffs,
    );
    diff_slice(
        EntityKind::FunctionAllocation,
        snapshot_owned(&base.function_allocations, &base_resolver, |_| None),
        snapshot_owned(&head.function_allocations, &head_resolver, |_| None),
        &mut diffs,
    );
    diff_slice(
        EntityKind::InterfaceRoute,
        snapshot_owned(&base.interface_routes, &base_resolver, |_| None),
        snapshot_owned(&head.interface_routes, &head_resolver, |_| None),
        &mut diffs,
    );

    diffs.sort_by(|a, b| {
        (a.layer, a.kind, a.id.as_str(), a.change).cmp(&(b.layer, b.kind, b.id.as_str(), b.change))
    });
    diffs
}

fn snapshot_unowned<T, F>(items: &[Sourced<T>], meta: F) -> BTreeMap<String, SnapshotEntry>
where
    T: Serialize,
    F: Fn(&T) -> (&str, Option<String>, Option<String>),
{
    let mut map = BTreeMap::new();
    for s in items {
        let (id, name, owner) = meta(&s.item);
        map.entry(id.to_string()).or_insert_with(|| SnapshotEntry {
            name,
            file: s.file.clone(),
            owner,
            value: serde_json::to_value(&s.item).unwrap_or(Value::Null),
        });
    }
    map
}

fn snapshot_owned<T, F>(
    items: &[Sourced<T>],
    resolver: &OwnerResolver<'_>,
    name_fn: F,
) -> BTreeMap<String, SnapshotEntry>
where
    T: OwnedEntity + Serialize,
    F: Fn(&T) -> Option<String>,
{
    let mut map = BTreeMap::new();
    for s in items {
        let id = s.item.id();
        let owner = resolver
            .resolve(OwnedEntityRef {
                id,
                file: s.file.as_str(),
                owner: s.item.owner(),
                domain: s.item.domain(),
            })
            .ok()
            .map(str::to_string);
        map.entry(id.to_string()).or_insert_with(|| SnapshotEntry {
            name: name_fn(&s.item),
            file: s.file.clone(),
            owner,
            value: serde_json::to_value(&s.item).unwrap_or(Value::Null),
        });
    }
    map
}

fn diff_slice(
    kind: EntityKind,
    base: BTreeMap<String, SnapshotEntry>,
    head: BTreeMap<String, SnapshotEntry>,
    out: &mut Vec<EntityDiff>,
) {
    let mut ids: BTreeSet<&str> = BTreeSet::new();
    for k in base.keys() {
        ids.insert(k.as_str());
    }
    for k in head.keys() {
        ids.insert(k.as_str());
    }

    for id in ids {
        match (base.get(id), head.get(id)) {
            (None, Some(h)) => {
                out.push(EntityDiff {
                    layer: kind.layer(),
                    kind,
                    id: id.to_string(),
                    name: h.name.clone(),
                    change: ChangeKind::Added,
                    base_file: None,
                    head_file: Some(h.file.clone()),
                    base_owner: None,
                    head_owner: h.owner.clone(),
                    field_changes: Vec::new(),
                });
            }
            (Some(b), None) => {
                out.push(EntityDiff {
                    layer: kind.layer(),
                    kind,
                    id: id.to_string(),
                    name: b.name.clone(),
                    change: ChangeKind::Removed,
                    base_file: Some(b.file.clone()),
                    head_file: None,
                    base_owner: b.owner.clone(),
                    head_owner: None,
                    field_changes: Vec::new(),
                });
            }
            (Some(b), Some(h)) => {
                let field_changes = diff_json_objects(&b.value, &h.value);
                if !field_changes.is_empty() {
                    out.push(EntityDiff {
                        layer: kind.layer(),
                        kind,
                        id: id.to_string(),
                        name: h.name.clone().or_else(|| b.name.clone()),
                        change: ChangeKind::Modified,
                        base_file: Some(b.file.clone()),
                        head_file: Some(h.file.clone()),
                        base_owner: b.owner.clone(),
                        head_owner: h.owner.clone(),
                        field_changes,
                    });
                }
            }
            (None, None) => {}
        }
    }
}

fn diff_json_objects(before: &Value, after: &Value) -> Vec<FieldChange> {
    let (Some(b_map), Some(a_map)) = (before.as_object(), after.as_object()) else {
        if before == after {
            return Vec::new();
        }
        return vec![FieldChange {
            field: "<value>".to_string(),
            before: before.clone(),
            after: after.clone(),
        }];
    };

    let mut keys: BTreeSet<&str> = BTreeSet::new();
    for k in b_map.keys() {
        keys.insert(k.as_str());
    }
    for k in a_map.keys() {
        keys.insert(k.as_str());
    }

    let mut changes = Vec::new();
    for key in keys {
        let bv = b_map.get(key).unwrap_or(&Value::Null);
        let av = a_map.get(key).unwrap_or(&Value::Null);
        if bv != av {
            changes.push(FieldChange {
                field: key.to_string(),
                before: bv.clone(),
                after: av.clone(),
            });
        }
    }
    changes
}

fn opt_f64_changed(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => (x - y).abs() > DELTA_EPSILON,
        (None, None) => false,
        _ => true,
    }
}

fn opt_f64_delta(before: Option<f64>, after: Option<f64>) -> Option<f64> {
    match (before, after) {
        (Some(b), Some(a)) => Some(a - b),
        (None, Some(a)) => Some(a),
        (Some(b), None) => Some(-b),
        (None, None) => None,
    }
}

fn diff_budgets(base: &BudgetReport, head: &BudgetReport) -> BudgetDeltas {
    BudgetDeltas {
        network: diff_network_budgets(&base.network, &head.network),
        power: diff_power_budgets(&base.power, &head.power),
        compute: diff_compute_budgets(&base.compute, &head.compute),
    }
}

fn diff_network_budgets(
    base: &NetworkBudgetReport,
    head: &NetworkBudgetReport,
) -> Vec<NetworkBudgetDelta> {
    let mut out = Vec::new();
    diff_bandwidth_map(
        NetworkResourceKind::Network,
        &base.networks,
        &head.networks,
        &mut out,
    );
    diff_bandwidth_map(
        NetworkResourceKind::Link,
        &base.links,
        &head.links,
        &mut out,
    );
    out.sort_by(|a, b| (a.kind, a.id.as_str()).cmp(&(b.kind, b.id.as_str())));
    out
}

fn diff_bandwidth_map(
    kind: NetworkResourceKind,
    base: &BTreeMap<String, BandwidthUtilization>,
    head: &BTreeMap<String, BandwidthUtilization>,
    out: &mut Vec<NetworkBudgetDelta>,
) {
    let mut ids: BTreeSet<&str> = BTreeSet::new();
    for id in base.keys() {
        ids.insert(id.as_str());
    }
    for id in head.keys() {
        ids.insert(id.as_str());
    }

    for id in ids {
        let b = base.get(id);
        let h = head.get(id);

        let before_avg = b.map(|u| u.avg_mbps);
        let after_avg = h.map(|u| u.avg_mbps);
        let before_peak = b.map(|u| u.peak_mbps);
        let after_peak = h.map(|u| u.peak_mbps);
        let before_max = b.and_then(|u| u.max_bandwidth_mbps);
        let after_max = h.and_then(|u| u.max_bandwidth_mbps);
        let before_avg_pct = b.and_then(|u| u.avg_utilization_pct);
        let after_avg_pct = h.and_then(|u| u.avg_utilization_pct);
        let before_peak_pct = b.and_then(|u| u.peak_utilization_pct);
        let after_peak_pct = h.and_then(|u| u.peak_utilization_pct);
        let before_status = b.map(|u| u.status);
        let after_status = h.map(|u| u.status);

        let base_ifaces: BTreeSet<&str> = b
            .map(|u| u.interfaces.iter().map(String::as_str).collect())
            .unwrap_or_default();
        let head_ifaces: BTreeSet<&str> = h
            .map(|u| u.interfaces.iter().map(String::as_str).collect())
            .unwrap_or_default();
        let added_interfaces: Vec<String> = head_ifaces
            .difference(&base_ifaces)
            .map(|s| (*s).to_string())
            .collect();
        let removed_interfaces: Vec<String> = base_ifaces
            .difference(&head_ifaces)
            .map(|s| (*s).to_string())
            .collect();

        let changed = b.is_none()
            || h.is_none()
            || opt_f64_changed(before_avg, after_avg)
            || opt_f64_changed(before_peak, after_peak)
            || opt_f64_changed(before_max, after_max)
            || opt_f64_changed(before_avg_pct, after_avg_pct)
            || opt_f64_changed(before_peak_pct, after_peak_pct)
            || before_status != after_status
            || !added_interfaces.is_empty()
            || !removed_interfaces.is_empty();

        if !changed {
            continue;
        }

        out.push(NetworkBudgetDelta {
            kind,
            id: id.to_string(),
            before_avg_mbps: before_avg,
            after_avg_mbps: after_avg,
            delta_avg_mbps: after_avg.unwrap_or(0.0) - before_avg.unwrap_or(0.0),
            before_peak_mbps: before_peak,
            after_peak_mbps: after_peak,
            delta_peak_mbps: after_peak.unwrap_or(0.0) - before_peak.unwrap_or(0.0),
            before_max_bandwidth_mbps: before_max,
            after_max_bandwidth_mbps: after_max,
            before_avg_utilization_pct: before_avg_pct,
            after_avg_utilization_pct: after_avg_pct,
            delta_avg_utilization_pct: opt_f64_delta(before_avg_pct, after_avg_pct),
            before_peak_utilization_pct: before_peak_pct,
            after_peak_utilization_pct: after_peak_pct,
            delta_peak_utilization_pct: opt_f64_delta(before_peak_pct, after_peak_pct),
            before_status,
            after_status,
            state_change: BudgetStateChange::classify(before_status, after_status),
            added_interfaces,
            removed_interfaces,
        });
    }
}

fn diff_power_budgets(
    base: &PowerBudgetReport,
    head: &PowerBudgetReport,
) -> Vec<PowerBudgetDelta> {
    let mut out = Vec::new();

    let mut rail_ids: BTreeSet<&str> = BTreeSet::new();
    for id in base.rails.keys() {
        rail_ids.insert(id.as_str());
    }
    for id in head.rails.keys() {
        rail_ids.insert(id.as_str());
    }
    for id in rail_ids {
        let base_modes = base.rails.get(id).map(|r| &r.modes);
        let head_modes = head.rails.get(id).map(|r| &r.modes);
        diff_power_modes(
            PowerResourceKind::PowerRail,
            id,
            base_modes,
            head_modes,
            &mut out,
        );
    }

    let mut ch_ids: BTreeSet<&str> = BTreeSet::new();
    for id in base.channels.keys() {
        ch_ids.insert(id.as_str());
    }
    for id in head.channels.keys() {
        ch_ids.insert(id.as_str());
    }
    for id in ch_ids {
        let base_modes = base.channels.get(id).map(|c| &c.modes);
        let head_modes = head.channels.get(id).map(|c| &c.modes);
        diff_power_modes(
            PowerResourceKind::PowerChannel,
            id,
            base_modes,
            head_modes,
            &mut out,
        );
    }

    out.sort_by(|a, b| {
        (a.kind, a.id.as_str(), a.mode.as_str()).cmp(&(b.kind, b.id.as_str(), b.mode.as_str()))
    });
    out
}

fn diff_power_modes(
    kind: PowerResourceKind,
    id: &str,
    base_modes: Option<&BTreeMap<String, PowerModeUtilization>>,
    head_modes: Option<&BTreeMap<String, PowerModeUtilization>>,
    out: &mut Vec<PowerBudgetDelta>,
) {
    let mut modes: BTreeSet<&str> = BTreeSet::new();
    if let Some(m) = base_modes {
        for k in m.keys() {
            modes.insert(k.as_str());
        }
    }
    if let Some(m) = head_modes {
        for k in m.keys() {
            modes.insert(k.as_str());
        }
    }

    for mode in modes {
        let b = base_modes.and_then(|m| m.get(mode));
        let h = head_modes.and_then(|m| m.get(mode));

        let before_power = b.map(|u| u.power_w);
        let after_power = h.map(|u| u.power_w);
        let before_current = b.and_then(|u| u.current_a);
        let after_current = h.and_then(|u| u.current_a);
        let before_pct = b.and_then(|u| u.utilization_pct);
        let after_pct = h.and_then(|u| u.utilization_pct);
        let before_status = b.map(|u| u.status);
        let after_status = h.map(|u| u.status);

        let changed = b.is_none()
            || h.is_none()
            || opt_f64_changed(before_power, after_power)
            || opt_f64_changed(before_current, after_current)
            || opt_f64_changed(before_pct, after_pct)
            || before_status != after_status;

        if !changed {
            continue;
        }

        out.push(PowerBudgetDelta {
            kind,
            id: id.to_string(),
            mode: mode.to_string(),
            before_power_w: before_power,
            after_power_w: after_power,
            delta_power_w: after_power.unwrap_or(0.0) - before_power.unwrap_or(0.0),
            before_current_a: before_current,
            after_current_a: after_current,
            delta_current_a: opt_f64_delta(before_current, after_current),
            before_utilization_pct: before_pct,
            after_utilization_pct: after_pct,
            delta_utilization_pct: opt_f64_delta(before_pct, after_pct),
            before_status,
            after_status,
            state_change: BudgetStateChange::classify(before_status, after_status),
        });
    }
}

fn diff_compute_budgets(
    base: &ComputeBudgetReport,
    head: &ComputeBudgetReport,
) -> Vec<ComputeBudgetDelta> {
    let mut out = Vec::new();
    let mut node_ids: BTreeSet<&str> = BTreeSet::new();
    for id in base.nodes.keys() {
        node_ids.insert(id.as_str());
    }
    for id in head.nodes.keys() {
        node_ids.insert(id.as_str());
    }

    for node_id in node_ids {
        let b_node = base.nodes.get(node_id);
        let h_node = head.nodes.get(node_id);

        diff_compute_dimensions(
            ComputeResourceKind::Node,
            node_id,
            None,
            b_node.map(|n| &n.dimensions),
            h_node.map(|n| &n.dimensions),
            &mut out,
        );

        let mut part_ids: BTreeSet<&str> = BTreeSet::new();
        if let Some(n) = b_node {
            for p in n.partitions.keys() {
                part_ids.insert(p.as_str());
            }
        }
        if let Some(n) = h_node {
            for p in n.partitions.keys() {
                part_ids.insert(p.as_str());
            }
        }

        for part_id in part_ids {
            let b_part = b_node.and_then(|n| n.partitions.get(part_id));
            let h_part = h_node.and_then(|n| n.partitions.get(part_id));
            diff_compute_dimensions(
                ComputeResourceKind::ComputePartition,
                node_id,
                Some(part_id),
                b_part.map(|p| &p.dimensions),
                h_part.map(|p| &p.dimensions),
                &mut out,
            );
        }
    }

    out.sort_by(|a, b| {
        (
            a.node_id.as_str(),
            a.kind,
            a.partition_id.as_deref().unwrap_or(""),
            a.dimension.as_str(),
        )
            .cmp(&(
                b.node_id.as_str(),
                b.kind,
                b.partition_id.as_deref().unwrap_or(""),
                b.dimension.as_str(),
            ))
    });
    out
}

fn diff_compute_dimensions(
    kind: ComputeResourceKind,
    node_id: &str,
    partition_id: Option<&str>,
    base_dims: Option<&BTreeMap<String, ComputeDimensionUtilization>>,
    head_dims: Option<&BTreeMap<String, ComputeDimensionUtilization>>,
    out: &mut Vec<ComputeBudgetDelta>,
) {
    let mut dims: BTreeSet<&str> = BTreeSet::new();
    if let Some(m) = base_dims {
        for k in m.keys() {
            dims.insert(k.as_str());
        }
    }
    if let Some(m) = head_dims {
        for k in m.keys() {
            dims.insert(k.as_str());
        }
    }

    for dim in dims {
        let b = base_dims.and_then(|m| m.get(dim));
        let h = head_dims.and_then(|m| m.get(dim));

        let before_demand = b.map(|u| u.demand);
        let after_demand = h.map(|u| u.demand);
        let before_capacity = b.and_then(|u| u.capacity);
        let after_capacity = h.and_then(|u| u.capacity);
        let before_pct = b.and_then(|u| u.utilization_pct);
        let after_pct = h.and_then(|u| u.utilization_pct);
        let before_status = b.map(|u| u.status);
        let after_status = h.map(|u| u.status);

        let changed = b.is_none()
            || h.is_none()
            || opt_f64_changed(before_demand, after_demand)
            || opt_f64_changed(before_capacity, after_capacity)
            || opt_f64_changed(before_pct, after_pct)
            || before_status != after_status;

        if !changed {
            continue;
        }

        out.push(ComputeBudgetDelta {
            kind,
            node_id: node_id.to_string(),
            partition_id: partition_id.map(str::to_string),
            dimension: dim.to_string(),
            before_demand,
            after_demand,
            delta_demand: after_demand.unwrap_or(0.0) - before_demand.unwrap_or(0.0),
            before_capacity,
            after_capacity,
            before_utilization_pct: before_pct,
            after_utilization_pct: after_pct,
            delta_utilization_pct: opt_f64_delta(before_pct, after_pct),
            before_status,
            after_status,
            state_change: BudgetStateChange::classify(before_status, after_status),
        });
    }
}
