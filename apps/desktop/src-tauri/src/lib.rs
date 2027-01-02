mod authoring;
mod codeowners;
mod git;
mod watcher;

pub use authoring::{
    AutoPackApplyResponse, EntityDeleteResponse, EntityMutationResponse, IpcFieldPatch,
    IpcPatchOp, LayoutMutationResponse, LayoutResetResponse, ProjectFileContent,
    ProjectFileWriteResponse,
};

use arction_core::{
    build_pages_bundle, init_project as core_init_project, load_view_layout_files,
    preview_init_project as core_preview_init_project, BuildPagesError, Problem,
    InitProjectError, InitProjectOutcome, InitProjectPreview, InitProjectRequest, PagesModelBundle,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use watcher::ProjectWatcher;

pub const PROJECT_RELOADED_EVENT: &str = "arction://project-reloaded";
pub const DEFAULT_WATCH_DEBOUNCE: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitStatus {
    pub is_git_repo: bool,
    pub branch: Option<String>,
    pub modified_files: usize,
    pub repo_root: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopProjectSnapshot {
    pub project_path: String,
    pub bundle: PagesModelBundle,
    pub git_status: GitStatus,
    pub codeowners: codeowners::Status,
    pub loaded_at_ms: u64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub layout_files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DesktopReloadEvent {
    Reloaded {
        snapshot: Box<DesktopProjectSnapshot>,
        changed_paths: Vec<String>,
    },
    ReloadError {
        project_path: String,
        message: String,
        problems: Vec<Problem>,
        git_status: GitStatus,
        changed_paths: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InitProjectResponse {
    pub outcome: InitProjectOutcome,
    pub snapshot: DesktopProjectSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatrixExportResponse {
    pub output_path: String,
    pub format: arction_core::MatrixExportFormat,
    pub bytes_written: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopErrorCode {
    InvalidProjectPath,
    ProjectLoadFailed,
    InitProjectFailed,
    ImpactPreviewFailed,
    MatrixExportFailed,
    LayoutError,
    MutationError,
    FileError,
    FileConflict,
    StateLockError,
    NoProjectOpen,
    WatcherInitFailed,
    WatcherStartFailed,
    WatcherThreadFailed,
    TaskJoinError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopCommandError {
    pub code: DesktopErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<Problem>,
}

impl DesktopCommandError {
    pub fn new(code: DesktopErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            problems: Vec::new(),
        }
    }

    pub fn with_problems(
        code: DesktopErrorCode,
        message: impl Into<String>,
        problems: Vec<Problem>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            problems,
        }
    }
}

struct ActiveProject {
    project_path: PathBuf,
    watcher: ProjectWatcher,
}

struct DesktopStateInner {
    initial_project_path: Option<String>,
    debounce: Duration,
    active: Mutex<Option<ActiveProject>>,
}

#[derive(Clone)]
pub struct DesktopState {
    inner: Arc<DesktopStateInner>,
}

impl DesktopState {
    pub fn new(initial_project_path: Option<String>, debounce: Duration) -> Self {
        Self {
            inner: Arc::new(DesktopStateInner {
                initial_project_path,
                debounce,
                active: Mutex::new(None),
            }),
        }
    }

    pub fn debounce(&self) -> Duration {
        self.inner.debounce
    }

    pub fn initial_project_path(&self) -> Option<String> {
        self.inner.initial_project_path.clone()
    }

    fn lock_active(&self) -> Result<MutexGuard<'_, Option<ActiveProject>>, DesktopCommandError> {
        self.inner.active.lock().map_err(|_| {
            DesktopCommandError::new(
                DesktopErrorCode::StateLockError,
                "Desktop state lock poisoned",
            )
        })
    }

    pub fn active_project_path(&self) -> Result<Option<PathBuf>, DesktopCommandError> {
        Ok(self
            .lock_active()?
            .as_ref()
            .map(|project| project.project_path.clone()))
    }

    pub fn require_active_project_path(&self) -> Result<PathBuf, DesktopCommandError> {
        self.active_project_path()?.ok_or_else(|| {
            DesktopCommandError::new(
                DesktopErrorCode::NoProjectOpen,
                "No Architecture Project is currently open",
            )
        })
    }

    pub fn require_active_project_context(
        &self,
    ) -> Result<(PathBuf, watcher::SelfWriteTracker), DesktopCommandError> {
        let guard = self.lock_active()?;
        guard
            .as_ref()
            .map(|p| (p.project_path.clone(), p.watcher.self_write_tracker()))
            .ok_or_else(|| {
                DesktopCommandError::new(
                    DesktopErrorCode::NoProjectOpen,
                    "No Architecture Project is currently open",
                )
            })
    }

    fn replace_active(&self, next: ActiveProject) -> Result<(), DesktopCommandError> {
        let previous = {
            let mut guard = self.lock_active()?;
            guard.replace(next)
        };
        // Drop the previous watcher outside the state lock so worker.join() never blocks lock holders.
        drop(previous);
        Ok(())
    }

    fn clear_active(&self) -> Result<(), DesktopCommandError> {
        let previous = {
            let mut guard = self.lock_active()?;
            guard.take()
        };
        drop(previous);
        Ok(())
    }
}

/// Strips Windows extended-length verbatim path prefixes (`\\?\` / `\\?\UNC\`)
/// returned by `Path::canonicalize()`, which break `glob::Pattern::escape`,
/// `git -C`, `notify` path prefix matching, and status-bar display.
pub fn normalize_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(local) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(local);
    }
    path.to_path_buf()
}

pub fn parse_initial_project_arg<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    let _exe = iter.next();

    while let Some(arg) = iter.next() {
        let value = arg.as_ref();
        if let Some(path) = value.strip_prefix("--project=") {
            let trimmed = path.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
            continue;
        }
        if value == "--project" || value == "-p" {
            if let Some(next) = iter.next() {
                let trimmed = next.as_ref().trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
            continue;
        }
        if value.starts_with('-') {
            continue;
        }
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }

    None
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn canonicalize_project_dir(raw_path: &str) -> Result<PathBuf, DesktopCommandError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::InvalidProjectPath,
            "Architecture Project path must not be empty",
        ));
    }

    let path = Path::new(trimmed);
    if !path.exists() {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::InvalidProjectPath,
            format!("Architecture Project directory '{}' does not exist", trimmed),
        ));
    }
    if !path.is_dir() {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::InvalidProjectPath,
            format!("'{}' is not a directory", trimmed),
        ));
    }

    path.canonicalize()
        .map(|resolved| normalize_path(&resolved))
        .map_err(|err| {
            DesktopCommandError::new(
                DesktopErrorCode::InvalidProjectPath,
                format!("Failed to resolve directory '{}': {err}", trimmed),
            )
        })
}

