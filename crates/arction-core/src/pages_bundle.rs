use crate::diagnostics::{DerivedDiagnosticCanRow, ResolvedDiagnosticRoute};
use crate::diff::{compute_diff, DiffReport, DiffSide, DiffSummary};
use crate::git_snapshot::{materialize_git_ref, resolve_commit_oid, GitCommandPolicy};
use crate::problems::{BudgetReport, CheckStatus, CheckSummary, Problem, Severity, UnpackedInterface};
use crate::layout::LayoutError;
pub use crate::layout::{NodeLayout, ViewLayout, DEFAULT_VIEWS_LAYOUT_DIR};
use crate::loader::{
    check_loaded_project, check_loaded_project_with_unpacked, load_project_with_layout_error,
    load_semantic_project,
};
use crate::model::{
    DiagnosticRoute, Domain, EntityKind, EntityLayer, FrameFields, FunctionAllocation, Interface,
    InterfaceRoute, Link, LoadedProject, LogicalFunction, Network, Node, PowerChannel, PowerRail,
    ProjectMetadata, SourceSpan, Sourced, Team,
};
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use tar::{Archive, EntryType};

pub const PAGES_BUNDLE_VERSION: u32 = 1;
pub const DEFAULT_MATRIX_EXPORTS_DIR: &str = "exports";
pub const DEFAULT_COMPARISONS_DIR: &str = "comparisons";
pub const COMPARISON_MANIFEST_VERSION: u32 = 1;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BuildPagesOptions {
    pub compare_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ComparisonPairSummary {
    pub id: String,
    pub base_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    pub head_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    pub label: String,
    pub diff_path: String,
    pub base_schema_version: u32,
    pub head_schema_version: u32,
    pub base_status: CheckStatus,
    pub head_status: CheckStatus,
    pub summary: DiffSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ComparisonManifest {
    pub manifest_version: u32,
    pub index_path: String,
    pub pairs: Vec<ComparisonPairSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct MatrixExportAssets {
    pub csv: String,
    pub xlsx: String,
    pub html: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub buses: Vec<String>,
}

impl MatrixExportAssets {
    pub fn default_paths() -> Self {
        Self {
            buses: Vec::new(),
            csv: format!(
                "{DEFAULT_MATRIX_EXPORTS_DIR}/{}",
                crate::matrix::MatrixExportFormat::Csv.default_filename()
            ),
            xlsx: format!(
                "{DEFAULT_MATRIX_EXPORTS_DIR}/{}",
                crate::matrix::MatrixExportFormat::Xlsx.default_filename()
            ),
            html: format!(
                "{DEFAULT_MATRIX_EXPORTS_DIR}/{}",
                crate::matrix::MatrixExportFormat::Html.default_filename()
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildPagesError {
    LoadFailed(Vec<Problem>),
    LayoutError { file: String, message: String },
    UiBundleError(String),
    CompareError(String),
    IoError(String),
    SerializeError(String),
}

impl fmt::Display for BuildPagesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LoadFailed(problems) => {
                if problems.is_empty() {
                    write!(f, "failed to load Architecture Project")
                } else {
                    let messages: Vec<String> = problems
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
            Self::UiBundleError(msg) => write!(f, "invalid UI bundle: {msg}"),
            Self::CompareError(msg) => write!(f, "comparison failed: {msg}"),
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_span: Option<SourceSpan>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BundleOwnedEntity<T> {
    #[serde(flatten)]
    pub item: T,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_owner: Option<String>,
    pub source_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_span: Option<SourceSpan>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BundleModel {
    pub teams: Vec<BundleGovernanceEntity<Team>>,
    pub domains: Vec<BundleGovernanceEntity<Domain>>,
    pub functions: Vec<BundleOwnedEntity<LogicalFunction>>,
    pub interfaces: Vec<BundleOwnedEntity<Interface>>,
    #[serde(default)]
    pub pdus: Vec<BundleOwnedEntity<crate::model::Pdu>>,
    #[serde(default)]
    pub frames: Vec<BundleOwnedEntity<crate::model::Frame>>,
    #[serde(default)]
    pub schedule_tables: Vec<BundleOwnedEntity<crate::model::ScheduleTable>>,
    #[serde(default)]
    pub socket_connections: Vec<BundleOwnedEntity<crate::model::SocketConnection>>,
    #[serde(default)]
    pub service_bindings: Vec<BundleOwnedEntity<crate::model::ServiceBinding>>,
    pub nodes: Vec<BundleOwnedEntity<Node>>,
    pub networks: Vec<BundleOwnedEntity<Network>>,
    pub links: Vec<BundleOwnedEntity<Link>>,
    pub power_rails: Vec<BundleOwnedEntity<PowerRail>>,
    pub power_channels: Vec<BundleOwnedEntity<PowerChannel>>,
    pub function_allocations: Vec<BundleOwnedEntity<FunctionAllocation>>,
    pub interface_routes: Vec<BundleOwnedEntity<InterfaceRoute>>,
    #[serde(default)]
    pub diagnostic_routes: Vec<BundleOwnedEntity<DiagnosticRoute>>,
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
    pub problems: Vec<Problem>,
    pub traceability: BTreeMap<String, TraceabilityEntry>,
    pub layouts: BTreeMap<String, ViewLayout>,
    /// Links whose effective Network comes from a port, not a YAML field.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inherited_link_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub data_element_spans: BTreeMap<String, SourceSpan>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub partition_spans: BTreeMap<String, SourceSpan>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub source_files: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unpacked_interfaces: Option<Vec<UnpackedInterface>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolved_diagnostic_routes: Vec<ResolvedDiagnosticRoute>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub derived_diagnostic_can_rows: Vec<DerivedDiagnosticCanRow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matrix_exports: Option<MatrixExportAssets>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comparisons: Option<ComparisonManifest>,
}

pub fn build_pages_bundle(project_root: &Path) -> Result<PagesModelBundle, BuildPagesError> {
    let (loaded, layout_error) = load_project_with_layout_error(project_root);
    let Some(project) = loaded.project else {
        return Err(BuildPagesError::LoadFailed(loaded.problems));
    };
    if let Some(err) = layout_error {
        return Err(map_layout_error(err));
    }
    Ok(build_bundle_from_loaded(
        project_root,
        project,
        loaded.schema_version,
        loaded.problems,
        true,
    ))
}

pub(crate) fn build_semantic_pages_bundle(
    project_root: &Path,
) -> Result<PagesModelBundle, BuildPagesError> {
    let loaded = crate::loader::load_semantic_project(project_root);
    let Some(project) = loaded.project else {
        return Err(BuildPagesError::LoadFailed(loaded.problems));
    };
    Ok(build_bundle_from_loaded(
        project_root,
        project,
        loaded.schema_version,
        loaded.problems,
        false,
    ))
}

fn build_bundle_from_loaded(
    project_root: &Path,
    project: LoadedProject,
    schema_version: u32,
    load_problems: Vec<Problem>,
    include_source_files: bool,
) -> PagesModelBundle {
    let layouts = project.layouts.clone();
    let (report, unpacked_interfaces, diagnostics_eval) = check_loaded_project_with_unpacked(
        &project,
        schema_version,
        String::new(),
        load_problems,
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

    let mut model = build_bundle_model(&project, &report.resolved_owners);
    let networks_by_port = project.port_networks();
    let mut inherited_link_ids = Vec::new();
    for link in &mut model.links {
        if link.item.network.is_none() {
            if let Ok(Some(network)) = networks_by_port.inherited(&link.item) {
                link.item.network = Some(network.to_owned());
                inherited_link_ids.push(link.item.id.clone());
            }
        }
    }
    let traceability = build_traceability_index(&project, &model.links, &report.budgets);

    let mut data_element_spans = BTreeMap::new();
    for element in project
        .interfaces
        .iter()
        .flat_map(|s| &s.item.data_elements)
    {
        if let Some(span) = element.source_span {
            data_element_spans.entry(element.id.clone()).or_insert(span);
        }
    }

    let mut source_files = BTreeMap::new();
    if include_source_files {
        for loc in project.entity_locations().values() {
            if !loc.file.is_empty() && !source_files.contains_key(&loc.file) {
                if let Ok(content) = fs::read_to_string(project_root.join(&loc.file)) {
                    source_files.insert(loc.file.clone(), content);
                }
            }
        }
    }

    PagesModelBundle {
        bundle_version: PAGES_BUNDLE_VERSION,
        schema_version: report.schema_version,
        project: project_meta,
        status: report.status,
        summary: report.summary,
        power_modes: report.budgets.power.power_modes.clone(),
        resolved_owners: report.resolved_owners,
        model,
        budgets: report.budgets,
        problems: report.problems,
        traceability,
        inherited_link_ids,
        partition_spans: project.partition_spans,
        data_element_spans,
        source_files,
        unpacked_interfaces,
        resolved_diagnostic_routes: diagnostics_eval.routes,
        derived_diagnostic_can_rows: diagnostics_eval.derived_can_rows,
        matrix_exports: None,
        comparisons: None,
        layouts,
    }
}

fn has_json_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
}

fn serialize_pages_bundle(bundle: &PagesModelBundle) -> Result<String, BuildPagesError> {
    let mut json = serde_json::to_string_pretty(bundle)
        .map_err(|err| BuildPagesError::SerializeError(err.to_string()))?;
    json.push('\n');
    Ok(json)
}

pub fn resolve_model_json_path(out: &Path) -> PathBuf {
    let is_json_file = !out.is_dir() && has_json_extension(out);
    if is_json_file {
        out.to_path_buf()
    } else {
        out.join("model.json")
    }
}

fn write_bundled_matrix_exports(
    bundle: &PagesModelBundle,
    assets: &mut MatrixExportAssets,
    root_dir: &Path,
) -> Result<(), BuildPagesError> {
    let matrix = crate::matrix::derive_communication_matrix_from_bundle(
        bundle,
        &crate::matrix::MatrixExportOptions::default(),
    )
    .map_err(|err| BuildPagesError::IoError(err.to_string()))?;
    let targets = [
        (crate::matrix::MatrixExportFormat::Csv, assets.csv.as_str()),
        (
            crate::matrix::MatrixExportFormat::Xlsx,
            assets.xlsx.as_str(),
        ),
        (
            crate::matrix::MatrixExportFormat::Html,
            assets.html.as_str(),
        ),
    ];
    for (format, rel) in targets {
        let dest = root_dir.join(rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to create matrix export directory '{}': {err}",
                    parent.display()
                ))
            })?;
        }
        let bytes = crate::matrix::render_communication_matrix(&matrix, format)
            .map_err(|err| BuildPagesError::IoError(err.to_string()))?;
        crate::mutation::atomic_write_file(&dest, &bytes).map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to write bundled matrix export '{}': {err}",
                dest.display()
            ))
        })?;
    }
    for format in [
        crate::matrix::MatrixExportFormat::Dbc,
        crate::matrix::MatrixExportFormat::Ldf,
    ] {
        for file in crate::matrix::bus_files(&matrix, format) {
            let (filename, bytes) = match file {
                Ok(file) => file,
                Err(err) => {
                    eprintln!("Skipping unsupported {} export: {err}", format.as_str());
                    continue;
                }
            };
            let path = format!("{DEFAULT_MATRIX_EXPORTS_DIR}/{filename}");
            crate::matrix::write_export_bytes(&root_dir.join(&path), &bytes)
                .map_err(|err| BuildPagesError::IoError(err.to_string()))?;
            assets.buses.push(path);
        }
    }
    Ok(())
}

struct PrecomputedComparisons {
    manifest: ComparisonManifest,
    diffs: Vec<(String, DiffReport)>,
}

fn fnv1a_64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn sanitize_ref_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    let collapsed = out.replace("..", "-");
    let trimmed = collapsed.trim_matches(|c| c == '-' || c == '.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "ref".to_string()
    } else {
        trimmed.to_string()
    }
}

fn allocate_comparison_ids(refs: &[String]) -> Vec<String> {
    let sanitized: Vec<String> = refs.iter().map(|r| sanitize_ref_slug(r)).collect();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for slug in &sanitized {
        *counts.entry(slug.to_ascii_lowercase()).or_insert(0) += 1;
    }
    refs.iter()
        .zip(sanitized)
        .map(|(raw, slug)| {
            let needs_hash =
                slug == "ref" || counts.get(&slug.to_ascii_lowercase()).copied().unwrap_or(0) > 1;
            if needs_hash {
                let hash = fnv1a_64_hex(raw);
                format!("{slug}-{}", &hash[..8])
            } else {
                slug
            }
        })
        .collect()
}

fn dedupe_compare_refs(compare_refs: &[String]) -> Result<Vec<String>, BuildPagesError> {
    let mut seen = BTreeSet::new();
    let mut deduped = Vec::new();
    for raw in compare_refs {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(BuildPagesError::CompareError(
                "comparison Git ref must not be empty".to_string(),
            ));
        }
        if seen.insert(trimmed.to_string()) {
            deduped.push(trimmed.to_string());
        }
    }
    Ok(deduped)
}

