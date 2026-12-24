use arction_core::CheckStatus;
use arction_desktop_lib::{
    configure_builder, normalize_path, parse_initial_project_arg, DesktopCommandError,
    DesktopErrorCode, DesktopProjectSnapshot, DesktopReloadEvent, DesktopState, GitStatus,
    PROJECT_RELOADED_EVENT,
};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    Listener, WebviewWindowBuilder,
};
use tempfile::TempDir;

fn fixture_minimal_project() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/fixtures/minimal-project")
        .canonicalize()
        .expect("minimal-project fixture should exist")
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("create target dir");
    for entry in fs::read_dir(src).expect("read source dir") {
        let entry = entry.expect("dir entry");
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).expect("copy file");
        }
    }
}

fn create_temp_project(init_git: bool) -> TempDir {
    let tmp = TempDir::new().expect("temp dir");
    copy_dir_recursive(&fixture_minimal_project(), tmp.path());

    if init_git {
        run_git(tmp.path(), &["init", "-b", "main"]);
        run_git(tmp.path(), &["config", "user.email", "architect@example.com"]);
        run_git(tmp.path(), &["config", "user.name", "E/E Architect"]);
        run_git(tmp.path(), &["add", "."]);
        run_git(tmp.path(), &["commit", "-m", "Initial architecture baseline"]);
    }

    tmp
}

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn invoke_ipc(
    webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    cmd: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    let body = InvokeBody::Json(payload);
    let response = get_ipc_response(
        webview,
        InvokeRequest {
            cmd: cmd.to_string(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: webview.url().expect("webview url"),
            body,
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    );
    match response {
        Ok(InvokeResponseBody::Json(raw)) => {
            Ok(serde_json::from_str(&raw).expect("valid IPC JSON response"))
        }
        Ok(InvokeResponseBody::Raw(bytes)) => {
            Ok(serde_json::from_slice(&bytes).expect("valid IPC raw JSON response"))
        }
        Err(err) => Err(err),
    }
}

fn build_test_app(
    initial_project: Option<String>,
) -> (
    tauri::App<tauri::test::MockRuntime>,
    tauri::WebviewWindow<tauri::test::MockRuntime>,
) {
    let state = DesktopState::new(initial_project, Duration::from_millis(60));
    let app = configure_builder(mock_builder(), state)
        .build(tauri::generate_context!())
        .expect("build mock tauri app");
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("build mock webview");
    (app, webview)
}

#[test]
fn default_context_serves_embedded_offline_assets_instead_of_dev_server() {
    let (_app, webview) = build_test_app(None);
    let url = webview.url().expect("webview url");
    assert_ne!(
        url.port(),
        Some(1420),
        "default desktop binary must serve embedded assets, not devUrl ({url})"
    );
    assert!(
        url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost"),
        "expected embedded Tauri asset origin, got {url}"
    );
}

#[test]
fn open_project_ipc_loads_model_budgets_and_git_status_for_git_repo() {
    let tmp = create_temp_project(true);
    // Modify one tracked file so Git reports 1 modified file
    let adas_path = tmp.path().join("logical/adas.yaml");
    let original = fs::read_to_string(&adas_path).unwrap();
    fs::write(&adas_path, format!("{original}\n# external edit comment\n")).unwrap();

    let (_app, webview) = build_test_app(None);
    let raw = invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .expect("open_project should succeed");

    let snapshot: DesktopProjectSnapshot =
        serde_json::from_value(raw).expect("valid DesktopProjectSnapshot");

    assert_eq!(snapshot.bundle.project.id, "minimal-zonal");
    assert_eq!(snapshot.bundle.project.name, "Minimal Zonal E/E Fixture");
    assert!(!snapshot.bundle.model.functions.is_empty());
    assert!(!snapshot.bundle.model.nodes.is_empty());
    assert!(!snapshot.bundle.budgets.network.networks.is_empty());
    assert!(snapshot.git_status.is_git_repo);
    assert_eq!(snapshot.git_status.branch.as_deref(), Some("main"));
    assert_eq!(snapshot.git_status.modified_files, 1);

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn open_project_ipc_degrades_gracefully_for_non_git_folder() {
    let tmp = create_temp_project(false);
    let (_app, webview) = build_test_app(None);

    let raw = invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .expect("open_project should succeed without git");

    let snapshot: DesktopProjectSnapshot =
        serde_json::from_value(raw).expect("valid DesktopProjectSnapshot");

    assert_eq!(snapshot.bundle.project.id, "minimal-zonal");
    assert_eq!(
        snapshot.git_status,
        GitStatus {
            is_git_repo: false,
            branch: None,
            modified_files: 0,
            repo_root: None,
        }
    );

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn open_project_ipc_rejects_missing_directory_and_missing_manifest() {
    let empty_dir = TempDir::new().unwrap();
    let missing_dir = empty_dir.path().join("does-not-exist");
    let (_app, webview) = build_test_app(None);

    let missing_err_raw = invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": missing_dir.to_string_lossy() }),
    )
    .expect_err("non-existent path must fail");
    let missing_err: DesktopCommandError =
        serde_json::from_value(missing_err_raw.clone()).expect("structured DesktopCommandError");
    assert_eq!(missing_err.code, DesktopErrorCode::InvalidProjectPath);
    assert_eq!(missing_err_raw["code"], json!("invalid_project_path"));

    let manifest_err_raw = invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": empty_dir.path().to_string_lossy() }),
    )
    .expect_err("directory without arction.yaml must fail");
    let manifest_err: DesktopCommandError =
        serde_json::from_value(manifest_err_raw).expect("structured DesktopCommandError");
    assert_eq!(manifest_err.code, DesktopErrorCode::ProjectLoadFailed);
    assert!(
        manifest_err
            .diagnostics
            .iter()
            .any(|d| d.code == "manifest_not_found"),
        "expected manifest_not_found diagnostic, got {:?}",
        manifest_err.diagnostics
    );
}

#[test]
fn get_initial_project_path_returns_cli_path_argument() {
    assert_eq!(
        parse_initial_project_arg(["arction-desktop", "/tmp/my-arch"]),
        Some("/tmp/my-arch".to_string())
    );
    assert_eq!(
        parse_initial_project_arg(["arction-desktop", "--project", "/tmp/flag-arch"]),
        Some("/tmp/flag-arch".to_string())
    );
    assert_eq!(
        parse_initial_project_arg(["arction-desktop", "--project=/tmp/eq-arch"]),
        Some("/tmp/eq-arch".to_string())
    );
    assert_eq!(parse_initial_project_arg(["arction-desktop"]), None);

    let (_app, webview) = build_test_app(Some("/tmp/startup-arch".to_string()));
    let raw = invoke_ipc(&webview, "get_initial_project_path", json!({}))
        .expect("get_initial_project_path should succeed");
    assert_eq!(raw, json!("/tmp/startup-arch"));
}

fn recv_matching_event<F>(
    rx: &mpsc::Receiver<DesktopReloadEvent>,
    timeout: Duration,
    mut predicate: F,
) -> DesktopReloadEvent
where
    F: FnMut(&DesktopReloadEvent) -> bool,
{
    let deadline = Instant::now() + timeout;
    let mut seen = Vec::new();
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining) {
            Ok(event) => {
                if predicate(&event) {
                    return event;
                }
                seen.push(event);
            }
            Err(_) => break,
        }
    }
    panic!(
        "timed out waiting for matching DesktopReloadEvent after {:?}; received {} other events: {:?}",
        timeout,
        seen.len(),
        seen
    );
}

