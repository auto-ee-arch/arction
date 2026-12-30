mod budgets;
mod entities;

use crate::problems::{CheckReport, CheckStatus, Problem, Severity};
use crate::git_snapshot::resolve_target_dir;
use crate::impact::{analyze_impact, DirectOwnerChange, ImpactedTeam};
use crate::loader::{check_loaded_project, load_semantic_project};
use crate::model::LoadedProject;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::Path;

pub(crate) const DELTA_EPSILON: f64 = 1e-9;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffSide {
    Base,
    Head,
}

impl DiffSide {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Base => "base",
            Self::Head => "head",
        }
    }
}

impl fmt::Display for DiffSide {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct CheckedProject<'a> {
    pub project: &'a LoadedProject,
    pub check: &'a CheckReport,
}

pub use crate::model::{EntityKind, EntityLayer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Removed,
}

impl ChangeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Modified => "modified",
            Self::Removed => "removed",
        }
    }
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

impl NetworkResourceKind {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Network => "Network",
            Self::Link => "Link",
        }
    }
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

impl PowerResourceKind {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::PowerRail => "PowerRail",
            Self::PowerChannel => "PowerChannel",
        }
    }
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
    pub before_max_power_w: Option<f64>,
    pub after_max_power_w: Option<f64>,
    pub before_max_current_a: Option<f64>,
    pub after_max_current_a: Option<f64>,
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

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ReprogrammingBudgetDelta {
    pub node_id: String,
    pub before_image_mb: Option<f64>,
    pub after_image_mb: Option<f64>,
    pub before_max_time_min: Option<f64>,
    pub after_max_time_min: Option<f64>,
    pub before_efficiency: Option<f64>,
    pub after_efficiency: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_bottleneck_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_bottleneck_id: Option<String>,
    pub before_bottleneck_mbps: Option<f64>,
    pub after_bottleneck_mbps: Option<f64>,
    pub before_estimated_time_min: Option<f64>,
    pub after_estimated_time_min: Option<f64>,
    pub delta_estimated_time_min: Option<f64>,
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
    #[serde(default)]
    pub reprogramming: Vec<ReprogrammingBudgetDelta>,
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
        side: DiffSide,
        target: String,
        problems: Vec<Problem>,
    },
    InvalidTarget {
        side: DiffSide,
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
                problems,
            } => {
                writeln!(f, "failed to load {side} Architecture Project '{target}':")?;
                for d in problems {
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
    diff_loaded_dirs(base_label, base_dir, head_label, head_dir)
}

/// Compare a Git base against the open project on disk. A base ref must
/// never be interpreted as a filesystem path supplied by the desktop UI.
pub fn diff_working_tree(project: &Path, base: &str) -> Result<DiffReport, DiffError> {
    let snapshot = crate::git_snapshot::materialize_git_ref(
        DiffSide::Base,
        base,
        project,
        crate::GitCommandPolicy::desktop_offline(),
    )?;
    diff_loaded_dirs(base.to_string(), snapshot.path(), ".".into(), project)
}

pub fn diff_revisions(repo_root: &Path, base: &str, head: &str) -> Result<DiffReport, DiffError> {
    let resolved_base = resolve_target_dir(DiffSide::Base, base, repo_root)?;
    let resolved_head = resolve_target_dir(DiffSide::Head, head, repo_root)?;
    diff_loaded_dirs(
        base.to_string(),
        resolved_base.path(),
        head.to_string(),
        resolved_head.path(),
    )
}

fn diff_loaded_dirs(
    base_label: String,
    base_dir: &Path,
    head_label: String,
    head_dir: &Path,
) -> Result<DiffReport, DiffError> {
    let (base_project, base_check) = load_and_check_dir(DiffSide::Base, &base_label, base_dir)?;
    let (head_project, head_check) = load_and_check_dir(DiffSide::Head, &head_label, head_dir)?;

    Ok(compute_diff(
        base_label,
        &base_project,
        &base_check,
        head_label,
        &head_project,
        &head_check,
    ))
}

pub(crate) fn load_and_check_dir(
    side: DiffSide,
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

    let loaded = load_semantic_project(dir);
    let load_errors: Vec<Problem> = loaded
        .problems
        .iter()
        .filter(|d| d.severity == Severity::Error)
        .cloned()
        .collect();
    if !load_errors.is_empty() {
        return Err(DiffError::LoadFailed {
            side,
            target: label.to_string(),
            problems: load_errors,
        });
    }

    let Some(project) = loaded.project else {
        return Err(DiffError::LoadFailed {
            side,
            target: label.to_string(),
            problems: loaded.problems,
        });
    };

    let check = check_loaded_project(
        &project,
        loaded.schema_version,
        label.to_string(),
        loaded.problems,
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
    let base = CheckedProject {
        project: base_project,
        check: base_check,
    };
    let head = CheckedProject {
        project: head_project,
        check: head_check,
    };

    let entities = entities::diff_entities(base, head);
    let budgets = budgets::diff_budgets(&base.check.budgets, &head.check.budgets);
    let impact = analyze_impact(base, head, &entities, &budgets);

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
        .chain(budgets.compute.iter().map(|d| d.state_change))
        .chain(budgets.reprogramming.iter().map(|d| d.state_change));

    summary.budget_changes = budgets.network.len()
        + budgets.power.len()
        + budgets.compute.len()
        + budgets.reprogramming.len();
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
        base_status: base.check.status,
        head_status: head.check.status,
        summary,
        entities,
        budgets,
        direct_changes: impact.direct_changes,
        impacted_teams: impact.impacted_teams,
    }
}

pub(crate) fn union_keys<'a, V>(
    a: Option<&'a BTreeMap<String, V>>,
    b: Option<&'a BTreeMap<String, V>>,
) -> BTreeSet<&'a str> {
    let mut keys = BTreeSet::new();
    if let Some(map) = a {
        keys.extend(map.keys().map(String::as_str));
    }
    if let Some(map) = b {
        keys.extend(map.keys().map(String::as_str));
    }
    keys
}

pub(crate) fn normalize_zero(v: f64) -> f64 {
    if v.abs() <= DELTA_EPSILON {
        0.0
    } else {
        v
    }
}

pub(crate) fn opt_f64_changed(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => (x - y).abs() > DELTA_EPSILON,
        (None, None) => false,
        _ => true,
    }
}