fn load_semantic_checked(
    side: DiffSide,
    label: &str,
    dir: &Path,
) -> Result<(LoadedProject, crate::problems::CheckReport), BuildPagesError> {
    let loaded = load_semantic_project(dir);
    let load_errors: Vec<Problem> = loaded
        .problems
        .iter()
        .filter(|p| p.severity == Severity::Error)
        .cloned()
        .collect();
    if !load_errors.is_empty() {
        let msgs: Vec<String> = load_errors
            .iter()
            .map(|p| format!("[{}] {}", p.code, p.message))
            .collect();
        return Err(BuildPagesError::CompareError(format!(
            "failed to load {side} Architecture Project '{label}': {}",
            msgs.join("; ")
        )));
    }
    let Some(project) = loaded.project else {
        return Err(BuildPagesError::CompareError(format!(
            "failed to load {side} Architecture Project '{label}'"
        )));
    };
    let check = check_loaded_project(
        &project,
        loaded.schema_version,
        label.to_string(),
        loaded.problems,
    );
    Ok((project, check))
}

fn precompute_comparisons(
    project_root: &Path,
    compare_refs: &[String],
) -> Result<Option<PrecomputedComparisons>, BuildPagesError> {
    let refs = dedupe_compare_refs(compare_refs)?;
    if refs.is_empty() {
        return Ok(None);
    }

    let policy = GitCommandPolicy {
        offline: true,
        read_only: true,
        suppress_window: false,
    };

    let (head_project, head_check) = load_semantic_checked(DiffSide::Head, "current", project_root)?;
    let head_commit = resolve_commit_oid("HEAD", project_root, policy);
    let ids = allocate_comparison_ids(&refs);

    let mut pairs = Vec::with_capacity(refs.len());
    let mut diffs = Vec::with_capacity(refs.len());

    for (base_ref, id) in refs.into_iter().zip(ids) {
        let snapshot = materialize_git_ref(DiffSide::Base, &base_ref, project_root, policy)
            .map_err(|err| BuildPagesError::CompareError(err.to_string()))?;
        let base_commit = resolve_commit_oid(&base_ref, project_root, policy);
        let (base_project, base_check) =
            load_semantic_checked(DiffSide::Base, &base_ref, snapshot.path())?;

        let report = compute_diff(
            base_ref.clone(),
            &base_project,
            &base_check,
            "current".to_string(),
            &head_project,
            &head_check,
        );

        let diff_path = format!("{DEFAULT_COMPARISONS_DIR}/{id}/diff.json");
        let pair = ComparisonPairSummary {
            id,
            label: format!("{base_ref} → current"),
            base_ref,
            base_commit,
            head_ref: "current".to_string(),
            head_commit: head_commit.clone(),
            diff_path: diff_path.clone(),
            base_schema_version: base_check.schema_version,
            head_schema_version: head_check.schema_version,
            base_status: report.base_status,
            head_status: report.head_status,
            summary: report.summary.clone(),
        };
        pairs.push(pair);
        diffs.push((diff_path, report));
    }

    let manifest = ComparisonManifest {
        manifest_version: COMPARISON_MANIFEST_VERSION,
        index_path: format!("{DEFAULT_COMPARISONS_DIR}/index.json"),
        pairs,
    };

    Ok(Some(PrecomputedComparisons { manifest, diffs }))
}

