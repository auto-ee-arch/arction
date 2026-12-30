use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Problem {
    pub code: String,
    pub severity: Severity,
    pub message: String,
    pub file: Option<String>,
    pub line: Option<usize>,
    pub entity_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    Ok,
    Warning,
    Error,
}

impl CheckStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Warning => "warning",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct EntityCounts {
    pub teams: usize,
    pub domains: usize,
    pub functions: usize,
    pub interfaces: usize,
    pub nodes: usize,
    pub networks: usize,
    pub links: usize,
    pub power_rails: usize,
    pub power_channels: usize,
    pub function_allocations: usize,
    pub interface_routes: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct CheckSummary {
    pub errors: usize,
    pub warnings: usize,
    pub entities: EntityCounts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteKind {
    IntraNode,
    Inferred,
    Explicit,
    Unrouted,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ResolvedTsnPath {
    pub route_id: Option<String>,
    pub member_index: usize,
    /// Producer-to-consumer order, including implicit Network attachments.
    pub links: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ResolvedInterfaceRoute {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tsn_paths: Vec<ResolvedTsnPath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vlan_id: Option<u16>,
    pub interface_id: String,
    pub avg_mbps: f64,
    pub peak_mbps: f64,
    pub kind: RouteKind,
    pub traversed_networks: Vec<String>,
    pub traversed_links: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct BandwidthUtilization {
    pub id: String,
    pub avg_mbps: f64,
    pub peak_mbps: f64,
    pub max_bandwidth_mbps: Option<f64>,
    pub avg_utilization_pct: Option<f64>,
    pub peak_utilization_pct: Option<f64>,
    pub status: CheckStatus,
    pub interfaces: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct NetworkBudgetReport {
    pub warning_pct: f64,
    pub error_pct: f64,
    pub networks: BTreeMap<String, BandwidthUtilization>,
    pub links: BTreeMap<String, BandwidthUtilization>,
    pub routes: BTreeMap<String, ResolvedInterfaceRoute>,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub struct PowerModeThresholds {
    pub warning_pct: f64,
    pub error_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct PowerModeUtilization {
    pub power_w: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_power_w: Option<f64>,
    pub current_a: Option<f64>,
    pub max_power_w: Option<f64>,
    pub max_current_a: Option<f64>,
    pub power_utilization_pct: Option<f64>,
    pub current_utilization_pct: Option<f64>,
    pub utilization_pct: Option<f64>,
    pub status: CheckStatus,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct PowerRailUtilization {
    pub id: String,
    pub voltage_v: f64,
    pub modes: BTreeMap<String, PowerModeUtilization>,
    pub status: CheckStatus,
    pub channels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct PowerChannelUtilization {
    pub id: String,
    pub source: String,
    pub targets: Vec<String>,
    pub voltage_v: Option<f64>,
    pub efficiency: f64,
    pub share_ratio: Option<f64>,
    pub modes: BTreeMap<String, PowerModeUtilization>,
    pub status: CheckStatus,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct PowerBudgetReport {
    pub power_modes: Vec<String>,
    pub warning_pct: f64,
    pub error_pct: f64,
    pub mode_thresholds: BTreeMap<String, PowerModeThresholds>,
    pub rails: BTreeMap<String, PowerRailUtilization>,
    pub channels: BTreeMap<String, PowerChannelUtilization>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ComputeDimensionUtilization {
    pub demand: f64,
    pub capacity: Option<f64>,
    pub utilization_pct: Option<f64>,
    pub status: CheckStatus,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ComputePartitionUtilization {
    pub id: String,
    pub dimensions: BTreeMap<String, ComputeDimensionUtilization>,
    pub max_utilization_pct: Option<f64>,
    pub status: CheckStatus,
    pub functions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ComputeNodeUtilization {
    pub id: String,
    pub dimensions: BTreeMap<String, ComputeDimensionUtilization>,
    pub max_utilization_pct: Option<f64>,
    pub status: CheckStatus,
    pub functions: Vec<String>,
    pub partitions: BTreeMap<String, ComputePartitionUtilization>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct ComputeBudgetReport {
    pub warning_pct: f64,
    pub error_pct: f64,
    pub nodes: BTreeMap<String, ComputeNodeUtilization>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReprogrammingBottleneckKind {
    Network,
    Link,
}

impl ReprogrammingBottleneckKind {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Network => "Network",
            Self::Link => "Link",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ReprogrammingNodeBudget {
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tester_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_id: Option<String>,
    pub image_mb: f64,
    pub max_time_min: f64,
    pub efficiency: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottleneck_kind: Option<ReprogrammingBottleneckKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottleneck_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottleneck_mbps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_time_min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin_min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utilization_pct: Option<f64>,
    pub status: CheckStatus,
}

impl ReprogrammingNodeBudget {
    pub fn unresolved(
        node_id: impl Into<String>,
        tester_id: Option<String>,
        route_id: Option<String>,
        image_mb: f64,
        max_time_min: f64,
        efficiency: f64,
        status: CheckStatus,
    ) -> Self {
        Self {
            node_id: node_id.into(),
            tester_id,
            route_id,
            image_mb,
            max_time_min,
            efficiency,
            bottleneck_kind: None,
            bottleneck_id: None,
            bottleneck_mbps: None,
            estimated_time_min: None,
            margin_min: None,
            utilization_pct: None,
            status,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ReprogrammingBudgetReport {
    pub efficiency: f64,
    pub warning_pct: f64,
    pub error_pct: f64,
    pub nodes: BTreeMap<String, ReprogrammingNodeBudget>,
}

impl Default for ReprogrammingBudgetReport {
    fn default() -> Self {
        Self {
            efficiency: crate::model::DEFAULT_REPROGRAMMING_EFFICIENCY,
            warning_pct: crate::model::DEFAULT_REPROGRAMMING_WARNING_PCT,
            error_pct: crate::model::DEFAULT_REPROGRAMMING_ERROR_PCT,
            nodes: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct BudgetReport {
    pub network: NetworkBudgetReport,
    pub power: PowerBudgetReport,
    pub compute: ComputeBudgetReport,
    #[serde(default)]
    pub reprogramming: ReprogrammingBudgetReport,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct UnpackedInterface {
    pub interface_id: String,
    pub name: String,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct CheckReport {
    pub schema_version: u32,
    pub project_root: String,
    pub status: CheckStatus,
    pub summary: CheckSummary,
    pub resolved_owners: BTreeMap<String, String>,
    pub budgets: BudgetReport,
    pub problems: Vec<Problem>,
}

pub(crate) fn sort_problems(problems: &mut [Problem]) {
    problems.sort_by(|a, b| {
        (
            a.severity,
            a.file.as_deref().unwrap_or(""),
            a.line.unwrap_or(0),
            a.code.as_str(),
            a.entity_id.as_deref().unwrap_or(""),
            a.message.as_str(),
        )
            .cmp(&(
                b.severity,
                b.file.as_deref().unwrap_or(""),
                b.line.unwrap_or(0),
                b.code.as_str(),
                b.entity_id.as_deref().unwrap_or(""),
                b.message.as_str(),
            ))
    });
}

pub(crate) fn status_from_problems(problems: &[Problem]) -> CheckStatus {
    if problems.iter().any(|d| d.severity == Severity::Error) {
        CheckStatus::Error
    } else if problems.iter().any(|d| d.severity == Severity::Warning) {
        CheckStatus::Warning
    } else {
        CheckStatus::Ok
    }
}

impl CheckReport {
    pub fn finalize(
        schema_version: u32,
        project_root: String,
        entities: EntityCounts,
        resolved_owners: BTreeMap<String, String>,
        budgets: BudgetReport,
        mut problems: Vec<Problem>,
    ) -> Self {
        sort_problems(&mut problems);

        let errors = problems
            .iter()
            .filter(|d| d.severity == Severity::Error)
            .count();
        let warnings = problems
            .iter()
            .filter(|d| d.severity == Severity::Warning)
            .count();

        let status = status_from_problems(&problems);

        Self {
            schema_version,
            project_root,
            status,
            summary: CheckSummary {
                errors,
                warnings,
                entities,
            },
            resolved_owners,
            budgets,
            problems,
        }
    }
}