#[test]
fn live_reload_emits_updated_model_layout_and_diagnostics_on_external_writes() {
    let tmp = create_temp_project(true);
    let (app, webview) = build_test_app(None);

    let (tx, rx) = mpsc::channel::<DesktopReloadEvent>();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        if let Ok(parsed) = serde_json::from_str::<DesktopReloadEvent>(event.payload()) {
            let _ = tx.send(parsed);
        }
    });

    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .expect("open_project should succeed");

    // External edit #1: add a new LogicalFunction + decoupled layout override
    let adas_path = tmp.path().join("logical/adas.yaml");
    let original_adas = fs::read_to_string(&adas_path).unwrap();
    let updated_adas = original_adas.replace(
        "interfaces:",
        "  - id: fn-aeb\n    name: Automatic Emergency Braking\n    domain: domain-adas\ninterfaces:",
    );
    fs::write(&adas_path, &updated_adas).unwrap();

    let views_dir = tmp.path().join(".arction/views");
    fs::create_dir_all(&views_dir).unwrap();
    fs::write(
        views_dir.join("logical.layout.yaml"),
        "view: logical\nnodes:\n  fn-perception:\n    x: 120\n    y: 240\n",
    )
    .unwrap();

    let reloaded = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(
            ev,
            DesktopReloadEvent::Reloaded { snapshot, .. }
                if snapshot.bundle.model.functions.iter().any(|f| f.item.id == "fn-aeb")
                    && snapshot.bundle.layouts.contains_key("logical")
        )
    });

    if let DesktopReloadEvent::Reloaded {
        snapshot,
        changed_paths,
    } = reloaded
    {
        assert!(snapshot.git_status.modified_files >= 1);
        assert!(
            !changed_paths.is_empty(),
            "expected changed_paths to be reported"
        );
        let logical_layout = snapshot.bundle.layouts.get("logical").unwrap();
        assert_eq!(logical_layout.nodes["fn-perception"].x, 120.0);
        assert_eq!(logical_layout.nodes["fn-perception"].y, 240.0);
    } else {
        unreachable!();
    }

    // External edit #2: introduce a broken reference diagnostic in logical/adas.yaml
    let broken_adas = updated_adas.replace("producer: fn-perception", "producer: fn-does-not-exist");
    fs::write(&adas_path, &broken_adas).unwrap();

    let diag_event = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(
            ev,
            DesktopReloadEvent::Reloaded { snapshot, .. }
                if snapshot.bundle.status == CheckStatus::Error
                    && snapshot.bundle.diagnostics.iter().any(|d| d.message.contains("fn-does-not-exist"))
        )
    });
    assert!(matches!(diag_event, DesktopReloadEvent::Reloaded { .. }));

    // External edit #3: temporarily break arction.yaml -> ReloadError, then restore -> Reloaded
    let manifest_path = tmp.path().join("arction.yaml");
    let original_manifest = fs::read_to_string(&manifest_path).unwrap();
    fs::write(&manifest_path, "schema_version: [broken\n").unwrap();

    let err_event = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(ev, DesktopReloadEvent::ReloadError { diagnostics, .. } if !diagnostics.is_empty())
    });
    assert!(matches!(err_event, DesktopReloadEvent::ReloadError { .. }));

    fs::write(&manifest_path, &original_manifest).unwrap();
    fs::write(&adas_path, &original_adas).unwrap();

    let recovered = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(
            ev,
            DesktopReloadEvent::Reloaded { snapshot, .. }
                if snapshot.bundle.project.id == "minimal-zonal"
                    && snapshot.bundle.status != CheckStatus::Error
        )
    });
    assert!(matches!(recovered, DesktopReloadEvent::Reloaded { .. }));

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn reload_project_and_get_git_status_reflect_branch_switch_and_detached_head() {
    let tmp = create_temp_project(true);
    let (_app, webview) = build_test_app(None);

    let initial: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(
            &webview,
            "open_project",
            json!({ "path": tmp.path().to_string_lossy() }),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(initial.git_status.branch.as_deref(), Some("main"));
    assert_eq!(initial.git_status.modified_files, 0);

    run_git(tmp.path(), &["checkout", "-b", "feat/radar-upgrade"]);
    fs::write(tmp.path().join("untracked-notes.yaml"), "# temp\n").unwrap();

    let git_status: GitStatus = serde_json::from_value(
        invoke_ipc(&webview, "get_git_status", json!({ "path": null })).unwrap(),
    )
    .unwrap();
    assert_eq!(git_status.branch.as_deref(), Some("feat/radar-upgrade"));
    assert_eq!(git_status.modified_files, 1);

    let reloaded: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(&webview, "reload_project", json!({})).unwrap(),
    )
    .unwrap();
    assert_eq!(reloaded.git_status.branch.as_deref(), Some("feat/radar-upgrade"));
    assert_eq!(reloaded.git_status.modified_files, 1);

    // Detached HEAD
    run_git(tmp.path(), &["checkout", "--detach", "HEAD"]);
    let detached: GitStatus = serde_json::from_value(
        invoke_ipc(&webview, "get_git_status", json!({ "path": null })).unwrap(),
    )
    .unwrap();
    assert!(
        detached
            .branch
            .as_deref()
            .is_some_and(|b| b.starts_with("HEAD (")),
        "expected detached HEAD display, got {:?}",
        detached.branch
    );

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn close_project_stops_watcher_and_clears_active_project() {
    let tmp = create_temp_project(false);
    let (app, webview) = build_test_app(None);

    let (tx, rx) = mpsc::channel::<DesktopReloadEvent>();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        if let Ok(parsed) = serde_json::from_str::<DesktopReloadEvent>(event.payload()) {
            let _ = tx.send(parsed);
        }
    });

    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .unwrap();
    invoke_ipc(&webview, "close_project", json!({})).unwrap();

    // Writing to a file after closing must not emit reload events
    let adas_path = tmp.path().join("logical/adas.yaml");
    let original = fs::read_to_string(&adas_path).unwrap();
    fs::write(&adas_path, format!("{original}\n# after close\n")).unwrap();

    assert!(
        rx.recv_timeout(Duration::from_millis(250)).is_err(),
        "watcher should not emit events after close_project"
    );

    let reload_err: DesktopCommandError = serde_json::from_value(
        invoke_ipc(&webview, "reload_project", json!({})).expect_err("reload after close must fail"),
    )
    .unwrap();
    assert_eq!(reload_err.code, DesktopErrorCode::NoProjectOpen);
}