fn write_precomputed_comparisons(
    precomputed: &PrecomputedComparisons,
    root_dir: &Path,
) -> Result<(), BuildPagesError> {
    for (rel_path, report) in &precomputed.diffs {
        let dest = root_dir.join(rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to create comparison directory '{}': {err}",
                    parent.display()
                ))
            })?;
        }
        let mut json = serde_json::to_string_pretty(report)
            .map_err(|err| BuildPagesError::SerializeError(err.to_string()))?;
        json.push('\n');
        crate::mutation::atomic_write_file(&dest, json.as_bytes()).map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to write comparison diff '{}': {err}",
                dest.display()
            ))
        })?;
    }

    let index_dest = root_dir.join(&precomputed.manifest.index_path);
    if let Some(parent) = index_dest.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to create comparison directory '{}': {err}",
                parent.display()
            ))
        })?;
    }
    let mut index_json = serde_json::to_string_pretty(&precomputed.manifest)
        .map_err(|err| BuildPagesError::SerializeError(err.to_string()))?;
    index_json.push('\n');
    crate::mutation::atomic_write_file(&index_dest, index_json.as_bytes()).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to write comparison manifest '{}': {err}",
            index_dest.display()
        ))
    })?;
    Ok(())
}

pub fn write_pages_bundle(project_root: &Path, out: &Path) -> Result<PathBuf, BuildPagesError> {
    write_pages_bundle_with_options(project_root, out, &BuildPagesOptions::default())
}