fn map_bundle_error(err: BuildPagesError) -> DesktopCommandError {
    match err {
        BuildPagesError::LoadFailed(problems) => {
            let message = BuildPagesError::LoadFailed(problems.clone()).to_string();
            DesktopCommandError::with_problems(
                DesktopErrorCode::ProjectLoadFailed,
                message,
                problems,
            )
        }
        BuildPagesError::LayoutError { file, message } => DesktopCommandError::new(
            DesktopErrorCode::LayoutError,
            format!("Invalid layout override '{file}': {message}"),
        ),
        other => DesktopCommandError::new(DesktopErrorCode::ProjectLoadFailed, other.to_string()),
    }
}

fn map_init_project_error(err: InitProjectError) -> DesktopCommandError {
    let message = err.to_string().trim().to_string();
    match err {
        InitProjectError::InvalidTargetDir { .. } => {
            DesktopCommandError::new(DesktopErrorCode::InvalidProjectPath, message)
        }
        InitProjectError::ValidationFailed(problems) => DesktopCommandError::with_problems(
            DesktopErrorCode::InitProjectFailed,
            message,
            problems,
        ),
        InitProjectError::PathConflicts(_) | InitProjectError::Io { .. } => {
            DesktopCommandError::new(DesktopErrorCode::InitProjectFailed, message)
        }
    }
}

