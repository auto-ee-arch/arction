use crate::git::read_git_status;
use crate::{load_project_snapshot, DesktopCommandError, DesktopReloadEvent, PROJECT_RELOADED_EVENT};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime};

enum WatcherSignal {
    Changed(Vec<String>),
    Stop,
}

pub struct ProjectWatcher {
    watcher: Option<RecommendedWatcher>,
    signal_tx: mpsc::Sender<WatcherSignal>,
    worker: Option<JoinHandle<()>>,
}

impl ProjectWatcher {
    pub fn start<R: Runtime>(
        project_root: PathBuf,
        debounce: Duration,
        app_handle: AppHandle<R>,
    ) -> Result<Self, DesktopCommandError> {
        let (signal_tx, signal_rx) = mpsc::channel::<WatcherSignal>();
        let callback_tx = signal_tx.clone();
        let filter_root = project_root.clone();

        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };
            let relevant = extract_relevant_paths(&filter_root, &event);
            if !relevant.is_empty() {
                let _ = callback_tx.send(WatcherSignal::Changed(relevant));
            }
        })
        .map_err(|err| {
            DesktopCommandError::new(
                "watcher_init_failed",
                format!("Failed to initialize filesystem watcher: {err}"),
            )
        })?;

        watcher
            .watch(&project_root, RecursiveMode::Recursive)
            .map_err(|err| {
                DesktopCommandError::new(
                    "watcher_start_failed",
                    format!(
                        "Failed to watch Architecture Project '{}': {err}",
                        project_root.display()
                    ),
                )
            })?;

        let worker = thread::Builder::new()
            .name("arction-project-watcher".to_string())
            .spawn(move || {
                run_debounce_loop(project_root, debounce, signal_rx, app_handle);
            })
            .map_err(|err| {
                DesktopCommandError::new(
                    "watcher_thread_failed",
                    format!("Failed to spawn filesystem watcher thread: {err}"),
                )
            })?;

        Ok(Self {
            watcher: Some(watcher),
            signal_tx,
            worker: Some(worker),
        })
    }
}

impl Drop for ProjectWatcher {
    fn drop(&mut self) {
        self.watcher.take();
        let _ = self.signal_tx.send(WatcherSignal::Stop);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

fn run_debounce_loop<R: Runtime>(
    project_root: PathBuf,
    debounce: Duration,
    signal_rx: mpsc::Receiver<WatcherSignal>,
    app_handle: AppHandle<R>,
) {
    let mut pending_paths = BTreeSet::<String>::new();
    let mut deadline: Option<Instant> = None;

    loop {
        if let Some(target_deadline) = deadline {
            let now = Instant::now();
            if now >= target_deadline {
                emit_reload(&project_root, &mut pending_paths, &app_handle);
                deadline = None;
                continue;
            }

            match signal_rx.recv_timeout(target_deadline.saturating_duration_since(now)) {
                Ok(WatcherSignal::Changed(paths)) => {
                    pending_paths.extend(paths);
                    deadline = Some(Instant::now() + debounce);
                }
                Ok(WatcherSignal::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    emit_reload(&project_root, &mut pending_paths, &app_handle);
                    deadline = None;
                }
            }
        } else {
            match signal_rx.recv() {
                Ok(WatcherSignal::Changed(paths)) => {
                    pending_paths.extend(paths);
                    deadline = Some(Instant::now() + debounce);
                }
                Ok(WatcherSignal::Stop) | Err(mpsc::RecvError) => break,
            }
        }
    }
}

fn emit_reload<R: Runtime>(
    project_root: &Path,
    pending_paths: &mut BTreeSet<String>,
    app_handle: &AppHandle<R>,
) {
    if pending_paths.is_empty() {
        return;
    }
    let changed_paths: Vec<String> = std::mem::take(pending_paths).into_iter().collect();

    let payload = match load_project_snapshot(project_root) {
        Ok(snapshot) => DesktopReloadEvent::Reloaded {
            snapshot: Box::new(snapshot),
            changed_paths,
        },
        Err(err) => DesktopReloadEvent::ReloadError {
            project_path: project_root.to_string_lossy().into_owned(),
            message: err.message,
            diagnostics: err.diagnostics,
            git_status: read_git_status(project_root),
            changed_paths,
        },
    };

    let _ = app_handle.emit(PROJECT_RELOADED_EVENT, payload);
}

fn extract_relevant_paths(project_root: &Path, event: &Event) -> Vec<String> {
    if matches!(event.kind, EventKind::Access(_) | EventKind::Other) {
        return Vec::new();
    }

    let is_folder_create = matches!(
        event.kind,
        EventKind::Create(notify::event::CreateKind::Folder)
    );

    event
        .paths
        .iter()
        .filter_map(|path| classify_relevant_path(project_root, path, is_folder_create))
        .collect()
}

fn classify_relevant_path(
    project_root: &Path,
    path: &Path,
    is_folder_create: bool,
) -> Option<String> {
    let rel = path.strip_prefix(project_root).ok()?;
    let rel_str = rel
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(os) => Some(os.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");

    if rel_str.is_empty() {
        return None;
    }

    let lower = rel_str.to_ascii_lowercase();

    // Ignore build artifacts, dependency trees, temporary editor files, and noisy git internals
    if lower.starts_with("node_modules/")
        || lower == "node_modules"
        || lower.starts_with("target/")
        || lower == "target"
        || lower.ends_with(".lock")
        || lower.ends_with(".swp")
        || lower.ends_with(".swo")
        || lower.ends_with(".tmp")
        || lower.ends_with('~')
    {
        return None;
    }

    if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
        if file_name.starts_with(".#") {
            return None;
        }
    }

    if lower == ".git/head" || lower == ".git/index" || lower.starts_with(".git/refs/") {
        return Some(rel_str);
    }

    if lower == ".git" || lower.starts_with(".git/") {
        return None;
    }

    if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        return Some(rel_str);
    }

    // Creating a new project directory (e.g. `.arction/views`) can coincide with writing a layout file
    if is_folder_create && (lower == ".arction" || lower.starts_with(".arction/")) {
        return Some(rel_str);
    }

    None
}
