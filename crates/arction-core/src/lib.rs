pub mod addressing;
pub mod bandwidth;
mod budget_common;
pub mod codeowners;
pub mod compute_budget;
pub mod diagnostics;
pub mod problems;
pub mod diff;
pub mod diff_markdown;
mod git_snapshot;
pub mod impact;
pub mod layout;
pub mod loader;
pub mod matrix;
pub mod model;
pub mod mutation;
pub mod network_budget;
pub mod ownership;
pub mod pack;
pub mod pages_bundle;
pub mod pages_comparisons;
pub mod power_budget;
pub mod reprogramming_budget;
pub mod scaffold;
pub mod schema;
mod topology;
pub mod validator;
mod yaml_cst;
mod yaml_edit;

pub use codeowners::{
    generate_codeowners, generate_codeowners_for_project, sync_codeowners, CodeownersError,
    CodeownersOutput, CodeownersRule, SyncCodeownersOutcome, DEFAULT_CODEOWNERS_REL_PATH,
};
pub use diagnostics::{
    evaluate_diagnostics, DerivedDiagnosticCanRow, DiagnosticCanIdKind, DiagnosticRouteKind,
    DiagnosticsEvaluation, ResolvedDiagnosticRoute,
};
pub use problems::{
    BandwidthUtilization, BudgetReport, CheckReport, CheckStatus, CheckSummary,
    ComputeBudgetReport, ComputeDimensionUtilization, ComputeNodeUtilization,
    ComputePartitionUtilization, EntityCounts, NetworkBudgetReport, PowerBudgetReport,
    PowerChannelUtilization, PowerModeThresholds, PowerModeUtilization, PowerRailUtilization,
    Problem, ReprogrammingBottleneckKind, ReprogrammingBudgetReport, ReprogrammingNodeBudget,
    ResolvedInterfaceRoute, RouteKind, Severity, UnpackedInterface,
};
pub use diff::{
    compute_diff, diff_directories, diff_revisions, BudgetDeltas, BudgetStateChange, ChangeKind,
    ComputeBudgetDelta, ComputeResourceKind, DiffError, DiffReport, DiffSide, DiffSummary,
    EntityDiff, EntityKind, EntityLayer, FieldChange, NetworkBudgetDelta, NetworkResourceKind,
    PowerBudgetDelta, PowerResourceKind, ReprogrammingBudgetDelta,
};
pub use diff_markdown::render_diff_markdown;
pub use git_snapshot::GitCommandPolicy;
pub use impact::{
    DirectEntityChange, DirectOwnerChange, ImpactCategory, ImpactReason, ImpactedTeam, TeamRef,
};
pub use layout::{
    load_view_layout, load_view_layout_files, load_view_layouts, remove_view_node_layouts,
    reset_view_layout, resolve_view_layout_path, upsert_view_node_layouts, validate_view_name,
    write_view_layout, LayoutError, NodeLayout, ViewLayout, DEFAULT_VIEWS_LAYOUT_DIR,
};
pub use loader::{
    check_loaded_project, check_project, load_project, load_semantic_project, LoadResult,
};
pub use matrix::{
    derive_communication_matrix, derive_communication_matrix_from_bundle,
    export_communication_matrix, render_communication_matrix, write_matrix_export,
    CommunicationMatrix, MatrixExportError, MatrixExportFormat, MatrixExportOptions,
};
pub use model::{EntityLocation, SourceSpan};
pub use mutation::{
    atomic_write_file, create_entity, delete_entity, patch_entity,
    patch_manifest_reprogramming_budget, patch_manifest_reprogramming_budget_observed,
    update_entity, DeleteOutcome, EntityRecord, FieldPatch, MutationError, MutationOutcome,
    PatchOp,
};
pub use ownership::{OwnedEntity, OwnedEntityRef, OwnerResolutionIssue, OwnerResolver, UnresolvedOwner};
pub use pack::{
    apply_pack, apply_pack_observed, apply_pack_guarded, suggest_pack, PackApplyOutcome, PackError, PackFilePatch,
    PackOptions, PackPlan, PlannedPackEntity, SkippedPackInterface, DEFAULT_AUTOPACK_FILE,
};
pub use pages_bundle::{
    assemble_pages_site, assemble_pages_site_with_options, build_pages_bundle,
    resolve_model_json_path, write_pages_bundle, write_pages_bundle_with_options, BuildPagesError,
    BuildPagesOptions, BundleGovernanceEntity, BundleModel, BundleOwnedEntity, ComparisonManifest,
    ComparisonPairSummary, MatrixExportAssets, PagesModelBundle, TraceKind, TraceabilityEntry,
    COMPARISON_MANIFEST_VERSION, DEFAULT_COMPARISONS_DIR, DEFAULT_MATRIX_EXPORTS_DIR,
    PAGES_BUNDLE_VERSION,
};
pub use scaffold::{
    init_project, preview_init_project, CompanionFilesConfig, InitProjectError, InitProjectOutcome,
    InitProjectPreview, InitProjectRequest, InitTemplate, PathConflict,
    DEFAULT_WORKFLOW_RELEASE_TAG,
};
pub use schema::{
    check_schemas_in_dir, export_schemas_to_dir, generate_schemas, ExportedSchema,
    SchemaCheckOutcome, SchemaMismatch, JSON_SCHEMA_DRAFT_07,
};
