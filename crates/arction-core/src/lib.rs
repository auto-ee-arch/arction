mod budget_common;
pub mod codeowners;
pub mod compute_budget;
pub mod diagnostics;
pub mod loader;
pub mod model;
pub mod network_budget;
pub mod ownership;
pub mod power_budget;
pub mod schema;
pub mod validator;

pub use codeowners::{
    generate_codeowners, generate_codeowners_for_project, sync_codeowners, CodeownersError,
    CodeownersOutput, CodeownersRule, SyncCodeownersOutcome, DEFAULT_CODEOWNERS_REL_PATH,
};
pub use diagnostics::{
    BandwidthUtilization, BudgetReport, CheckReport, CheckStatus, CheckSummary,
    ComputeBudgetReport, ComputeDimensionUtilization, ComputeNodeUtilization,
    ComputePartitionUtilization, Diagnostic, EntityCounts, NetworkBudgetReport, PowerBudgetReport,
    PowerChannelUtilization, PowerModeThresholds, PowerModeUtilization, PowerRailUtilization,
    ResolvedInterfaceRoute, RouteKind, Severity,
};
pub use loader::{check_project, load_project, LoadResult};
pub use ownership::{OwnedEntity, OwnedEntityRef, OwnerResolutionIssue, OwnerResolver, UnresolvedOwner};
pub use schema::{
    check_schemas_in_dir, export_schemas_to_dir, generate_schemas, ExportedSchema,
    SchemaCheckOutcome, SchemaMismatch, JSON_SCHEMA_DRAFT_07,
};
