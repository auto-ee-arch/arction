pub mod diagnostics;
pub mod loader;
pub mod model;
pub mod network_budget;
pub mod power_budget;
pub mod validator;

pub use diagnostics::{
    BandwidthUtilization, BudgetReport, CheckReport, CheckStatus, CheckSummary, Diagnostic,
    EntityCounts, NetworkBudgetReport, PowerBudgetReport, PowerChannelUtilization,
    PowerModeThresholds, PowerModeUtilization, PowerRailUtilization, ResolvedInterfaceRoute,
    RouteKind, Severity,
};
pub use loader::check_project;