pub fn write_pages_bundle_with_options(
    project_root: &Path,
    out: &Path,
    options: &BuildPagesOptions,
) -> Result<PathBuf, BuildPagesError> {
    let mut bundle = build_pages_bundle(project_root)?;
    let precomputed = precompute_comparisons(project_root, &options.compare_refs)?;

    let target_file = resolve_model_json_path(out);
    let base_dir = target_file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(base_dir).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to create output directory '{}': {err}",
            base_dir.display()
        ))
    })?;

    let mut export_assets = MatrixExportAssets::default_paths();
    write_bundled_matrix_exports(&bundle, &mut export_assets, base_dir)?;
    bundle.matrix_exports = Some(export_assets);

    if let Some(comp) = &precomputed {
        write_precomputed_comparisons(comp, base_dir)?;
        bundle.comparisons = Some(comp.manifest.clone());
    }

    let json = serialize_pages_bundle(&bundle)?;

    fs::write(&target_file, json).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to write '{}': {err}",
            target_file.display()
        ))
    })?;

    Ok(target_file)
}

pub fn assemble_pages_site(
    project_root: &Path,
    ui_bundle: &Path,
    out_dir: &Path,
) -> Result<PathBuf, BuildPagesError> {
    assemble_pages_site_with_options(
        project_root,
        ui_bundle,
        out_dir,
        &BuildPagesOptions::default(),
    )
}

