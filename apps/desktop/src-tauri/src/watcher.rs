use crate::git::{read_git_status, resolve_external_git_dirs};
use crate::{
    load_project_snapshot, normalize_path, DesktopCommandError, DesktopErrorCode,
    DesktopReloadEvent, PROJECT_RELOADED_EVENT,
};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime};

const SELF_WRITE_TTL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
enum SuppressedExpectation {
    Bytes(Vec<u8>),
    Removed,
    Directory,
}

#[derive(Debug, Clone)]
struct SuppressedEntry {
    expectation: SuppressedExpectation,
    expires_at: Instant,
}

#[derive(Debug, Default, Clone)]
pub struct SelfWriteTracker {
    entries: Arc<Mutex<HashMap<String, SuppressedEntry>>>,
}

#[derive(Default)]
struct PendingWrites(RefCell<HashMap<String, SuppressedExpectation>>);

impl arction_core::mutation::WriteObserver for PendingWrites {
    fn before_write(&self, rel_path: &str, bytes: &[u8]) {
        let path = rel_path.replace('\\', "/");
        let mut pending = self.0.borrow_mut();
        if path.starts_with(".arction/") {
            pending.insert(".arction".into(), SuppressedExpectation::Directory);
            pending.insert(".arction/views".into(), SuppressedExpectation::Directory);
        }
        pending.insert(path, SuppressedExpectation::Bytes(bytes.to_vec()));
    }

    fn before_remove(&self, rel_path: &str) {
        self.0
            .borrow_mut()
            .insert(rel_path.replace('\\', "/"), SuppressedExpectation::Removed);
    }
}

impl SelfWriteTracker {
    /// Keep the watcher from comparing an earlier event against a truncated file
    /// or a subsequent write that has been announced but hasn't reached disk yet.
    pub fn track<T>(
        &self,
        write: impl FnOnce(&dyn arction_core::mutation::WriteObserver) -> T,
    ) -> T {
        let mut entries = self.entries.lock().unwrap_or_else(|err| err.into_inner());
        let pending = PendingWrites::default();
        let result = write(&pending);
        // Include rollback writes and start the suppression window after I/O finishes.
        let expires_at = Instant::now() + SELF_WRITE_TTL;
        for (path, expectation) in pending.0.into_inner() {
            entries.insert(
                path,
                SuppressedEntry {
                    expectation,
                    expires_at,
                },
            );
        }
        result
    }

    fn filter_external_paths(&self, project_root: &Path, paths: Vec<String>) -> Vec<String> {
        let mut guard = self.entries.lock().unwrap_or_else(|err| err.into_inner());
        let now = Instant::now();
        guard.retain(|_, entry| entry.expires_at > now);
        if guard.is_empty() {
            return paths;
        }

        let mut external = Vec::with_capacity(paths.len());
        for rel in paths {
            let normalized = rel.replace('\\', "/");
            if let Some(entry) = guard.get(&normalized) {
                let abs = project_root.join(&normalized);
                let matches_self_write = match &entry.expectation {
                    SuppressedExpectation::Bytes(expected) => {
                        fs::read(&abs).ok().as_deref() == Some(expected.as_slice())
                    }
                    SuppressedExpectation::Removed => !abs.exists(),
                    SuppressedExpectation::Directory => abs.is_dir(),
                };
                if matches_self_write {
                    continue;
                }
                // Content diverged from our self-write: treat as an external edit and drop stale entry
                guard.remove(&normalized);
            }
            external.push(rel);
        }
        external
    }
}

enum WatcherSignal {
    Changed(Vec<String>),
    Stop,
}

pub struct ProjectWatcher {
    watcher: Option<RecommendedWatcher>,
    stopped: Arc<AtomicBool>,
    signal_tx: mpsc::Sender<WatcherSignal>,
    worker: Option<JoinHandle<()>>,
    self_writes: SelfWriteTracker,
}

impl ProjectWatcher {
    pub fn start<R: Runtime>(
        project_root: PathBuf,
        debounce: Duration,
        app_handle: AppHandle<R>,
    ) -> Result<Self, DesktopCommandError> {
        let project_root = normalize_path(&project_root);
        let external_git_dirs = resolve_external_git_dirs(&project_root);
        let stopped = Arc::new(AtomicBool::new(false));
        let (signal_tx, signal_rx) = mpsc::channel::<WatcherSignal>();
        let callback_tx = signal_tx.clone();
        let callback_stopped = Arc::clone(&stopped);
        let filter_root = project_root.clone();
        let filter_git_dirs = external_git_dirs.clone();

        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if callback_stopped.load(Ordering::SeqCst) {
                return;
            }
            let Ok(event) = res else {
                return;
            };
            let relevant = extract_relevant_paths(&filter_root, &filter_git_dirs, &event);
            if !relevant.is_empty() {
                let _ = callback_tx.send(WatcherSignal::Changed(relevant));
            }
        })
        .map_err(|err| {
            DesktopCommandError::new(
                DesktopErrorCode::WatcherInitFailed,
                format!("Failed to initialize filesystem watcher: {err}"),
            )
        })?;

        watcher
            .watch(&project_root, RecursiveMode::Recursive)
            .map_err(|err| {
                DesktopCommandError::new(
                    DesktopErrorCode::WatcherStartFailed,
                    format!(
                        "Failed to watch Architecture Project '{}': {err}",
                        project_root.display()
                    ),
                )
            })?;

        // Best-effort watch on parent/worktree Git metadata dirs so branch switches
        // and commits live-reload Git status even when `.git` lives outside `project_root`.
        for git_dir in &external_git_dirs {
            let _ = watcher.watch(git_dir, RecursiveMode::Recursive);
        }

        let self_writes = SelfWriteTracker::default();
        let worker_self_writes = self_writes.clone();
        let worker_stopped = Arc::clone(&stopped);
        let worker = thread::Builder::new()
            .name("arction-project-watcher".to_string())
            .spawn(move || {
                run_debounce_loop(
                    project_root,
                    debounce,
                    signal_rx,
                    worker_stopped,
                    worker_self_writes,
                    app_handle,
                );
            })
            .map_err(|err| {
                DesktopCommandError::new(
                    DesktopErrorCode::WatcherThreadFailed,
                    format!("Failed to spawn filesystem watcher thread: {err}"),
                )
            })?;

        Ok(Self {
            watcher: Some(watcher),
            stopped,
            signal_tx,
            worker: Some(worker),
            self_writes,
        })
    }

    pub fn self_write_tracker(&self) -> SelfWriteTracker {
        self.self_writes.clone()
    }
}