fn open_canonical_project<R: tauri::Runtime>(
    canonical: PathBuf,
    app: tauri::AppHandle<R>,
    state: &DesktopState,
) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
    let snapshot = load_project_snapshot(&canonical)?;

    // Start the new watcher before swapping state so any failure keeps the previously
    // open Architecture Project active and consistent with the UI.
    let watcher = ProjectWatcher::start(canonical.clone(), state.debounce(), app)?;
    state.replace_active(ActiveProject {
        project_path: canonical,
        watcher,
    })?;

    Ok(snapshot)
}

pub fn load_project_snapshot(
    project_dir: &Path,
) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
    let normalized = normalize_path(project_dir);
    let bundle = build_pages_bundle(&normalized).map_err(map_bundle_error)?;
    let layout_files = load_view_layout_files(&normalized).unwrap_or_default();
    let git_status = git::read_git_status(&normalized);

    Ok(DesktopProjectSnapshot {
        project_path: normalized.to_string_lossy().into_owned(),
        bundle,
        git_status,
        codeowners: codeowners::status(&normalized),
        loaded_at_ms: current_epoch_ms(),
        layout_files,
    })
}

async fn run_blocking<T, F>(work: F) -> Result<T, DesktopCommandError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, DesktopCommandError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| {
            DesktopCommandError::new(
                DesktopErrorCode::TaskJoinError,
                format!("Background desktop task failed: {err}"),
            )
        })?
}

async fn run_project_write<T, F>(
    state: tauri::State<'_, DesktopState>,
    write: F,
) -> Result<T, DesktopCommandError>
where
    T: Send + 'static,
    F: FnOnce(&Path, &dyn arction_core::mutation::WriteObserver) -> Result<T, DesktopCommandError>
        + Send
        + 'static,
{
    let state = state.inner().clone();
    run_blocking(move || {
        let (root, tracker) = state.require_active_project_context()?;
        tracker.track(|observer| write(&root, observer))
    })
    .await
}

mod commands {
    use super::*;

    #[tauri::command]
    pub fn get_initial_project_path(state: tauri::State<'_, DesktopState>) -> Option<String> {
        state.initial_project_path()
    }

    #[tauri::command]
    pub async fn open_project<R: tauri::Runtime>(
        path: String,
        app: tauri::AppHandle<R>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
        let state = state.inner().clone();
        run_blocking(move || {
            let canonical = canonicalize_project_dir(&path)?;
            open_canonical_project(canonical, app, &state)
        })
        .await
    }

    #[tauri::command]
    pub async fn preview_init_project(
        request: InitProjectRequest,
    ) -> Result<InitProjectPreview, DesktopCommandError> {
        run_blocking(move || {
            core_preview_init_project(&request).map_err(map_init_project_error)
        })
        .await
    }

    #[tauri::command]
    pub async fn init_project<R: tauri::Runtime>(
        request: InitProjectRequest,
        app: tauri::AppHandle<R>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<InitProjectResponse, DesktopCommandError> {
        let state = state.inner().clone();
        run_blocking(move || {
            let outcome = core_init_project(&request).map_err(map_init_project_error)?;
            let canonical = canonicalize_project_dir(&outcome.target_dir.to_string_lossy())?;
            let snapshot = open_canonical_project(canonical, app, &state)?;
            Ok(InitProjectResponse { outcome, snapshot })
        })
        .await
    }

    #[tauri::command]
    pub async fn reload_project(
        state: tauri::State<'_, DesktopState>,
    ) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
        let state = state.inner().clone();
        run_blocking(move || {
            let project_path = state.require_active_project_path()?;
            load_project_snapshot(&project_path)
        })
        .await
    }

    #[tauri::command]
    pub async fn sync_codeowners(
        state: tauri::State<'_, DesktopState>,
    ) -> Result<codeowners::SyncResponse, DesktopCommandError> {
        run_project_write(state, codeowners::sync).await
    }

    #[derive(Serialize)]
    pub struct ImpactPreview {
        #[serde(flatten)]
        report: arction_core::DiffReport,
        #[serde(skip_serializing_if = "Option::is_none")]
        full_ref: Option<String>,
    }