pub fn assemble_pages_site_with_options(
    project_root: &Path,
    ui_bundle: &Path,
    out_dir: &Path,
    options: &BuildPagesOptions,
) -> Result<PathBuf, BuildPagesError> {
    if !ui_bundle.exists() {
        return Err(BuildPagesError::UiBundleError(format!(
            "UI bundle path '{}' does not exist",
            ui_bundle.display()
        )));
    }
    if out_dir.is_file() || has_json_extension(out_dir) {
        return Err(BuildPagesError::UiBundleError(format!(
            "output path '{}' must be a directory when --ui-bundle is specified",
            out_dir.display()
        )));
    }

    let bundle_is_dir = ui_bundle.is_dir();
    if !bundle_is_dir && !is_tar_gz_path(ui_bundle) {
        return Err(BuildPagesError::UiBundleError(format!(
            "unsupported UI bundle '{}' (expected a directory or .tar.gz archive)",
            ui_bundle.display()
        )));
    }

    let abs_out = normalize_path_for_overlap(out_dir)?;
    if abs_out.parent().is_none() {
        return Err(BuildPagesError::UiBundleError(format!(
            "output directory '{}' cannot be a filesystem root",
            out_dir.display()
        )));
    }

    if bundle_is_dir {
        let abs_src = normalize_path_for_overlap(ui_bundle)?;
        if abs_out == abs_src || abs_out.starts_with(&abs_src) || abs_src.starts_with(&abs_out) {
            return Err(BuildPagesError::UiBundleError(format!(
                "UI bundle directory '{}' and output directory '{}' must not overlap",
                ui_bundle.display(),
                out_dir.display()
            )));
        }
    }

    let mut bundle = build_pages_bundle(project_root)?;
    let precomputed = precompute_comparisons(project_root, &options.compare_refs)?;
    let mut export_assets = MatrixExportAssets::default_paths();

    let staging = create_staging_dir(&abs_out)?;
    if bundle_is_dir {
        copy_dir_recursive(ui_bundle, staging.path())?;
    } else {
        extract_tar_gz_bundle(ui_bundle, staging.path())?;
    }

    if !staging.path().join("index.html").is_file() {
        return Err(BuildPagesError::UiBundleError(format!(
            "UI bundle '{}' did not contain a root 'index.html'",
            ui_bundle.display()
        )));
    }

    write_bundled_matrix_exports(&bundle, &mut export_assets, staging.path())?;
    bundle.matrix_exports = Some(export_assets);

    if let Some(comp) = &precomputed {
        write_precomputed_comparisons(comp, staging.path())?;
        bundle.comparisons = Some(comp.manifest.clone());
    }

    let json = serialize_pages_bundle(&bundle)?;
    let model_path = staging.path().join("model.json");
    fs::write(&model_path, json).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to write '{}': {err}",
            model_path.display()
        ))
    })?;

    let nojekyll_path = staging.path().join(".nojekyll");
    fs::write(&nojekyll_path, "").map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to write '{}': {err}",
            nojekyll_path.display()
        ))
    })?;

    commit_staging_dir(staging, out_dir)?;
    Ok(out_dir.to_path_buf())
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn normalize_path_for_overlap(path: &Path) -> Result<PathBuf, BuildPagesError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|err| {
                BuildPagesError::IoError(format!("failed to resolve current directory: {err}"))
            })?
            .join(path)
    };
    let lexical = normalize_lexical_path(&abs);

    let mut existing = lexical.as_path();
    let mut trailing = Vec::new();
    while !existing.exists() {
        if let Some(name) = existing.file_name() {
            trailing.push(name.to_os_string());
        }
        match existing.parent() {
            Some(parent) => existing = parent,
            None => break,
        }
    }

    let mut resolved = if existing.exists() {
        fs::canonicalize(existing).unwrap_or_else(|_| existing.to_path_buf())
    } else {
        existing.to_path_buf()
    };
    for part in trailing.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

fn create_staging_dir(abs_out: &Path) -> Result<tempfile::TempDir, BuildPagesError> {
    if let Some(parent) = abs_out.parent() {
        if parent.is_dir() {
            if let Ok(dir) = tempfile::Builder::new()
                .prefix(".arction-pages-staging-")
                .tempdir_in(parent)
            {
                return Ok(dir);
            }
        }
    }
    tempfile::Builder::new()
        .prefix("arction-pages-staging-")
        .tempdir()
        .map_err(|err| {
            BuildPagesError::IoError(format!("failed to create temporary staging directory: {err}"))
        })
}

fn clear_dir_contents(dir: &Path) -> Result<(), BuildPagesError> {
    let entries = fs::read_dir(dir).map_err(|err| {
        BuildPagesError::IoError(format!("failed to read directory '{}': {err}", dir.display()))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to iterate directory '{}': {err}",
                dir.display()
            ))
        })?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|err| {
            BuildPagesError::IoError(format!("failed to inspect '{}': {err}", path.display()))
        })?;
        if file_type.is_dir() {
            fs::remove_dir_all(&path).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to remove stale directory '{}': {err}",
                    path.display()
                ))
            })?;
        } else {
            fs::remove_file(&path).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to remove stale file '{}': {err}",
                    path.display()
                ))
            })?;
        }
    }
    Ok(())
}

fn move_dir_contents(src: &Path, dst: &Path) -> Result<(), BuildPagesError> {
    let entries = fs::read_dir(src).map_err(|err| {
        BuildPagesError::IoError(format!("failed to read directory '{}': {err}", src.display()))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to iterate directory '{}': {err}",
                src.display()
            ))
        })?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if fs::rename(&from, &to).is_ok() {
            continue;
        }
        let file_type = entry.file_type().map_err(|err| {
            BuildPagesError::IoError(format!("failed to inspect '{}': {err}", from.display()))
        })?;
        if file_type.is_dir() {
            fs::create_dir_all(&to).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to create directory '{}': {err}",
                    to.display()
                ))
            })?;
            copy_dir_recursive(&from, &to)?;
        } else if file_type.is_file() {
            fs::copy(&from, &to).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to copy '{}' to '{}': {err}",
                    from.display(),
                    to.display()
                ))
            })?;
        }
    }
    Ok(())
}

