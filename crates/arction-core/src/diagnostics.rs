use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Diagnostic {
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
pub struct ResolvedInterfaceRoute {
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

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct BudgetReport {
    pub network: NetworkBudgetReport,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct CheckReport {
    pub schema_version: u32,
    pub project_root: String,
    pub status: CheckStatus,
    pub summary: CheckSummary,
    pub resolved_owners: BTreeMap<String, String>,
    pub budgets: BudgetReport,
    pub diagnostics: Vec<Diagnostic>,
}

impl CheckReport {
    pub fn finalize(
        schema_version: u32,
        project_root: String,
        entities: EntityCounts,
        resolved_owners: BTreeMap<String, String>,
        budgets: BudgetReport,
        mut diagnostics: Vec<Diagnostic>,
    ) -> Self {
        diagnostics.sort_by(|a, b| {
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

        let errors = diagnostics
            .iter()
            .filter(|d| d.severity == Severity::Error)
            .count();
        let warnings = diagnostics
            .iter()
            .filter(|d| d.severity == Severity::Warning)
            .count();

        let status = if errors > 0 {
            CheckStatus::Error
        } else if warnings > 0 {
            CheckStatus::Warning
        } else {
            CheckStatus::Ok
        };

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
            diagnostics,
        }
    }
}
