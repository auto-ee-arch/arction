mod budget_common;
pub mod compute_budget;
pub mod diagnostics;
pub mod loader;
pub mod model;
pub mod network_budget;
pub mod power_budget;
pub mod validator;

pub use diagnostics::{
    BandwidthUtilization, BudgetReport, CheckReport, CheckStatus, CheckSummary,
    ComputeBudgetReport, ComputeDimensionUtilization, ComputeNodeUtilization,
    ComputePartitionUtilization, Diagnostic, EntityCounts, NetworkBudgetReport, PowerBudgetReport,
    PowerChannelUtilization, PowerModeThresholds, PowerModeUtilization, PowerRailUtilization,
    ResolvedInterfaceRoute, RouteKind, Severity,
};
pub use loader::check_project;