fn commit_staging_dir(staging: tempfile::TempDir, out_dir: &Path) -> Result<(), BuildPagesError> {
    if out_dir.exists() {
        clear_dir_contents(out_dir)?;
        move_dir_contents(staging.path(), out_dir)?;
        return Ok(());
    }

    if let Some(parent) = out_dir.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to create output directory '{}': {err}",
                    parent.display()
                ))
            })?;
        }
    }

    if fs::rename(staging.path(), out_dir).is_ok() {
        let _ = staging.keep();
        return Ok(());
    }

    fs::create_dir_all(out_dir).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to create output directory '{}': {err}",
            out_dir.display()
        ))
    })?;
    copy_dir_recursive(staging.path(), out_dir)?;
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), BuildPagesError> {
    let entries = fs::read_dir(src).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to read directory '{}': {err}",
            src.display()
        ))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to iterate directory '{}': {err}",
                src.display()
            ))
        })?;
        let file_type = entry.file_type().map_err(|err| {
            BuildPagesError::IoError(format!(
                "failed to inspect '{}': {err}",
                entry.path().display()
            ))
        })?;
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            fs::create_dir_all(&target).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to create directory '{}': {err}",
                    target.display()
                ))
            })?;
            copy_dir_recursive(&entry.path(), &target)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), &target).map_err(|err| {
                BuildPagesError::IoError(format!(
                    "failed to copy '{}' to '{}': {err}",
                    entry.path().display(),
                    target.display()
                ))
            })?;
        } else {
            return Err(BuildPagesError::UiBundleError(format!(
                "unsupported file type in UI bundle directory at '{}' (symlinks and special files are not allowed)",
                entry.path().display()
            )));
        }
    }
    Ok(())
}

fn is_tar_gz_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".tar.gz") || lower.ends_with(".tgz")
}

fn sanitize_archive_rel_path(raw_path: &Path) -> Result<Option<PathBuf>, BuildPagesError> {
    let mut clean = PathBuf::new();
    for component in raw_path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => clean.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(BuildPagesError::UiBundleError(format!(
                    "unsafe archive entry path '{}'",
                    raw_path.display()
                )));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        Ok(None)
    } else {
        Ok(Some(clean))
    }
}

fn extract_tar_gz_bundle(archive_path: &Path, out_dir: &Path) -> Result<(), BuildPagesError> {
    let file = fs::File::open(archive_path).map_err(|err| {
        BuildPagesError::IoError(format!(
            "failed to open UI bundle '{}': {err}",
            archive_path.display()
        ))
    })?;
    let decoder = GzDecoder::new(file);
    let mut archive = Archive::new(decoder);

    let entries = archive.entries().map_err(|err| {
        BuildPagesError::UiBundleError(format!(
            "failed to read tar.gz entries from '{}': {err}",
            archive_path.display()
        ))
    })?;

    for entry in entries {
        let mut entry = entry.map_err(|err| {
            BuildPagesError::UiBundleError(format!(
                "corrupt entry in UI bundle '{}': {err}",
                archive_path.display()
            ))
        })?;
        let raw_path = entry
            .path()
            .map_err(|err| {
                BuildPagesError::UiBundleError(format!(
                    "invalid path in UI bundle '{}': {err}",
                    archive_path.display()
                ))
            })?
            .into_owned();

        let Some(rel_path) = sanitize_archive_rel_path(&raw_path)? else {
            continue;
        };

        let entry_type = entry.header().entry_type();
        let target = out_dir.join(&rel_path);
        match entry_type {
            EntryType::Directory => {
                fs::create_dir_all(&target).map_err(|err| {
                    BuildPagesError::IoError(format!(
                        "failed to create directory '{}': {err}",
                        target.display()
                    ))
                })?;
            }
            EntryType::Regular | EntryType::Continuous => {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|err| {
                        BuildPagesError::IoError(format!(
                            "failed to create directory '{}': {err}",
                            parent.display()
                        ))
                    })?;
                }
                let mut out_file = fs::File::create(&target).map_err(|err| {
                    BuildPagesError::IoError(format!(
                        "failed to create '{}': {err}",
                        target.display()
                    ))
                })?;
                io::copy(&mut entry, &mut out_file).map_err(|err| {
                    BuildPagesError::IoError(format!(
                        "failed to extract '{}' to '{}': {err}",
                        raw_path.display(),
                        target.display()
                    ))
                })?;
            }
            other => {
                return Err(BuildPagesError::UiBundleError(format!(
                    "unsupported tar entry type '{other:?}' for '{}' in UI bundle '{}'",
                    raw_path.display(),
                    archive_path.display()
                )));
            }
        }
    }

    Ok(())
}