impl Drop for ProjectWatcher {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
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
    stopped: Arc<AtomicBool>,
    self_writes: SelfWriteTracker,
    app_handle: AppHandle<R>,
) {
    let mut pending_paths = BTreeSet::<String>::new();
    let mut deadline: Option<Instant> = None;

    loop {
        if stopped.load(Ordering::SeqCst) {
            break;
        }

        if let Some(target_deadline) = deadline {
            let now = Instant::now();
            if now >= target_deadline {
                emit_reload(
                    &project_root,
                    &mut pending_paths,
                    &stopped,
                    &self_writes,
                    &app_handle,
                );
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
                    emit_reload(
                        &project_root,
                        &mut pending_paths,
                        &stopped,
                        &self_writes,
                        &app_handle,
                    );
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
    stopped: &AtomicBool,
    self_writes: &SelfWriteTracker,
    app_handle: &AppHandle<R>,
) {
    if pending_paths.is_empty() || stopped.load(Ordering::SeqCst) {
        return;
    }
    let raw_changed_paths: Vec<String> = std::mem::take(pending_paths).into_iter().collect();
    let changed_paths = self_writes.filter_external_paths(project_root, raw_changed_paths);
    if changed_paths.is_empty() || stopped.load(Ordering::SeqCst) {
        return;
    }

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

    if stopped.load(Ordering::SeqCst) {
        return;
    }
    let _ = app_handle.emit(PROJECT_RELOADED_EVENT, payload);
}

fn extract_relevant_paths(
    project_root: &Path,
    external_git_dirs: &[PathBuf],
    event: &Event,
) -> Vec<String> {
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
        .filter_map(|path| {
            classify_relevant_path(project_root, external_git_dirs, path, is_folder_create)
        })
        .collect()
}

fn relative_slash_path(root: &Path, candidate: &Path) -> Option<String> {
    let rel = candidate.strip_prefix(root).ok()?;
    let rel_str = rel
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(os) => Some(os.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if rel_str.is_empty() {
        None
    } else {
        Some(rel_str)
    }
}

fn is_relevant_git_metadata_rel(lower_rel: &str) -> bool {
    lower_rel == "head"
        || lower_rel == "index"
        || lower_rel == "packed-refs"
        || lower_rel.starts_with("refs/")
}

fn classify_relevant_path(
    project_root: &Path,
    external_git_dirs: &[PathBuf],
    path: &Path,
    is_folder_create: bool,
) -> Option<String> {
    let normalized = normalize_path(path);

    if let Some(rel_str) = relative_slash_path(project_root, &normalized) {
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

        if let Some(file_name) = normalized.file_name().and_then(|n| n.to_str()) {
            if file_name.starts_with(".#") {
                return None;
            }
        }

        if let Some(git_rel) = lower.strip_prefix(".git/") {
            return if is_relevant_git_metadata_rel(git_rel) {
                Some(rel_str)
            } else {
                None
            };
        }

        if lower == ".git" {
            return None;
        }

        // Moving the whole directory may produce no events for its children.
        if lower == ".github"
            || rel_str.eq_ignore_ascii_case(arction_core::DEFAULT_CODEOWNERS_REL_PATH)
        {
            return Some(arction_core::DEFAULT_CODEOWNERS_REL_PATH.to_owned());
        }

        if lower.ends_with(".yaml") || lower.ends_with(".yml") {
            return Some(rel_str);
        }

        // Creating a new project directory (e.g. `.arction/views`) can coincide with writing a layout file
        if is_folder_create && (lower == ".arction" || lower.starts_with(".arction/")) {
            return Some(rel_str);
        }

        return None;
    }

    for git_dir in external_git_dirs {
        if let Some(rel_str) = relative_slash_path(git_dir, &normalized) {
            let lower = rel_str.to_ascii_lowercase();
            if lower.ends_with(".lock") || lower.ends_with(".tmp") {
                return None;
            }
            if is_relevant_git_metadata_rel(&lower) {
                return Some(format!(".git/{rel_str}"));
            }
        }
    }

    None
}