#[test]
fn normalize_path_strips_windows_verbatim_prefixes() {
    assert_eq!(
        normalize_path(Path::new(r"\\?\C:\Users\architect\ee-arch")),
        PathBuf::from(r"C:\Users\architect\ee-arch")
    );
    assert_eq!(
        normalize_path(Path::new(r"\\?\UNC\fileserver\share\ee-arch")),
        PathBuf::from(r"\\fileserver\share\ee-arch")
    );
    assert_eq!(
        normalize_path(Path::new("/home/architect/ee-arch")),
        PathBuf::from("/home/architect/ee-arch")
    );
}

#[test]
fn failed_open_project_preserves_previously_open_project() {
    let valid_project = create_temp_project(false);
    let invalid_dir = TempDir::new().unwrap();
    let (_app, webview) = build_test_app(None);

    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": valid_project.path().to_string_lossy() }),
    )
    .expect("opening valid project must succeed");

    let err: DesktopCommandError = serde_json::from_value(
        invoke_ipc(
            &webview,
            "open_project",
            json!({ "path": invalid_dir.path().to_string_lossy() }),
        )
        .expect_err("opening invalid directory must fail"),
    )
    .unwrap();
    assert_eq!(err.code, DesktopErrorCode::ProjectLoadFailed);

    let reloaded: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(&webview, "reload_project", json!({}))
            .expect("previously active project must remain reloadable"),
    )
    .unwrap();
    assert_eq!(reloaded.bundle.project.id, "minimal-zonal");

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn live_reload_observes_parent_git_repo_branch_switch_for_nested_project() {
    let repo_root = TempDir::new().expect("parent repo temp dir");
    let nested_project = repo_root.path().join("arch-project");
    copy_dir_recursive(&fixture_minimal_project(), &nested_project);

    run_git(repo_root.path(), &["init", "-b", "main"]);
    run_git(
        repo_root.path(),
        &["config", "user.email", "architect@example.com"],
    );
    run_git(repo_root.path(), &["config", "user.name", "E/E Architect"]);
    run_git(repo_root.path(), &["add", "."]);
    run_git(
        repo_root.path(),
        &["commit", "-m", "Initial nested architecture baseline"],
    );

    let (app, webview) = build_test_app(None);
    let (tx, rx) = mpsc::channel::<DesktopReloadEvent>();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        if let Ok(parsed) = serde_json::from_str::<DesktopReloadEvent>(event.payload()) {
            let _ = tx.send(parsed);
        }
    });

    let initial: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(
            &webview,
            "open_project",
            json!({ "path": nested_project.to_string_lossy() }),
        )
        .expect("open nested project should succeed"),
    )
    .unwrap();
    assert_eq!(initial.git_status.branch.as_deref(), Some("main"));

    // Switch branches in the parent Git repository without modifying any YAML file
    run_git(repo_root.path(), &["checkout", "-b", "feat/parent-repo-watch"]);

    let reloaded = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(
            ev,
            DesktopReloadEvent::Reloaded { snapshot, .. }
                if snapshot.git_status.branch.as_deref() == Some("feat/parent-repo-watch")
        )
    });
    assert!(matches!(reloaded, DesktopReloadEvent::Reloaded { .. }));

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}
