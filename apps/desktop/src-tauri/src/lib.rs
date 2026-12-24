mod git;
mod watcher;

use arction_core::{build_pages_bundle, BuildPagesError, Diagnostic, PagesModelBundle};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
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
    pub loaded_at_ms: u64,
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
        diagnostics: Vec<Diagnostic>,
        git_status: GitStatus,
        changed_paths: Vec<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopErrorCode {
    InvalidProjectPath,
    ProjectLoadFailed,
    LayoutError,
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
    pub diagnostics: Vec<Diagnostic>,
}

impl DesktopCommandError {
    pub fn new(code: DesktopErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            diagnostics: Vec::new(),
        }
    }

    pub fn with_diagnostics(
        code: DesktopErrorCode,
        message: impl Into<String>,
        diagnostics: Vec<Diagnostic>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            diagnostics,
        }
    }
}

struct ActiveProject {
    project_path: PathBuf,
    _watcher: ProjectWatcher,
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

    pub fn active_project_path(&self) -> Option<PathBuf> {
        self.inner
            .active
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|project| project.project_path.clone()))
    }

    pub fn require_active_project_path(&self) -> Result<PathBuf, DesktopCommandError> {
        self.active_project_path().ok_or_else(|| {
            DesktopCommandError::new(
                DesktopErrorCode::NoProjectOpen,
                "No Architecture Project is currently open",
            )
        })
    }

    fn replace_active(&self, next: ActiveProject) -> Result<(), DesktopCommandError> {
        let previous = {
            let mut guard = self.inner.active.lock().map_err(|_| {
                DesktopCommandError::new(
                    DesktopErrorCode::StateLockError,
                    "Desktop state lock poisoned",
                )
            })?;
            guard.replace(next)
        };
        // Drop the previous watcher outside the state lock so worker.join() never blocks lock holders.
        drop(previous);
        Ok(())
    }

    fn clear_active(&self) -> Result<(), DesktopCommandError> {
        let previous = {
            let mut guard = self.inner.active.lock().map_err(|_| {
                DesktopCommandError::new(
                    DesktopErrorCode::StateLockError,
                    "Desktop state lock poisoned",
                )
            })?;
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
        BuildPagesError::LoadFailed(diagnostics) => {
            let message = BuildPagesError::LoadFailed(diagnostics.clone()).to_string();
            DesktopCommandError::with_diagnostics(
                DesktopErrorCode::ProjectLoadFailed,
                message,
                diagnostics,
            )
        }
        BuildPagesError::LayoutError { file, message } => DesktopCommandError::new(
            DesktopErrorCode::LayoutError,
            format!("Invalid layout override '{file}': {message}"),
        ),
        other => DesktopCommandError::new(DesktopErrorCode::ProjectLoadFailed, other.to_string()),
    }
}

pub fn load_project_snapshot(
    project_dir: &Path,
) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
    let normalized = normalize_path(project_dir);
    let bundle = build_pages_bundle(&normalized).map_err(map_bundle_error)?;
    let git_status = git::read_git_status(&normalized);

    Ok(DesktopProjectSnapshot {
        project_path: normalized.to_string_lossy().into_owned(),
        bundle,
        git_status,
        loaded_at_ms: current_epoch_ms(),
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
            let snapshot = load_project_snapshot(&canonical)?;

            // Start the new watcher before swapping state so any failure keeps the previously
            // open Architecture Project active and consistent with the UI.
            let watcher = ProjectWatcher::start(canonical.clone(), state.debounce(), app)?;
            state.replace_active(ActiveProject {
                project_path: canonical,
                _watcher: watcher,
            })?;

            Ok(snapshot)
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
}

pub fn configure_builder<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    state: DesktopState,
) -> tauri::Builder<R> {
    builder.manage(state).invoke_handler(tauri::generate_handler![
        commands::get_initial_project_path,
        commands::open_project,
        commands::reload_project,
        commands::get_git_status,
        commands::close_project,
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