fn map_layout_error(err: LayoutError) -> BuildPagesError {
    match err {
        LayoutError::InvalidViewName { view, message } => BuildPagesError::LayoutError {
            file: format!("{DEFAULT_VIEWS_LAYOUT_DIR}/{view}.layout.yaml"),
            message,
        },
        LayoutError::InvalidCoordinates { file, message }
        | LayoutError::ParseError { file, message } => BuildPagesError::LayoutError { file, message },
        LayoutError::DuplicateView { file, view } => BuildPagesError::LayoutError {
            file,
            message: format!("duplicate layout override for view '{view}'"),
        },
        LayoutError::IoError(msg) => BuildPagesError::IoError(msg),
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
            source_span: s.span,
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
                source_span: s.span,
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
    let mut networks = build_owned_list(&project.networks, resolved_owners, |n| &n.id);
    for net in &mut networks {
        if net.item.topology.is_none() {
            net.item.topology = Some(net.item.resolved_topology());
        }
    }
    let signals = project.signal_index();
    let mut pdus = build_owned_list(&project.pdus, resolved_owners, |p| &p.id);
    for pdu in &mut pdus {
        pdu.item.domain = signals.pdu_domain(&pdu.item).map(str::to_owned);
    }
    BundleModel {
        teams: build_governance_list(&project.teams, |t| &t.id),
        domains: build_governance_list(&project.domains, |d| &d.id),
        functions: build_owned_list(&project.functions, resolved_owners, |f| &f.id),
        interfaces: build_owned_list(&project.interfaces, resolved_owners, |i| &i.id),
        pdus,
        frames: build_owned_list(&project.frames, resolved_owners, |f| &f.id),
        schedule_tables: build_owned_list(&project.schedule_tables, resolved_owners, |t| &t.id),
        socket_connections: build_owned_list(
            &project.socket_connections,
            resolved_owners,
            |s| &s.id,
        ),
        service_bindings: build_owned_list(
            &project.service_bindings,
            resolved_owners,
            |s| &s.id,
        ),
        nodes: build_owned_list(&project.nodes, resolved_owners, |n| &n.id),
        networks,
        links: build_owned_list(&project.links, resolved_owners, |l| &l.id),
        power_rails: build_owned_list(&project.power_rails, resolved_owners, |r| &r.id),
        power_channels: build_owned_list(&project.power_channels, resolved_owners, |c| &c.id),
        function_allocations: build_owned_list(
            &project.function_allocations,
            resolved_owners,
            |a| &a.id,
        ),
        interface_routes: build_owned_list(&project.interface_routes, resolved_owners, |r| &r.id),
        diagnostic_routes: build_owned_list(
            &project.diagnostic_routes,
            resolved_owners,
            |r| &r.id,
        ),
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

    fn register(&mut self, id: &str, kind: EntityKind) {
        self.kinds
            .entry(id.to_string())
            .or_insert((kind, kind.layer()));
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
    links: &[BundleOwnedEntity<Link>],
    budgets: &BudgetReport,
) -> BTreeMap<String, TraceabilityEntry> {
    let mut tb = TraceBuilder::new();

    for s in &project.functions {
        tb.register(&s.item.id, EntityKind::LogicalFunction);
    }
    for s in &project.interfaces {
        tb.register(&s.item.id, EntityKind::Interface);
    }
    for s in &project.nodes {
        tb.register(&s.item.id, EntityKind::Node);
    }
    for s in &project.networks {
        tb.register(&s.item.id, EntityKind::Network);
    }
    for s in &project.links {
        tb.register(&s.item.id, EntityKind::Link);
    }
    for s in &project.power_rails {
        tb.register(&s.item.id, EntityKind::PowerRail);
    }
    for s in &project.power_channels {
        tb.register(&s.item.id, EntityKind::PowerChannel);
    }
    for s in &project.function_allocations {
        tb.register(&s.item.id, EntityKind::FunctionAllocation);
    }
    for s in &project.interface_routes {
        tb.register(&s.item.id, EntityKind::InterfaceRoute);
    }
    for s in &project.diagnostic_routes {
        tb.register(&s.item.id, EntityKind::DiagnosticRoute);
    }

    // Bottom-up communication carrier dependencies (ADR 0016):
    // Network -> ScheduleTable -> Frame / SocketConnection -> PDU -> Interface
    let signals = project.signal_index();
    for pdu in &project.pdus {
        tb.register(&pdu.item.id, EntityKind::Pdu);
        for mapping in &pdu.item.mappings {
            if let Some(target) = signals.resolve(mapping) {
                tb.add_directed(&pdu.item.id, &target.signal.id);
            }
        }
    }
    for f in &project.frames {
        tb.register(&f.item.id, EntityKind::Frame);
        tb.add_directed(&f.item.network, &f.item.id);
        tb.add_directed(&f.item.id, &f.item.pdu);
        let sender = match &f.item.fields {
            FrameFields::Can { transmitter, .. } => transmitter.as_str(),
            FrameFields::Lin { publisher, .. } => publisher.as_str(),
        };
        tb.add_related(&f.item.id, sender);
    }
    for t in &project.schedule_tables {
        tb.register(&t.item.id, EntityKind::ScheduleTable);
        tb.add_directed(&t.item.network, &t.item.id);
        for slot in &t.item.slots {
            tb.add_directed(&t.item.id, &slot.frame);
        }
    }
    let eth_nets: BTreeSet<&str> = project
        .networks
        .iter()
        .filter(|n| n.item.is_ethernet())
        .map(|n| n.item.id.as_str())
        .collect();
    let pdu_by_id: BTreeMap<&str, &crate::model::Pdu> = project
        .pdus
        .iter()
        .map(|p| (p.item.id.as_str(), &p.item))
        .collect();
    let resolve_ethernet_carriers =
        |explicit_net: Option<&str>, iface_ids: &[&str], effective_vlan: Option<u16>| -> Vec<String> {
            if let Some(net_id) = explicit_net {
                return vec![net_id.to_string()];
            }
            let mut carrier_nets = BTreeSet::new();
            for &iface_id in iface_ids {
                if let Some(route) = budgets.network.routes.get(iface_id) {
                    for net_id in &route.traversed_networks {
                        if eth_nets.contains(net_id.as_str()) {
                            carrier_nets.insert(net_id.as_str());
                        }
                    }
                }
            }
            if carrier_nets.is_empty() {
                if let Some(vid) = effective_vlan {
                    let matches: Vec<&str> = project
                        .networks
                        .iter()
                        .filter(|n| {
                            n.item.is_ethernet()
                                && n.item
                                    .ethernet
                                    .as_ref()
                                    .is_some_and(|eth| eth.vlans.iter().any(|v| v.id == vid))
                        })
                        .map(|n| n.item.id.as_str())
                        .collect();
                    if matches.len() == 1 {
                        carrier_nets.insert(matches[0]);
                    }
                }
            }
            carrier_nets.into_iter().map(str::to_string).collect()
        };

    for sc in &project.socket_connections {
        tb.register(&sc.item.id, EntityKind::SocketConnection);
        let mut iface_ids = Vec::new();
        let mut iface_vlans = BTreeSet::new();
        for pdu_id in &sc.item.pdus {
            if let Some(pdu) = pdu_by_id.get(pdu_id.as_str()) {
                for signal in signals.pdu_interfaces(pdu) {
                    iface_ids.push(signal.id.as_str());
                    if let Some(vid) = signal.vlan_id {
                        iface_vlans.insert(vid);
                    }
                }
            }
        }
        let effective_vlan = sc.item.vlan_id.or_else(|| {
            if iface_vlans.len() == 1 {
                iface_vlans.iter().next().copied()
            } else {
                None
            }
        });
        for net_id in resolve_ethernet_carriers(sc.item.network.as_deref(), &iface_ids, effective_vlan) {
            tb.add_directed(&net_id, &sc.item.id);
        }
        for pdu_id in &sc.item.pdus {
            tb.add_directed(&sc.item.id, pdu_id);
        }
        tb.add_related(&sc.item.id, &sc.item.provider.node);
        for consumer in &sc.item.consumers {
            tb.add_related(&sc.item.id, &consumer.node);
        }
    }
    let iface_by_id: BTreeMap<&str, &crate::model::Interface> = project
        .interfaces
        .iter()
        .map(|i| (i.item.id.as_str(), &i.item))
        .collect();
    for sb in &project.service_bindings {
        tb.register(&sb.item.id, EntityKind::ServiceBinding);
        let effective_vlan = sb
            .item
            .vlan_id
            .or_else(|| iface_by_id.get(sb.item.interface.as_str()).and_then(|i| i.vlan_id));
        for net_id in resolve_ethernet_carriers(
            sb.item.network.as_deref(),
            &[sb.item.interface.as_str()],
            effective_vlan,
        ) {
            tb.add_directed(&net_id, &sb.item.id);
        }
        tb.add_directed(&sb.item.id, &sb.item.interface);
        tb.add_related(&sb.item.id, &sb.item.provider.node);
        for consumer in &sb.item.consumers {
            tb.add_related(&sb.item.id, &consumer.node);
        }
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

    // Integrated hardware hosting: host Node <-> integrated switch Node
    for s in &project.nodes {
        if let Some(parent_id) = s.item.parent_node.as_deref() {
            tb.add_related(parent_id, &s.item.id);
        }
    }

    // Physical communication connectivity: Nodes <-> Links <-> Networks
    for s in links {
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

    // Explicit DiagnosticRoute relations (undirected so ADR 0016 remains acyclic)
    for s in &project.diagnostic_routes {
        let route = &s.item;
        tb.add_related(&route.id, &route.tester);
        tb.add_related(&route.id, &route.target);
        for hop in &route.path {
            tb.add_related(&route.id, hop);
        }
    }

    tb.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn build_semantic_pages_bundle_does_not_load_visual_layouts_or_ingest_layout_errors() {
        let dir = TempDir::new().expect("tempdir");
        fs::write(
            dir.path().join("arction.yaml"),
            "schema_version: 2\nproject:\n  id: sem-test\n  name: Semantic Test\n",
        )
        .unwrap();
        fs::create_dir_all(dir.path().join(".arction/views")).unwrap();
        fs::write(
            dir.path().join(".arction/views/communication.layout.yaml"),
            "not: [valid: yaml: {{{",
        )
        .unwrap();

        let bundle = build_semantic_pages_bundle(dir.path()).expect("semantic bundle");
        assert!(
            bundle.layouts.is_empty(),
            "semantic bundle must not load visual layouts"
        );
        assert!(
            !bundle
                .problems
                .iter()
                .any(|p| p.code == "invalid_layout_file"),
            "semantic bundle must not ingest invalid_layout_file problems: {:?}",
            bundle.problems
        );
    }
}