    #[tauri::command]
    pub async fn preview_impact(
        base: Option<String>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<ImpactPreview, DesktopCommandError> {
        let project = state.require_active_project_path()?;
        run_blocking(move || {
            let base = base.as_deref().unwrap_or("HEAD").trim();
            let report = arction_core::diff::diff_working_tree(&project, base).map_err(|err| {
                DesktopCommandError::new(DesktopErrorCode::ImpactPreviewFailed, err.to_string())
            })?;
            let full_ref = git::full_ref(&project, base);
            Ok(ImpactPreview { report, full_ref })
        })
        .await
    }

    #[tauri::command]
    pub async fn list_git_refs(
        state: tauri::State<'_, DesktopState>,
    ) -> Result<Vec<String>, DesktopCommandError> {
        let project = state.require_active_project_path()?;
        run_blocking(move || Ok(git::list_refs(&project))).await
    }

    #[tauri::command]
    pub async fn get_git_status(
        path: Option<String>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<GitStatus, DesktopCommandError> {
        let state = state.inner().clone();
        run_blocking(move || {
            let target_dir = match path {
                Some(p) => canonicalize_project_dir(&p)?,
                None => state.require_active_project_path()?,
            };
            Ok(git::read_git_status(&target_dir))
        })
        .await
    }

    #[tauri::command]
    pub async fn close_project(
        state: tauri::State<'_, DesktopState>,
    ) -> Result<(), DesktopCommandError> {
        let state = state.inner().clone();
        run_blocking(move || state.clear_active()).await
    }

    #[tauri::command]
    pub async fn preview_auto_pack(
        options: Option<arction_core::PackOptions>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<arction_core::PackPlan, DesktopCommandError> {
        let root = state.require_active_project_path()?;
        let opts = options.unwrap_or_default();
        run_blocking(move || authoring::preview_project_auto_pack(&root, &opts)).await
    }

    #[tauri::command]
    pub async fn apply_auto_pack(
        expected_revision: String,
        options: Option<arction_core::PackOptions>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<AutoPackApplyResponse, DesktopCommandError> {
        let opts = options.unwrap_or_default();
        run_project_write(state, move |project_path, tracker| {
            authoring::apply_project_auto_pack(project_path, &opts, &expected_revision, Some(tracker))
        })
        .await
    }

    #[tauri::command]
    pub async fn preview_pdu_layout(
        entity_id: String,
        mappings: Vec<arction_core::model::SignalMapping>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<Vec<Problem>, DesktopCommandError> {
        let root = state.require_active_project_path()?;
        run_blocking(move || authoring::preview_pdu_layout(&root, &entity_id, mappings)).await
    }

    #[tauri::command]
    pub async fn patch_entity_fields(
        entity_id: String,
        patches: Vec<IpcFieldPatch>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<EntityMutationResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::apply_entity_field_patches(
                project_path,
                &entity_id,
                &patches,
                Some(tracker),
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn update_compute_partition(
        node_id: String,
        partition: arction_core::model::ComputePartition,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<EntityMutationResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::update_node_compute_partition(
                project_path,
                &node_id,
                partition,
                Some(tracker),
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn set_node_compute_partitions(
        node_id: String,
        partitions: Vec<arction_core::model::ComputePartition>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<EntityMutationResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::set_node_compute_partitions(
                project_path,
                &node_id,
                partitions,
                Some(tracker),
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn create_entity(
        kind: arction_core::EntityKind,
        target_file: Option<String>,
        data: serde_json::Value,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<EntityMutationResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::create_project_entity(
                project_path,
                kind,
                target_file.as_deref(),
                data,
                Some(tracker),
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn delete_entity(
        entity_id: String,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<EntityDeleteResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::delete_project_entity(project_path, &entity_id, Some(tracker))
        })
        .await
    }

    #[tauri::command]
    pub async fn upsert_view_layout(
        view: String,
        nodes: std::collections::BTreeMap<String, arction_core::NodeLayout>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<LayoutMutationResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::save_view_node_layouts(project_path, &view, nodes, Some(tracker))
        })
        .await
    }

    #[tauri::command]
    pub async fn reset_view_layout(
        view: String,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<LayoutResetResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::clear_view_layout(project_path, &view, Some(tracker))
        })
        .await
    }

    #[tauri::command]
    pub async fn read_project_file(
        rel_path: String,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<ProjectFileContent, DesktopCommandError> {
        let state = state.inner().clone();
        run_blocking(move || {
            let project_path = state.require_active_project_path()?;
            authoring::read_project_yaml_file(&project_path, &rel_path)
        })
        .await
    }

    #[tauri::command]
    pub async fn update_reprogramming_budget_config(
        config: arction_core::model::ReprogrammingBudgetConfig,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::update_reprogramming_budget_config(project_path, &config, Some(tracker))
        })
        .await
    }

    #[tauri::command]
    pub async fn write_project_file(
        rel_path: String,
        content: String,
        expected_content: String,
        overwrite: Option<bool>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<ProjectFileWriteResponse, DesktopCommandError> {
        run_project_write(state, move |project_path, tracker| {
            authoring::write_project_yaml_file(
                project_path, &rel_path, &content,
                (!overwrite.unwrap_or(false)).then_some(expected_content.as_str()), Some(tracker),
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn export_matrix(
        format: arction_core::MatrixExportFormat,
        output_path: String,
        network: Option<String>,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<MatrixExportResponse, DesktopCommandError> {
        let project_path = state.require_active_project_path()?;
        run_blocking(move || {
            let trimmed = output_path.trim();
            if trimmed.is_empty() {
                return Err(DesktopCommandError::new(
                    DesktopErrorCode::MatrixExportFailed,
                    "Export output path must not be empty",
                ));
            }
            let options = arction_core::MatrixExportOptions { network };
            let (written_path, bytes_written) = arction_core::write_matrix_export(
                &project_path,
                format,
                Path::new(trimmed),
                &options,
            )
            .map_err(|err| match err {
                arction_core::MatrixExportError::LoadFailed(problems) => {
                    let message =
                        arction_core::MatrixExportError::LoadFailed(problems.clone()).to_string();
                    DesktopCommandError::with_problems(
                        DesktopErrorCode::MatrixExportFailed,
                        message,
                        problems,
                    )
                }
                other => DesktopCommandError::new(
                    DesktopErrorCode::MatrixExportFailed,
                    other.to_string(),
                ),
            })?;
            Ok(MatrixExportResponse {
                output_path: written_path.to_string_lossy().into_owned(),
                format,
                bytes_written,
            })
        })
        .await
    }
}

pub fn configure_builder<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    state: DesktopState,
) -> tauri::Builder<R> {
    builder.manage(state).invoke_handler(tauri::generate_handler![
        commands::get_initial_project_path,
        commands::open_project,
        commands::preview_init_project,
        commands::init_project,
        commands::reload_project,
        commands::sync_codeowners,
        commands::get_git_status,
        commands::list_git_refs,
        commands::preview_impact,
        commands::close_project,
        commands::preview_auto_pack,
        commands::apply_auto_pack,
        commands::preview_pdu_layout,
        commands::patch_entity_fields,
        commands::update_compute_partition,
        commands::set_node_compute_partitions,
        commands::create_entity,
        commands::delete_entity,
        commands::upsert_view_layout,
        commands::reset_view_layout,
        commands::read_project_file,
        commands::write_project_file,
        commands::update_reprogramming_budget_config,
        commands::export_matrix,
    ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_path = parse_initial_project_arg(std::env::args()).or_else(|| {
        std::env::var("ARCTION_PROJECT_PATH")
            .ok()
            .filter(|v| !v.trim().is_empty())
    });
    let state = DesktopState::new(initial_path, DEFAULT_WATCH_DEBOUNCE);
    configure_builder(
        tauri::Builder::default().plugin(tauri_plugin_dialog::init()),
        state,
    )
    .run(tauri::generate_context!())
    .expect("error while running Arction Desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poisoned_active_lock_surfaces_state_lock_error_instead_of_no_project_open() {
        let state = DesktopState::new(None, DEFAULT_WATCH_DEBOUNCE);
        let poisoned = state.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoned.inner.active.lock().unwrap();
            panic!("intentional poison for test");
        })
        .join();

        let err = state
            .require_active_project_path()
            .expect_err("poisoned lock must return StateLockError");
        assert_eq!(err.code, DesktopErrorCode::StateLockError);

        let ctx_err = state
            .require_active_project_context()
            .expect_err("poisoned lock must return StateLockError");
        assert_eq!(ctx_err.code, DesktopErrorCode::StateLockError);
    }
}
