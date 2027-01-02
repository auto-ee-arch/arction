use arction_core::CheckStatus;
use arction_desktop_lib::{
    normalize_path, parse_initial_project_arg, DesktopCommandError,
    DesktopErrorCode, DesktopProjectSnapshot, DesktopReloadEvent, GitStatus,
    PROJECT_RELOADED_EVENT,
};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc;
use std::time::{Duration, Instant};
mod common;
use common::{build_test_app, invoke_ipc};
use tauri::Listener;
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
    assert_eq!(manifest_err_raw["problems"][0]["code"], "manifest_not_found");
    let manifest_err: DesktopCommandError =
        serde_json::from_value(manifest_err_raw).expect("structured DesktopCommandError");
    assert_eq!(manifest_err.code, DesktopErrorCode::ProjectLoadFailed);
    assert!(
        manifest_err
            .problems
            .iter()
            .any(|d| d.code == "manifest_not_found"),
        "expected manifest_not_found problem, got {:?}",
        manifest_err.problems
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
fn live_reload_emits_updated_model_layout_and_problems_on_external_writes() {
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

    // External edit #2: introduce a broken reference problem in logical/adas.yaml
    let broken_adas = updated_adas.replace("producer: fn-perception", "producer: fn-does-not-exist");
    fs::write(&adas_path, &broken_adas).unwrap();

    let problem_event = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(
            ev,
            DesktopReloadEvent::Reloaded { snapshot, .. }
                if snapshot.bundle.status == CheckStatus::Error
                    && snapshot.bundle.problems.iter().any(|d| d.message.contains("fn-does-not-exist"))
        )
    });
    assert!(matches!(problem_event, DesktopReloadEvent::Reloaded { .. }));

    // External edit #3: temporarily break arction.yaml -> ReloadError, then restore -> Reloaded
    let manifest_path = tmp.path().join("arction.yaml");
    let original_manifest = fs::read_to_string(&manifest_path).unwrap();
    fs::write(&manifest_path, "schema_version: [broken\n").unwrap();

    let err_event = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(ev, DesktopReloadEvent::ReloadError { problems, .. } if !problems.is_empty())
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

fn git_stdout(dir: &Path, args: &[&str]) -> String {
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
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn patch_entity_fields_preserves_comments_produces_minimal_git_diff_and_rejects_visual_coords() {
    let tmp = create_temp_project(true);
    // Add human comments to logical/adas.yaml and commit baseline
    let adas_path = tmp.path().join("logical/adas.yaml");
    let commented = "# ADAS logical contracts\nfunctions:\n  # Core perception pipeline\n  - id: fn-perception\n    name: Perception # inline comment\n    domain: domain-adas\n  - id: fn-planning\n    name: Planning\n    domain: domain-adas\ninterfaces:\n  - id: if-object-list\n    name: Object List\n    kind: service\n    domain: domain-adas\n    producer: fn-perception\n    consumers:\n      - fn-planning\n    avg_mbps: 10.0\n    peak_mbps: 20.0\n";
    fs::write(&adas_path, commented).unwrap();
    run_git(tmp.path(), &["add", "."]);
    run_git(tmp.path(), &["commit", "-m", "Add comments to adas.yaml"]);

    let (_app, webview) = build_test_app(None);
    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .expect("open_project should succeed");

    // Patch typed unit-suffixed fields on if-object-list via IPC
    let res = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "if-object-list",
            "patches": [
                { "path": ["peak_mbps"], "op": "set", "value": 45.5 },
                { "path": ["description"], "op": "set", "value": "High-rate object list" }
            ]
        }),
    )
    .expect("patch_entity_fields should succeed");

    let snapshot: DesktopProjectSnapshot =
        serde_json::from_value(res["snapshot"].clone()).expect("valid snapshot in mutation response");
    assert_eq!(res["outcome"]["entity_id"], json!("if-object-list"));
    assert_eq!(res["outcome"]["file"], json!("logical/adas.yaml"));
    assert_eq!(snapshot.git_status.modified_files, 1);

    let updated_iface = snapshot
        .bundle
        .model
        .interfaces
        .iter()
        .find(|i| i.item.id == "if-object-list")
        .expect("updated interface present");
    assert_eq!(updated_iface.item.peak_mbps, Some(45.5));
    assert_eq!(
        updated_iface.item.description.as_deref(),
        Some("High-rate object list")
    );

    // Verify comments preserved and git diff only touches logical/adas.yaml with minimal lines
    let disk_yaml = fs::read_to_string(&adas_path).unwrap();
    assert!(disk_yaml.contains("# ADAS logical contracts"));
    assert!(disk_yaml.contains("# Core perception pipeline"));
    assert!(disk_yaml.contains("# inline comment"));
    assert!(!disk_yaml.contains("\n    x:"));

    let changed_files = git_stdout(tmp.path(), &["diff", "--name-only"]);
    assert_eq!(changed_files.trim(), "logical/adas.yaml");
    let diff = git_stdout(tmp.path(), &["diff", "--unified=0"]);
    assert!(diff.contains("-    peak_mbps: 20.0"));
    assert!(diff.contains("+    peak_mbps: 45.5"));
    assert!(diff.contains("+    description: High-rate object list"));
    assert!(!diff.contains("fn-perception"));

    // Reject visual coordinate fields in semantic YAML
    let err_raw = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "fn-perception",
            "patches": [
                { "path": ["x"], "op": "set", "value": 100 }
            ]
        }),
    )
    .expect_err("visual coordinates must be rejected in semantic YAML");
    let err: DesktopCommandError =
        serde_json::from_value(err_raw).expect("structured DesktopCommandError");
    assert_eq!(err.code, DesktopErrorCode::MutationError);

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn create_delete_relations_and_update_partition_recalculate_budgets_with_minimal_diff() {
    let tmp = create_temp_project(true);
    let (_app, webview) = build_test_app(None);
    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .expect("open_project should succeed");

    // 1) Update ComputePartition capacity on node-ccu/part-soc & patch fn-perception demand -> compute budget updates
    let part_res = invoke_ipc(
        &webview,
        "update_compute_partition",
        json!({
            "nodeId": "node-ccu",
            "partition": {
                "id": "part-soc",
                "name": "Application SoC v2",
                "compute_capacity": { "cpu_cores": 8.0, "ram_mb": 16384.0 }
            }
        }),
    )
    .expect("update_compute_partition should succeed");
    let part_snap: DesktopProjectSnapshot =
        serde_json::from_value(part_res["snapshot"].clone()).unwrap();
    let ccu_node = part_snap
        .bundle
        .model
        .nodes
        .iter()
        .find(|n| n.item.id == "node-ccu")
        .unwrap();
    assert_eq!(ccu_node.item.partitions[0].name, "Application SoC v2");
    assert_eq!(
        ccu_node.item.partitions[0]
            .compute_capacity
            .as_ref()
            .and_then(|c| c.cpu_cores),
        Some(8.0)
    );

    // 2) Create a new Node so we can create cross-node Link, PowerChannel, Interface, and Allocation
    let create_node = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "node",
            "data": {
                "id": "node-zone-front",
                "name": "Front Zone Controller",
                "kind": "ecu",
                "domain": "domain-platform",
                "voltage_v": 12.0,
                "power_draw": {
                    "normal": { "power_w": 24.0 }
                }
            }
        }),
    )
    .expect("create node should succeed");
    assert_eq!(
        create_node["outcome"]["file"],
        json!("physical/nodes/compute.yaml")
    );

    // 3) Create a Link connecting node-zone-front -> net-eth-backbone
    let create_link = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "link",
            "data": {
                "id": "link-zone-front-eth",
                "name": "Front Zone Ethernet Link",
                "from_node": "node-zone-front",
                "network": "net-eth-backbone",
                "max_bandwidth_mbps": 100.0,
                "domain": "domain-platform"
            }
        }),
    )
    .expect("create link should succeed");
    assert_eq!(
        create_link["outcome"]["file"],
        json!("physical/networks/backbone.yaml")
    );

    // 4) Create a PowerChannel feeding node-zone-front -> power budget updates immediately
    let create_ch = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "power_channel",
            "data": {
                "id": "ch-zone-front",
                "name": "Front Zone Supply",
                "source": "rail-12v-main",
                "targets": ["node-zone-front"],
                "max_current_a": 10.0,
                "domain": "domain-platform"
            }
        }),
    )
    .expect("create power_channel should succeed");
    let power_snap: DesktopProjectSnapshot =
        serde_json::from_value(create_ch["snapshot"].clone()).unwrap();
    let ch_util = power_snap
        .bundle
        .budgets
        .power
        .channels
        .get("ch-zone-front")
        .expect("new power channel should appear in recalculated power budget");
    assert_eq!(ch_util.modes["normal"].power_w, 24.0);

    // 5) Create a LogicalFunction, allocate it to node-zone-front, and create an Interface -> network budget updates
    invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "logical_function",
            "data": {
                "id": "fn-radar-drv",
                "name": "Radar Driver",
                "domain": "domain-adas",
                "compute_demand": { "cpu_cores": 2.0, "ram_mb": 512.0 }
            }
        }),
    )
    .expect("create logical_function should succeed");

    invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "function_allocation",
            "data": {
                "id": "alloc-radar-drv",
                "function": "fn-radar-drv",
                "node": "node-zone-front",
                "domain": "domain-adas"
            }
        }),
    )
    .expect("create function_allocation should succeed");

    let create_iface = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "interface",
            "data": {
                "id": "if-radar-detections",
                "name": "Radar Detections",
                "kind": "service",
                "producer": "fn-radar-drv",
                "consumers": ["fn-perception"],
                "avg_mbps": 40.0,
                "peak_mbps": 80.0,
                "domain": "domain-adas"
            }
        }),
    )
    .expect("create interface should succeed");
    let iface_snap: DesktopProjectSnapshot =
        serde_json::from_value(create_iface["snapshot"].clone()).unwrap();
    let link_util = iface_snap
        .bundle
        .budgets
        .network
        .links
        .get("link-zone-front-eth")
        .expect("link utilization should be computed");
    assert_eq!(link_util.peak_mbps, 80.0);
    assert_eq!(link_util.status, CheckStatus::Warning);

    // 6) Delete the created Interface -> link bandwidth drops back to 0 and status returns to Ok
    let delete_iface = invoke_ipc(
        &webview,
        "delete_entity",
        json!({ "entityId": "if-radar-detections" }),
    )
    .expect("delete_entity should succeed");
    assert_eq!(delete_iface["outcome"]["entity_id"], json!("if-radar-detections"));
    let post_delete_snap: DesktopProjectSnapshot =
        serde_json::from_value(delete_iface["snapshot"].clone()).unwrap();
    let link_util_after = post_delete_snap
        .bundle
        .budgets
        .network
        .links
        .get("link-zone-front-eth")
        .unwrap();
    assert_eq!(link_util_after.peak_mbps, 0.0);
    assert_eq!(link_util_after.status, CheckStatus::Ok);

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn upsert_and_reset_view_layout_only_touch_decoupled_layout_files_never_semantic_yaml() {
    let tmp = create_temp_project(true);
    let (_app, webview) = build_test_app(None);
    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .expect("open_project should succeed");

    // Save coordinates across logical and communication views
    let upsert_res = invoke_ipc(
        &webview,
        "upsert_view_layout",
        json!({
            "view": "logical",
            "nodes": {
                "fn-perception": { "x": 140.0, "y": 260.0 },
                "fn-planning": { "x": 520.0, "y": 260.0 }
            }
        }),
    )
    .expect("upsert_view_layout should succeed");

    let snap: DesktopProjectSnapshot =
        serde_json::from_value(upsert_res["snapshot"].clone()).unwrap();
    let logical_layout = snap
        .bundle
        .layouts
        .get("logical")
        .expect("logical layout should be loaded in snapshot");
    assert_eq!(logical_layout.nodes["fn-perception"].x, 140.0);
    assert_eq!(logical_layout.nodes["fn-perception"].y, 260.0);
    assert_eq!(logical_layout.nodes["fn-planning"].x, 520.0);

    for view in ["communication", "allocation", "power"] {
        let saved = invoke_ipc(&webview, "upsert_view_layout",
            json!({"view": view, "nodes": {"node-ccu": {"x": 42.0, "y": 17.0}}})).unwrap();
        assert_eq!(saved["snapshot"]["bundle"]["layouts"][view]["nodes"]["node-ccu"]["x"], 42.0);
        invoke_ipc(&webview, "reset_view_layout", json!({"view": view})).unwrap();
    }

    // Semantic YAML files remain 100% untouched in git status/diff
    assert_eq!(git_stdout(tmp.path(), &["diff", "--name-only"]).trim(), "");
    let untracked = git_stdout(tmp.path(), &["status", "--porcelain"]);
    assert!(
        untracked.contains(".arction/"),
        "expected only .arction layout file to be created, got: {untracked}"
    );
    assert!(tmp.path().join(".arction/views/logical.layout.yaml").is_file());

    // Reset auto-layout removes .arction/views/logical.layout.yaml
    let reset_res = invoke_ipc(
        &webview,
        "reset_view_layout",
        json!({ "view": "logical" }),
    )
    .expect("reset_view_layout should succeed");
    assert_eq!(reset_res["removed"], json!(true));
    let after_reset: DesktopProjectSnapshot =
        serde_json::from_value(reset_res["snapshot"].clone()).unwrap();
    assert!(!after_reset.bundle.layouts.contains_key("logical"));
    assert!(!tmp.path().join(".arction/views/logical.layout.yaml").exists());
    assert_eq!(git_stdout(tmp.path(), &["diff", "--name-only"]).trim(), "");

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

fn assert_no_reload(rx: &mpsc::Receiver<DesktopReloadEvent>) {
    match rx.recv_timeout(Duration::from_millis(250)) {
        Err(mpsc::RecvTimeoutError::Timeout) => {}
        Err(mpsc::RecvTimeoutError::Disconnected) => panic!("reload listener disconnected"),
        Ok(DesktopReloadEvent::Reloaded { changed_paths, .. })
        | Ok(DesktopReloadEvent::ReloadError { changed_paths, .. }) => {
            panic!("desktop self-writes triggered a reload for {changed_paths:?}")
        }
    }
}

#[test]
fn watcher_waits_for_a_slow_self_write_before_comparing_file_contents() {
    use arction_desktop_lib::DesktopState;
    use tauri::Manager;

    let tmp = create_temp_project(false);
    let (app, webview) = build_test_app(None);
    let (tx, rx) = mpsc::channel::<DesktopReloadEvent>();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
    });
    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    let (root, tracker) = app
        .state::<DesktopState>()
        .require_active_project_context()
        .unwrap();
    let rel = "logical/adas.yaml";
    let path = root.join(rel);
    let original = fs::read_to_string(&path).unwrap();
    let updated = format!("{original}\n# saved from desktop\n");
    tracker.track(|observer| {
        observer.before_write(rel, updated.as_bytes());
        // Simulate a writer preempted after truncation for longer than the debounce interval.
        fs::write(&path, "").unwrap();
        assert_no_reload(&rx);
        fs::write(&path, updated).unwrap();
    });
    assert_no_reload(&rx);
}

#[test]
fn read_write_project_file_and_self_write_suppression_prevent_reload_loops_while_preserving_external_reload() {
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

    // 1) Reject path traversal outside project root
    let traversal_err: DesktopCommandError = serde_json::from_value(
        invoke_ipc(
            &webview,
            "read_project_file",
            json!({ "relPath": "../outside.yaml" }),
        )
        .expect_err("path traversal must fail"),
    )
    .unwrap();
    assert_eq!(traversal_err.code, DesktopErrorCode::FileError);

    // 2) Read logical/adas.yaml via IPC
    let read_res = invoke_ipc(
        &webview,
        "read_project_file",
        json!({ "relPath": "logical/adas.yaml" }),
    )
    .expect("read_project_file should succeed");
    assert_eq!(read_res["rel_path"], json!("logical/adas.yaml"));
    let original_yaml = read_res["content"].as_str().unwrap().to_string();
    assert!(original_yaml.contains("id: fn-perception"));

    // 3) Reject syntactically invalid YAML on write_project_file without corrupting disk
    let syntax_err: DesktopCommandError = serde_json::from_value(
        invoke_ipc(
            &webview,
            "write_project_file",
            json!({ "expectedContent": original_yaml,
                "relPath": "logical/adas.yaml",
                "content": "functions:\n  - id: [unclosed\n"
            }),
        )
        .expect_err("invalid YAML syntax must fail"),
    )
    .unwrap();
    assert_eq!(syntax_err.code, DesktopErrorCode::FileError);
    assert_eq!(
        fs::read_to_string(tmp.path().join("logical/adas.yaml")).unwrap(),
        original_yaml
    );

    // 4) Direct valid YAML edit via write_project_file updates model immediately AND suppresses watcher echo
    let edited_yaml = original_yaml.replace("name: Perception", "name: Front Perception Direct");
    let write_res = invoke_ipc(
        &webview,
        "write_project_file",
        json!({ "expectedContent": original_yaml,
            "relPath": "logical/adas.yaml",
            "content": edited_yaml
        }),
    )
    .expect("write_project_file should succeed");
    let write_snap: DesktopProjectSnapshot =
        serde_json::from_value(write_res["snapshot"].clone()).unwrap();
    assert!(write_snap
        .bundle
        .model
        .functions
        .iter()
        .any(|f| f.item.id == "fn-perception" && f.item.name == "Front Perception Direct"));

    // Also perform a patch_entity_fields + upsert_view_layout self-write
    invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "fn-planning",
            "patches": [{ "path": ["name"], "op": "set", "value": "Motion Planning" }]
        }),
    )
    .expect("patch_entity_fields should succeed");
    invoke_ipc(
        &webview,
        "upsert_view_layout",
        json!({
            "view": "logical",
            "nodes": { "fn-perception": { "x": 88.0, "y": 144.0 } }
        }),
    )
    .expect("upsert_view_layout should succeed");

    // Wait past debounce window (60ms in test app): self-writes must NOT emit reload loop events!
    assert_no_reload(&rx);

    // 5) An external editor modifying the SAME file still triggers live reload immediately!
    let external_yaml = fs::read_to_string(tmp.path().join("logical/adas.yaml"))
        .unwrap()
        .replace("name: Front Perception Direct", "name: Perception From VS Code");
    fs::write(tmp.path().join("logical/adas.yaml"), &external_yaml).unwrap();

    let reloaded = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(
            ev,
            DesktopReloadEvent::Reloaded { snapshot, .. }
                if snapshot.bundle.model.functions.iter().any(|f| f.item.name == "Perception From VS Code")
        )
    });
    assert!(matches!(reloaded, DesktopReloadEvent::Reloaded { .. }));

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn desktop_reports_partition_spans_and_resolves_custom_empty_layer_paths() {
    let tmp = create_temp_project(true);
    let manifest = tmp.path().join("arction.yaml");
    let original = fs::read_to_string(&manifest).unwrap();
    fs::write(
        manifest,
        format!("{original}\npaths:\n  allocations: deployment/**/*.yml\n"),
    )
    .unwrap();
    let (_app, webview) = build_test_app(None);
    let snapshot = invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    assert_eq!(
        snapshot["bundle"]["partition_spans"]["part-soc"],
        json!({"start_line": 8, "end_line": 9})
    );
    let created = invoke_ipc(&webview, "create_entity", json!({
        "kind": "function_allocation",
        "data": {"id": "alloc-test", "function": "fn-perception", "node": "node-ccu", "domain": "domain-adas"}
    })).unwrap();
    assert_eq!(
        created["outcome"]["file"],
        "deployment/function_allocations.yml"
    );
}

#[test]
fn reset_suppresses_every_removed_layout_including_custom_stems() {
    let tmp = create_temp_project(true);
    let dir = tmp.path().join(".arction/views");
    fs::create_dir_all(&dir).unwrap();
    let (app, webview) = build_test_app(None);
    let (tx, rx) = mpsc::channel();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
    });
    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    invoke_ipc(
        &webview,
        "upsert_view_layout",
        json!({"view":"logical","nodes":{"fn-perception":{"x":1.0,"y":2.0}}}),
    )
    .unwrap();
    // Each external copy declares a duplicate view. Observe its reload error
    // before testing suppression of the desktop's own deletions.
    for name in ["logical.layout.yml", "custom.layout.yaml"] {
        fs::copy(dir.join("logical.layout.yaml"), dir.join(name)).unwrap();
        let copied = format!(".arction/views/{name}");
        recv_matching_event(&rx, Duration::from_secs(4), |ev| {
            matches!(ev, DesktopReloadEvent::ReloadError { changed_paths, .. }
                if changed_paths.contains(&copied))
        });
    }

    invoke_ipc(&webview, "reset_view_layout", json!({"view":"logical"})).unwrap();
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    assert_no_reload(&rx);

    // Recreating a removed file externally must still reload the view.
    fs::write(dir.join("custom.layout.yaml"), "view: logical\nnodes: {}\n").unwrap();
    recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(ev, DesktopReloadEvent::Reloaded { snapshot, .. }
            if snapshot.bundle.layouts.contains_key("logical"))
    });
}

#[test]
fn adding_a_port_matches_the_existing_yaml_field_order() {
    let tmp = create_temp_project(true);
    let path = tmp.path().join("physical/nodes/compute.yaml");
    let source = "nodes:
  - id: node-ccu
    name: CCU
    kind: ecu
    ports:
      - id: eth0 # keep this comment
        name: Primary
        technology: ethernet
        phy: 100BASE-T1
        max_bandwidth_mbps: 100.0
        description: Primary link
      - description: Previously added by the app
        id: eth-old
        max_bandwidth_mbps: 100
        name: Legacy
        phy: 100BASE-T1
        technology: ethernet
";
    fs::write(&path, source).unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "node-ccu",
            "patches": [{"path": ["ports"], "op": "set", "value": [
                {"id": "eth0", "name": "Primary", "technology": "ethernet", "phy": "100BASE-T1",
                 "max_bandwidth_mbps": 100, "description": "Primary link"},
                {"description": "Previously added by the app", "id": "eth-old", "max_bandwidth_mbps": 100,
                 "name": "Legacy", "phy": "100BASE-T1", "technology": "ethernet"},
                {"description": "Backup link", "id": "eth1", "max_bandwidth_mbps": 1000,
                 "name": "Backup", "phy": "1000BASE-T1", "technology": "ethernet"}
            ]}]
        }),
    )
    .unwrap();
    let added = "      - id: eth1
        name: Backup
        technology: ethernet
        phy: 1000BASE-T1
        max_bandwidth_mbps: 1000
        description: Backup link
";
    assert_eq!(fs::read_to_string(path).unwrap(), format!("{source}{added}"));
}

#[test]
fn patching_ports_preserves_sibling_comments_and_nested_partition_locations() {
    let tmp = create_temp_project(true);
    let path = tmp.path().join("physical/nodes/compute.yaml");
    let source = "nodes:
  - id: node-ccu
    name: CCU
    kind: ecu
    partitions: [{id: part-soc, name: SoC},
                 {id: part-mcu, name: MCU}]
    ports:
      - id: lan1 # untouched
        name: First
      - id: lan2
        max_bandwidth_mbps: 100 # cable limit
";
    fs::write(&path, source).unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    let result = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "node-ccu",
            "patches": [{"path": ["ports"], "op":"set", "value": [
                {"id":"lan1","name":"First"}, {"id":"lan2","max_bandwidth_mbps":1000}
            ]}]
        }),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(path).unwrap(),
        source.replace("100 #", "1000 #")
    );
    assert_eq!(
        result["snapshot"]["bundle"]["partition_spans"]["part-mcu"],
        json!({"start_line":6, "end_line":6})
    );
}

#[test]
fn single_line_nodes_share_their_line_with_inline_partitions() {
    let tmp = create_temp_project(true);
    let path = tmp.path().join("physical/nodes/compute.yaml");
    fs::write(path, "nodes: [{id: node-ccu, name: CCU, kind: ecu, partitions: [{id: part-soc, name: SoC}]}]\n").unwrap();
    let (_app, webview) = build_test_app(None);
    let snapshot = invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    assert_eq!(
        snapshot["bundle"]["partition_spans"]["part-soc"],
        json!({"start_line":1,"end_line":1})
    );
}

#[test]
fn preview_uses_git_refs_even_when_a_directory_has_the_same_name() {
    let tmp = create_temp_project(true);
    let sibling = tmp.path().join("main");
    copy_dir_recursive(&fixture_minimal_project(), &sibling);
    fs::write(sibling.join("arction.yaml"), "invalid: [").unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({ "path": tmp.path() })).unwrap();

    let preview = invoke_ipc(&webview, "preview_impact", json!({ "base": "main" })).unwrap();
    assert_eq!(preview["entities"], json!([]));
    for base in [".", "missing-ref", "--help", sibling.to_str().unwrap()] {
        let err = invoke_ipc(&webview, "preview_impact", json!({ "base": base })).unwrap_err();
        assert_eq!(err["code"], "impact_preview_failed");
        let message = err["message"].as_str().unwrap_or("");
        assert!(
            !message.contains("neither an existing directory"),
            "desktop ref-only error should not claim directory was missing for '{base}': {message}"
        );
    }

    // Opening a non-Git project should also produce a Git-repository error without mentioning directory existence.
    let non_git = create_temp_project(false);
    invoke_ipc(&webview, "open_project", json!({ "path": non_git.path() })).unwrap();
    let err = invoke_ipc(&webview, "preview_impact", json!({ "base": "HEAD" })).unwrap_err();
    assert_eq!(err["code"], "impact_preview_failed");
    let message = err["message"].as_str().unwrap_or("");
    assert!(
        message.contains("not inside a Git repository")
            && !message.contains("neither an existing directory"),
        "unexpected non-Git error message: {message}"
    );
}

#[test]
fn list_git_refs_returns_head_local_and_remote_branches_and_preview_always_includes_full_ref() {
    let tmp = create_temp_project(true);
    run_git(tmp.path(), &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    run_git(
        tmp.path(),
        &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
    );
    run_git(tmp.path(), &["checkout", "-b", "feat/radar"]);
    let commit_sha = git_stdout(tmp.path(), &["rev-parse", "HEAD"]).trim().to_string();

    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({ "path": tmp.path() })).unwrap();

    let refs: Vec<String> = serde_json::from_value(
        invoke_ipc(&webview, "list_git_refs", json!({})).expect("list_git_refs should succeed"),
    )
    .unwrap();
    assert_eq!(refs, vec!["HEAD", "feat/radar", "main", "origin/main"]);

    // preview_impact always populates full_ref for symbolic refs without an expand_ref toggle
    let head_preview = invoke_ipc(&webview, "preview_impact", json!({})).unwrap();
    assert_eq!(head_preview["full_ref"], json!("refs/heads/feat/radar"));

    let main_preview = invoke_ipc(&webview, "preview_impact", json!({ "base": "main" })).unwrap();
    assert_eq!(main_preview["full_ref"], json!("refs/heads/main"));

    let remote_preview =
        invoke_ipc(&webview, "preview_impact", json!({ "base": "origin/main" })).unwrap();
    assert_eq!(remote_preview["full_ref"], json!("refs/remotes/origin/main"));

    // Raw commit SHA has no symbolic full_ref
    let sha_preview =
        invoke_ipc(&webview, "preview_impact", json!({ "base": commit_sha })).unwrap();
    assert!(sha_preview.get("full_ref").is_none());

    // Non-Git folder returns an empty ref list
    let non_git = create_temp_project(false);
    invoke_ipc(&webview, "open_project", json!({ "path": non_git.path() })).unwrap();
    let non_git_refs: Vec<String> = serde_json::from_value(
        invoke_ipc(&webview, "list_git_refs", json!({})).expect("list_git_refs on non-git"),
    )
    .unwrap();
    assert!(non_git_refs.is_empty());
}

#[test]
fn snapshot_discovers_actual_layout_files_including_yml_and_custom_stems() {
    let tmp = create_temp_project(true);
    let views_dir = tmp.path().join(".arction/views");
    fs::create_dir_all(&views_dir).unwrap();
    fs::write(
        views_dir.join("power.layout.yml"),
        "nodes:\n  rail-12v-main:\n    x: 40\n    y: 80\n",
    )
    .unwrap();
    fs::write(
        views_dir.join("custom-logical.layout.yaml"),
        "view: logical\nnodes:\n  fn-perception:\n    x: 110\n    y: 220\n",
    )
    .unwrap();

    let (_app, webview) = build_test_app(None);
    let snap: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(&webview, "open_project", json!({ "path": tmp.path() })).unwrap(),
    )
    .unwrap();

    assert_eq!(
        snap.layout_files.get("power").map(String::as_str),
        Some(".arction/views/power.layout.yml")
    );
    assert_eq!(
        snap.layout_files.get("logical").map(String::as_str),
        Some(".arction/views/custom-logical.layout.yaml")
    );

    // Opening and saving the discovered custom-stemmed layout file succeeds without file-not-found
    let read = invoke_ipc(
        &webview,
        "read_project_file",
        json!({ "relPath": ".arction/views/custom-logical.layout.yaml" }),
    )
    .expect("read custom-stemmed layout file");
    let updated_content = read["content"]
        .as_str()
        .unwrap()
        .replace("x: 110", "x: 155");
    let written = invoke_ipc(
        &webview,
        "write_project_file",
        json!({ "expectedContent": read["content"],
            "relPath": ".arction/views/custom-logical.layout.yaml",
            "content": updated_content
        }),
    )
    .expect("write custom-stemmed layout file");
    let after_snap: DesktopProjectSnapshot =
        serde_json::from_value(written["snapshot"].clone()).unwrap();
    assert_eq!(
        after_snap.bundle.layouts["logical"].nodes["fn-perception"].x,
        155.0
    );
    assert_eq!(
        after_snap.layout_files.get("logical").map(String::as_str),
        Some(".arction/views/custom-logical.layout.yaml")
    );

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn write_project_file_validates_manifest_and_layouts_before_committing_atomically() {
    let tmp = create_temp_project(true);
    let views_dir = tmp.path().join(".arction/views");
    fs::create_dir_all(&views_dir).unwrap();
    let layout_path = views_dir.join("logical.layout.yaml");
    let original_layout = "view: logical\nnodes:\n  fn-perception:\n    x: 10\n    y: 20\n";
    fs::write(&layout_path, original_layout).unwrap();

    let manifest_path = tmp.path().join("arction.yaml");
    let original_manifest = fs::read_to_string(&manifest_path).unwrap();

    #[cfg(unix)]
    let (manifest_ino, layout_ino) = {
        use std::os::unix::fs::MetadataExt;
        (
            fs::metadata(&manifest_path).unwrap().ino(),
            fs::metadata(&layout_path).unwrap().ino(),
        )
    };

    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({ "path": tmp.path() })).unwrap();

    // 1) Invalid manifest (unsupported schema_version) must be rejected BEFORE touching disk
    let bad_manifest_err: DesktopCommandError = serde_json::from_value(
        invoke_ipc(
            &webview,
            "write_project_file",
            json!({ "expectedContent": original_manifest, "relPath": "arction.yaml", "content": "schema_version: 99\n" }),
        )
        .expect_err("invalid manifest must be rejected"),
    )
    .unwrap();
    assert_eq!(bad_manifest_err.code, DesktopErrorCode::ProjectLoadFailed);
    assert_eq!(fs::read_to_string(&manifest_path).unwrap(), original_manifest);

    // 2) Invalid layout file (negative width / unknown field) must be rejected BEFORE touching disk
    let bad_layout_err: DesktopCommandError = serde_json::from_value(
        invoke_ipc(
            &webview,
            "write_project_file",
            json!({ "expectedContent": original_layout,
                "relPath": ".arction/views/logical.layout.yaml",
                "content": "view: logical\nnodes:\n  fn-perception:\n    x: 10\n    y: 20\n    width: -1\n"
            }),
        )
        .expect_err("invalid layout must be rejected"),
    )
    .unwrap();
    assert_eq!(bad_layout_err.code, DesktopErrorCode::LayoutError);
    assert_eq!(fs::read_to_string(&layout_path).unwrap(), original_layout);

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(
            fs::metadata(&manifest_path).unwrap().ino(),
            manifest_ino,
            "rejected manifest write must not rewrite arction.yaml on disk"
        );
        assert_eq!(
            fs::metadata(&layout_path).unwrap().ino(),
            layout_ino,
            "rejected layout write must not rewrite logical.layout.yaml on disk"
        );
    }

    // 3) Valid write replaces file atomically (new inode, no leftover .tmp files)
    invoke_ipc(
        &webview,
        "write_project_file",
        json!({ "expectedContent": original_layout,
            "relPath": ".arction/views/logical.layout.yaml",
            "content": "view: logical\nnodes:\n  fn-perception:\n    x: 33\n    y: 44\n"
        }),
    )
    .expect("valid layout write must succeed");

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_ne!(
            fs::metadata(&layout_path).unwrap().ino(),
            layout_ino,
            "valid write_project_file must atomically replace via temp file + rename"
        );
    }

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn git_status_scopes_modified_file_count_to_nested_architecture_project_dir() {
    let repo_root = TempDir::new().expect("parent repo temp dir");
    let nested_project = repo_root.path().join("nested-arch");
    copy_dir_recursive(&fixture_minimal_project(), &nested_project);
    fs::write(repo_root.path().join("README.md"), "# Monorepo root\n").unwrap();
    fs::create_dir_all(repo_root.path().join("other-service")).unwrap();
    fs::write(repo_root.path().join("other-service/app.txt"), "v1\n").unwrap();

    run_git(repo_root.path(), &["init", "-b", "main"]);
    run_git(
        repo_root.path(),
        &["config", "user.email", "architect@example.com"],
    );
    run_git(
        repo_root.path(),
        &["config", "user.name", "E/E Architect"],
    );
    run_git(repo_root.path(), &["add", "."]);
    run_git(repo_root.path(), &["commit", "-m", "Initial monorepo baseline"]);

    // Modify files OUTSIDE the opened Architecture Project directory
    fs::write(repo_root.path().join("README.md"), "# Modified root\n").unwrap();
    fs::write(repo_root.path().join("other-service/app.txt"), "v2\n").unwrap();
    fs::write(repo_root.path().join("untracked-outside.txt"), "noise\n").unwrap();

    let (_app, webview) = build_test_app(None);
    let snap: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(&webview, "open_project", json!({ "path": nested_project })).unwrap(),
    )
    .unwrap();
    assert!(snap.git_status.is_git_repo);
    assert_eq!(snap.git_status.branch.as_deref(), Some("main"));
    assert_eq!(
        snap.git_status.modified_files, 0,
        "unrelated edits outside nested project must not inflate modified_files"
    );

    // Modifying one file INSIDE the nested project reports exactly 1 modified file
    let nested_adas = nested_project.join("logical/adas.yaml");
    let adas_content = fs::read_to_string(&nested_adas).unwrap();
    fs::write(&nested_adas, format!("{adas_content}\n# nested edit\n")).unwrap();

    let status: GitStatus = serde_json::from_value(
        invoke_ipc(&webview, "get_git_status", json!({ "path": null })).unwrap(),
    )
    .unwrap();
    assert_eq!(status.modified_files, 1);

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn preview_and_init_project_ipc_scaffolds_opens_watches_and_never_runs_git_init() {
    let parent = TempDir::new().expect("parent temp dir");
    let target = parent.path().join("new-vehicle-ee");

    let (app, webview) = build_test_app(None);
    let (tx, rx) = mpsc::channel::<DesktopReloadEvent>();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        if let Ok(parsed) = serde_json::from_str::<DesktopReloadEvent>(event.payload()) {
            let _ = tx.send(parsed);
        }
    });

    let request = json!({
        "target_dir": target.to_string_lossy(),
        "template": "minimal",
        "project_id": "demo-ev-2027",
        "project_name": "Demo EV 2027",
        "description": "Offline initialized starter architecture",
        "companion_files": {
            "schemas": true,
            "codeowners": true,
            "workflows": false,
            "gitignore": true
        }
    });

    // 1) preview_init_project returns planned files & validation status without writing to disk
    let preview_raw = invoke_ipc(&webview, "preview_init_project", json!({ "request": request }))
        .expect("preview_init_project should succeed");
    assert_eq!(preview_raw["can_create"], json!(true));
    assert_eq!(preview_raw["status"], json!("warning"));
    assert_eq!(preview_raw["conflicts"], json!([]));
    let planned = preview_raw["planned_files"]
        .as_array()
        .expect("planned_files array");
    assert!(planned.iter().any(|p| p == "arction.yaml"));
    assert!(planned.iter().any(|p| p == ".vscode/settings.json"));
    assert!(planned.iter().any(|p| p == ".github/CODEOWNERS"));
    assert!(planned.iter().any(|p| p == ".gitignore"));
    assert!(!target.exists(), "preview must not create target directory on disk");

    // 2) init_project creates files, opens project, activates live watcher, and runs zero git init
    let init_raw = invoke_ipc(&webview, "init_project", json!({ "request": request }))
        .expect("init_project should succeed");
    assert_eq!(init_raw["outcome"]["status"], json!("warning"));
    assert!(target.join("arction.yaml").exists());
    assert!(
        !target.join(".git").exists(),
        "init_project must perform zero Git write operations (no git init)"
    );

    let snapshot: DesktopProjectSnapshot =
        serde_json::from_value(init_raw["snapshot"].clone()).expect("valid snapshot");
    assert_eq!(snapshot.bundle.project.id, "demo-ev-2027");
    assert_eq!(snapshot.bundle.project.name, "Demo EV 2027");
    assert_eq!(snapshot.bundle.status, CheckStatus::Warning);
    assert_eq!(snapshot.bundle.problems[0].code, "unattached_network");
    assert!(!snapshot.git_status.is_git_repo);

    // 3) Live watcher is active on the newly initialized project
    let functions_path = target.join("logical/functions.yaml");
    let orig = fs::read_to_string(&functions_path).unwrap();
    fs::write(
        &functions_path,
        orig.replace("Vehicle Control", "Vehicle Control Live"),
    )
    .unwrap();

    let reloaded = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(
            ev,
            DesktopReloadEvent::Reloaded { snapshot, .. }
                if snapshot.bundle.model.functions.iter().any(|f| f.item.name == "Vehicle Control Live")
        )
    });
    assert!(matches!(reloaded, DesktopReloadEvent::Reloaded { .. }));

    // 4) Re-previewing or re-initializing the same directory detects arction.yaml conflict
    let conflict_preview =
        invoke_ipc(&webview, "preview_init_project", json!({ "request": request }))
            .expect("preview with conflicts returns preview payload");
    assert_eq!(conflict_preview["can_create"], json!(false));
    assert!(conflict_preview["conflicts"]
        .as_array()
        .is_some_and(|c| c.iter().any(|item| item["path"] == "arction.yaml")));

    let conflict_err: DesktopCommandError = serde_json::from_value(
        invoke_ipc(&webview, "init_project", json!({ "request": request }))
            .expect_err("init_project must reject existing arction.yaml conflict"),
    )
    .expect("structured DesktopCommandError");
    assert_eq!(conflict_err.code, DesktopErrorCode::InitProjectFailed);
    assert!(conflict_err.message.contains("arction.yaml"));

    // Previously active project remains open after failed init_project
    let still_open: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(&webview, "reload_project", json!({})).expect("active project stays open"),
    )
    .unwrap();
    assert_eq!(still_open.bundle.project.id, "demo-ev-2027");

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn init_blank_project_and_author_all_four_layers_via_create_entity_ipc() {
    let parent = TempDir::new().expect("parent temp dir");
    let target = parent.path().join("blank-ee");
    fs::create_dir_all(&target).unwrap();
    run_git(&target, &["init", "-b", "main"]);
    run_git(&target, &["config", "user.email", "architect@example.com"]);
    run_git(&target, &["config", "user.name", "E/E Architect"]);
    fs::write(target.join("README.md"), "# Blank Vehicle Repo\n").unwrap();
    run_git(&target, &["add", "README.md"]);
    run_git(&target, &["commit", "-m", "Initial README"]);

    let (_app, webview) = build_test_app(None);

    let init_raw = invoke_ipc(
        &webview,
        "init_project",
        json!({
            "request": {
                "target_dir": target.to_string_lossy(),
                "template": "blank",
                "project_id": "blank-ev",
                "project_name": "Blank EV",
                "companion_files": {
                    "schemas": true,
                    "codeowners": true,
                    "workflows": false,
                    "gitignore": false
                }
            }
        }),
    )
    .expect("init blank project inside pre-existing git repo should succeed");

    let snap: DesktopProjectSnapshot = serde_json::from_value(init_raw["snapshot"].clone()).unwrap();
    assert!(snap.git_status.is_git_repo);
    assert_eq!(snap.git_status.branch.as_deref(), Some("main"));
    assert_eq!(snap.bundle.model.nodes.len(), 0);
    assert_eq!(snap.bundle.model.functions.len(), 0);

    // Author all 4 layers using create_entity IPC (Team, Domain, Node, Network, Link, PowerRail, PowerChannel, LogicalFunction, Interface, FunctionAllocation)
    let creations: [(&str, serde_json::Value); 11] = [
        ("team", json!({ "id": "team-adas", "name": "ADAS Team", "github_team": "@org/adas" })),
        ("domain", json!({ "id": "domain-adas", "name": "ADAS", "default_owner": "team-adas" })),
        ("node", json!({
            "id": "node-hpc",
            "name": "Central HPC",
            "kind": "ecu",
            "domain": "domain-adas",
            "voltage_v": 12.0,
            "power_draw": { "normal": { "power_w": 30.0 } },
            "compute_capacity": { "cpu_cores": 8.0, "ram_mb": 8192.0 }
        })),
        ("node", json!({
            "id": "node-radar",
            "name": "Front Radar",
            "kind": "sensor",
            "domain": "domain-adas",
            "voltage_v": 12.0,
            "power_draw": { "normal": { "power_w": 6.0 } },
            "compute_capacity": { "cpu_cores": 2.0, "ram_mb": 512.0 }
        })),
        ("network", json!({
            "id": "net-eth",
            "name": "Ethernet Backbone",
            "technology": "ethernet",
            "max_bandwidth_mbps": 1000.0,
            "domain": "domain-adas"
        })),
        ("link", json!({
            "id": "link-radar-hpc",
            "name": "Radar to HPC",
            "from_node": "node-radar",
            "to_node": "node-hpc",
            "network": "net-eth",
            "max_bandwidth_mbps": 100.0,
            "domain": "domain-adas"
        })),
        ("power_rail", json!({
            "id": "rail-12v",
            "name": "12V Primary Rail",
            "voltage_v": 12.0,
            "max_current_a": 100.0,
            "domain": "domain-adas"
        })),
        ("power_channel", json!({
            "id": "ch-adas",
            "name": "ADAS Power Feed",
            "source": "rail-12v",
            "targets": ["node-hpc", "node-radar"],
            "max_current_a": 20.0,
            "domain": "domain-adas"
        })),
        ("logical_function", json!({
            "id": "fn-perception",
            "name": "Perception",
            "domain": "domain-adas",
            "compute_demand": { "cpu_cores": 2.0, "ram_mb": 1024.0 }
        })),
        ("logical_function", json!({
            "id": "fn-radar-drv",
            "name": "Radar Driver",
            "domain": "domain-adas",
            "compute_demand": { "cpu_cores": 0.5, "ram_mb": 128.0 }
        })),
        ("interface", json!({
            "id": "if-tracks",
            "name": "Radar Tracks",
            "kind": "service",
            "producer": "fn-radar-drv",
            "consumers": ["fn-perception"],
            "avg_mbps": 10.0,
            "peak_mbps": 20.0,
            "domain": "domain-adas"
        })),
    ];

    for (kind, data) in creations {
        invoke_ipc(&webview, "create_entity", json!({ "kind": kind, "data": data }))
            .unwrap_or_else(|err| panic!("create_entity({kind}) failed: {err}"));
    }

    invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "function_allocation",
            "data": { "id": "alloc-perception", "function": "fn-perception", "node": "node-hpc", "domain": "domain-adas" }
        }),
    )
    .expect("allocate fn-perception");
    let final_res = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "function_allocation",
            "data": { "id": "alloc-radar", "function": "fn-radar-drv", "node": "node-radar", "domain": "domain-adas" }
        }),
    )
    .expect("allocate fn-radar-drv");

    let final_snap: DesktopProjectSnapshot =
        serde_json::from_value(final_res["snapshot"].clone()).unwrap();
    // Moving the producer across Nodes requires a ServiceBinding in a new v2 project.
    assert_eq!(final_snap.bundle.status, CheckStatus::Error);
    assert_eq!(final_snap.bundle.summary.errors, 1);
    assert_eq!(final_snap.bundle.problems[0].code, "unpacked_interface");
    assert_eq!(final_snap.bundle.model.nodes.len(), 2);
    assert_eq!(final_snap.bundle.model.functions.len(), 2);
    assert_eq!(final_snap.bundle.model.interfaces.len(), 1);
    assert_eq!(final_snap.bundle.model.function_allocations.len(), 2);

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn set_node_compute_partitions_ipc_adds_edits_removes_with_comment_preservation_and_validation() {
    let tmp = create_temp_project(true);
    let nodes_path = tmp.path().join("physical/nodes/compute.yaml");
    let commented_nodes = [
        "# Compute hardware inventory (must remain intact)",
        "nodes:",
        "  - id: node-ccu",
        "    name: Central Compute Unit",
        "    kind: ecu",
        "    domain: domain-platform",
        "    voltage_v: 12.0",
        "    power_draw:",
        "      normal:",
        "        power_w: 60.0",
        "    # Existing partitions block",
        "    partitions:",
        "      # Primary Linux SoC",
        "      - id: part-soc",
        "        name: Application SoC",
        "        compute_capacity:",
        "          cpu_cores: 8",
        "  - id: node-ecu-blank",
        "    name: Zone ECU",
        "    kind: ecu",
        "    domain: domain-platform",
        "",
    ]
    .join("\n");
    fs::write(&nodes_path, &commented_nodes).unwrap();

    let (_app, webview) = build_test_app(None);
    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .expect("open_project should succeed");

    // 1) Add a second ComputePartition to node-ccu and edit part-soc while preserving comments
    let add_res = invoke_ipc(
        &webview,
        "set_node_compute_partitions",
        json!({
            "nodeId": "node-ccu",
            "partitions": [
                {
                    "id": "part-soc",
                    "name": "Application SoC",
                    "compute_capacity": { "cpu_cores": 12.0, "ram_mb": 16384.0 },
                    "description": "High-performance ADAS SoC"
                },
                {
                    "id": "part-safety-mcu",
                    "name": "Safety MCU",
                    "compute_capacity": { "cpu_cores": 4.0, "ram_mb": 64.0, "flash_mb": 32.0, "npu_tops": 0.0 },
                    "description": "ASIL-D lockstep island"
                }
            ]
        }),
    )
    .expect("set_node_compute_partitions should add and edit partitions");

    let snap_after_add: DesktopProjectSnapshot =
        serde_json::from_value(add_res["snapshot"].clone()).unwrap();
    let ccu = snap_after_add
        .bundle
        .model
        .nodes
        .iter()
        .find(|n| n.item.id == "node-ccu")
        .unwrap();
    assert_eq!(ccu.item.partitions.len(), 2);
    assert_eq!(ccu.item.partitions[1].id, "part-safety-mcu");
    assert!(
        snap_after_add.bundle.budgets.compute.nodes["node-ccu"]
            .partitions
            .contains_key("part-safety-mcu"),
        "Compute Budget should recalculate immediately for newly added partition"
    );

    let yaml_after_add = fs::read_to_string(&nodes_path).unwrap();
    assert!(yaml_after_add.contains("# Compute hardware inventory (must remain intact)"));
    assert!(yaml_after_add.contains("# Existing partitions block"));
    assert!(yaml_after_add.contains("# Primary Linux SoC"));
    assert!(yaml_after_add.contains("id: part-safety-mcu"));

    // 2) Add a partition to a Node that previously had ZERO partitions (blank/minimal project case)
    let first_part_res = invoke_ipc(
        &webview,
        "set_node_compute_partitions",
        json!({
            "nodeId": "node-ecu-blank",
            "partitions": [
                {
                    "id": "part-zone-mcu",
                    "name": "Zone MCU Core",
                    "compute_capacity": { "cpu_cores": 2.0, "flash_mb": 16.0 }
                }
            ]
        }),
    )
    .expect("adding first partition to a partitionless node should succeed");
    let snap_first: DesktopProjectSnapshot =
        serde_json::from_value(first_part_res["snapshot"].clone()).unwrap();
    assert_eq!(
        snap_first
            .bundle
            .model
            .nodes
            .iter()
            .find(|n| n.item.id == "node-ecu-blank")
            .unwrap()
            .item
            .partitions
            .len(),
        1
    );

    // 3) Reject duplicate partition ID across nodes and within the same node
    let cross_node_dup = invoke_ipc(
        &webview,
        "set_node_compute_partitions",
        json!({
            "nodeId": "node-ecu-blank",
            "partitions": [
                { "id": "part-soc", "name": "Colliding Partition" }
            ]
        }),
    )
    .expect_err("colliding partition ID from another node must be rejected");
    let dup_err: DesktopCommandError = serde_json::from_value(cross_node_dup).unwrap();
    assert_eq!(dup_err.code, DesktopErrorCode::MutationError);

    let intra_node_dup = invoke_ipc(
        &webview,
        "set_node_compute_partitions",
        json!({
            "nodeId": "node-ecu-blank",
            "partitions": [
                { "id": "part-dup", "name": "First" },
                { "id": "part-dup", "name": "Second" }
            ]
        }),
    )
    .expect_err("duplicate partition IDs in same submission must be rejected");
    assert_eq!(
        serde_json::from_value::<DesktopCommandError>(intra_node_dup)
            .unwrap()
            .code,
        DesktopErrorCode::MutationError
    );

    // 4) Remove a partition (and remove all partitions from node-ecu-blank) while preserving comments
    let remove_res = invoke_ipc(
        &webview,
        "set_node_compute_partitions",
        json!({
            "nodeId": "node-ccu",
            "partitions": [
                {
                    "id": "part-soc",
                    "name": "Application SoC",
                    "compute_capacity": { "cpu_cores": 12.0, "ram_mb": 16384.0 },
                    "description": "High-performance ADAS SoC"
                }
            ]
        }),
    )
    .expect("removing part-safety-mcu should succeed");
    let snap_after_rm: DesktopProjectSnapshot =
        serde_json::from_value(remove_res["snapshot"].clone()).unwrap();
    assert!(
        !snap_after_rm.bundle.budgets.compute.nodes["node-ccu"]
            .partitions
            .contains_key("part-safety-mcu")
    );

    let clear_res = invoke_ipc(
        &webview,
        "set_node_compute_partitions",
        json!({
            "nodeId": "node-ecu-blank",
            "partitions": []
        }),
    )
    .expect("clearing all partitions on node-ecu-blank should succeed");
    let snap_cleared: DesktopProjectSnapshot =
        serde_json::from_value(clear_res["snapshot"].clone()).unwrap();
    assert!(snap_cleared
        .bundle
        .model
        .nodes
        .iter()
        .find(|n| n.item.id == "node-ecu-blank")
        .unwrap()
        .item
        .partitions
        .is_empty());

    let final_yaml = fs::read_to_string(&nodes_path).unwrap();
    assert!(final_yaml.contains("# Compute hardware inventory (must remain intact)"));
    assert!(final_yaml.contains("# Primary Linux SoC"));
    assert!(!final_yaml.contains("part-safety-mcu"));
    assert!(!final_yaml.contains("part-zone-mcu"));

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn interface_route_create_delete_resolves_ambiguous_network_path_and_top_level_delete_preserves_comments() {
    let tmp = create_temp_project(true);

    // Introduce a second node and two equal-length links so cross-node routing is ambiguous
    let nodes_path = tmp.path().join("physical/nodes/compute.yaml");
    let orig_nodes = fs::read_to_string(&nodes_path)
        .unwrap()
        .replace("\r\n", "\n");
    fs::write(
        &nodes_path,
        format!(
            "{orig_nodes}\n  - id: node-ecu-b\n    name: Secondary ECU\n    kind: ecu\n    domain: domain-platform\n"
        ),
    )
    .unwrap();

    let net_path = tmp.path().join("physical/networks/backbone.yaml");
    fs::write(
        &net_path,
        [
            "# Backbone communication topology",
            "networks:",
            "  - id: net-eth-backbone",
            "    name: Ethernet Backbone",
            "    technology: ethernet",
            "    max_bandwidth_mbps: 1000",
            "    domain: domain-platform",
            "links:",
            "  - id: link-path-a",
            "    name: Primary Link A",
            "    from_node: node-ccu",
            "    to_node: node-ecu-b",
            "    max_bandwidth_mbps: 1000",
            "    domain: domain-platform",
            "  - id: link-path-b",
            "    name: Redundant Link B",
            "    from_node: node-ccu",
            "    to_node: node-ecu-b",
            "    max_bandwidth_mbps: 1000",
            "    domain: domain-platform",
            "",
        ]
        .join("\n"),
    )
    .unwrap();

    // Move fn-planning to node-ecu-b so if-object-list crosses node-ccu -> node-ecu-b via ambiguous paths
    let alloc_path = tmp.path().join("allocations/compute.yaml");
    let alloc_orig = fs::read_to_string(&alloc_path)
        .unwrap()
        .replace("\r\n", "\n");
    let alloc_updated = format!(
        "# Allocation baseline comment\n{}",
        alloc_orig.replace(
            "id: alloc-planning\n    function: fn-planning\n    node: node-ccu\n    partition: part-soc",
            "id: alloc-planning\n    function: fn-planning\n    node: node-ecu-b",
        )
    );
    assert!(
        alloc_updated.contains("node: node-ecu-b"),
        "fixture allocation update did not match: {alloc_updated}"
    );
    fs::write(&alloc_path, alloc_updated).unwrap();

    let (_app, webview) = build_test_app(None);
    let initial_snap: DesktopProjectSnapshot = serde_json::from_value(
        invoke_ipc(
            &webview,
            "open_project",
            json!({ "path": tmp.path().to_string_lossy() }),
        )
        .unwrap(),
    )
    .unwrap();
    assert!(
        initial_snap
            .bundle
            .problems
            .iter()
            .any(|d| d.code == "ambiguous_network_path"),
        "expected ambiguous_network_path before adding InterfaceRoute, got {:?}",
        initial_snap.bundle.problems
    );

    // 1) Create an explicit InterfaceRoute via IPC to resolve ambiguous_network_path
    let route_res = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "interface_route",
            "data": {
                "id": "route-object-list",
                "interface": "if-object-list",
                "path": ["link-path-a"],
                "domain": "domain-adas"
            }
        }),
    )
    .expect("create_entity(interface_route) should succeed");
    let snap_routed: DesktopProjectSnapshot =
        serde_json::from_value(route_res["snapshot"].clone()).unwrap();
    assert!(
        !snap_routed
            .bundle
            .problems
            .iter()
            .any(|d| d.code == "ambiguous_network_path"),
        "explicit InterfaceRoute must resolve ambiguous_network_path"
    );
    assert!(fs::read_to_string(&alloc_path)
        .unwrap()
        .contains("# Allocation baseline comment"));

    // 2) Delete the InterfaceRoute via delete_entity -> ambiguous_network_path returns, comments intact
    let del_route_res = invoke_ipc(
        &webview,
        "delete_entity",
        json!({ "entityId": "route-object-list" }),
    )
    .expect("delete_entity(interface_route) should succeed");
    let snap_unrouted: DesktopProjectSnapshot =
        serde_json::from_value(del_route_res["snapshot"].clone()).unwrap();
    assert!(snap_unrouted
        .bundle
        .problems
        .iter()
        .any(|d| d.code == "ambiguous_network_path"));
    assert!(fs::read_to_string(&alloc_path)
        .unwrap()
        .contains("# Allocation baseline comment"));

    // 3) Delete all 6 top-level entity kinds (Node, Network, PowerRail, LogicalFunction, Domain, Team)
    for entity_id in [
        "node-ecu-b",
        "net-eth-backbone",
        "rail-12v-main",
        "fn-planning",
        "domain-adas",
        "team-adas",
    ] {
        invoke_ipc(&webview, "delete_entity", json!({ "entityId": entity_id }))
            .unwrap_or_else(|err| panic!("delete_entity({entity_id}) failed: {err}"));
    }

    assert!(fs::read_to_string(&net_path)
        .unwrap()
        .contains("# Backbone communication topology"));

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn patch_entity_fields_updates_multiple_power_modes_in_one_save_with_comment_preservation() {
    let tmp = create_temp_project(true);
    let nodes_path = tmp.path().join("physical/nodes/compute.yaml");
    let orig_nodes = [
        "# Multi-mode node fixture",
        "nodes:",
        "  - id: node-ccu",
        "    name: Central Compute Unit",
        "    kind: ecu",
        "    domain: domain-platform",
        "    voltage_v: 12.0",
        "    # Electrical profile comment",
        "    power_draw:",
        "      normal:",
        "        power_w: 60.0",
        "    partitions:",
        "      - id: part-soc",
        "        name: Application SoC",
        "",
    ]
    .join("\n");
    fs::write(&nodes_path, &orig_nodes).unwrap();

    let power_path = tmp.path().join("physical/power/rails.yaml");
    let orig_power = [
        "# Power rail comment",
        "power_rails:",
        "  - id: rail-12v-main",
        "    name: 12V Main Rail",
        "    voltage_v: 12.0",
        "    max_current_a: 100.0",
        "    domain: domain-platform",
        "power_channels:",
        "  - id: ch-ccu-main",
        "    name: CCU Main Feed",
        "    source: rail-12v-main",
        "    targets:",
        "      - node-ccu",
        "    max_current_a: 25.0",
        "    domain: domain-platform",
        "",
    ]
    .join("\n");
    fs::write(&power_path, &orig_power).unwrap();

    let (_app, webview) = build_test_app(None);
    invoke_ipc(
        &webview,
        "open_project",
        json!({ "path": tmp.path().to_string_lossy() }),
    )
    .unwrap();

    // Update sleep, standby, normal (switch W->A), and peak in ONE patch_entity_fields call
    let node_res = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "node-ccu",
            "patches": [
                { "path": ["power_draw", "sleep", "current_a"], "op": "set", "value": 0.02 },
                { "path": ["power_draw", "standby", "power_w"], "op": "set", "value": 8.5 },
                { "path": ["power_draw", "normal", "current_a"], "op": "set", "value": 5.0 },
                { "path": ["power_draw", "peak", "power_w"], "op": "set", "value": 95.0 },
                { "path": ["power_draw", "normal", "power_w"], "op": "remove" }
            ]
        }),
    )
    .expect("multi-mode node power_draw patch should succeed");
    let snap_node: DesktopProjectSnapshot =
        serde_json::from_value(node_res["snapshot"].clone()).unwrap();
    let ccu = snap_node
        .bundle
        .model
        .nodes
        .iter()
        .find(|n| n.item.id == "node-ccu")
        .unwrap();
    assert_eq!(ccu.item.power_draw["sleep"].current_a, Some(0.02));
    assert_eq!(ccu.item.power_draw["standby"].power_w, Some(8.5));
    assert_eq!(ccu.item.power_draw["normal"].current_a, Some(5.0));
    assert_eq!(ccu.item.power_draw["normal"].power_w, None);
    assert_eq!(ccu.item.power_draw["peak"].power_w, Some(95.0));
    let updated_nodes = fs::read_to_string(&nodes_path).unwrap();
    assert!(updated_nodes.contains("# Multi-mode node fixture"));
    assert!(updated_nodes.contains("# Electrical profile comment"));

    // Update multiple mode_limits on PowerRail in ONE save
    let rail_res = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "rail-12v-main",
            "patches": [
                { "path": ["mode_limits", "sleep", "max_current_a"], "op": "set", "value": 0.5 },
                { "path": ["mode_limits", "peak", "max_power_w"], "op": "set", "value": 1500.0 }
            ]
        }),
    )
    .expect("multi-mode rail mode_limits patch should succeed");
    let snap_rail: DesktopProjectSnapshot =
        serde_json::from_value(rail_res["snapshot"].clone()).unwrap();
    let rail = snap_rail
        .bundle
        .model
        .power_rails
        .iter()
        .find(|r| r.item.id == "rail-12v-main")
        .unwrap();
    assert_eq!(rail.item.mode_limits["sleep"].max_current_a, Some(0.5));
    assert_eq!(rail.item.mode_limits["peak"].max_power_w, Some(1500.0));
    assert!(fs::read_to_string(&power_path)
        .unwrap()
        .contains("# Power rail comment"));

    // Update multiple mode_limits on PowerChannel in ONE save
    let ch_res = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "ch-ccu-main",
            "patches": [
                { "path": ["mode_limits", "sleep", "max_current_a"], "op": "set", "value": 0.2 },
                { "path": ["mode_limits", "peak", "max_power_w"], "op": "set", "value": 300.0 }
            ]
        }),
    )
    .expect("multi-mode power channel mode_limits patch should succeed");
    let snap_ch: DesktopProjectSnapshot =
        serde_json::from_value(ch_res["snapshot"].clone()).unwrap();
    let ch = snap_ch
        .bundle
        .model
        .power_channels
        .iter()
        .find(|c| c.item.id == "ch-ccu-main")
        .unwrap();
    assert_eq!(ch.item.mode_limits["sleep"].max_current_a, Some(0.2));
    assert_eq!(ch.item.mode_limits["peak"].max_power_w, Some(300.0));
    assert!(fs::read_to_string(&power_path)
        .unwrap()
        .contains("# Power rail comment"));

    // update_compute_partition enforces the same name/capacity validation as set_node_compute_partitions
    let empty_name_err = invoke_ipc(
        &webview,
        "update_compute_partition",
        json!({
            "nodeId": "node-ccu",
            "partition": {
                "id": "part-soc",
                "name": "   ",
                "compute_capacity": { "cpu_cores": 8.0 }
            }
        }),
    )
    .expect_err("update_compute_partition should reject blank partition name");
    assert!(
        empty_name_err.to_string().contains("name"),
        "expected blank name error, got: {empty_name_err}"
    );

    let neg_cap_err = invoke_ipc(
        &webview,
        "update_compute_partition",
        json!({
            "nodeId": "node-ccu",
            "partition": {
                "id": "part-soc",
                "name": "Application SoC",
                "compute_capacity": { "cpu_cores": -2.0 }
            }
        }),
    )
    .expect_err("update_compute_partition should reject negative capacity");
    assert!(
        neg_cap_err.to_string().contains("cpu_cores"),
        "expected negative cpu_cores error, got: {neg_cap_err}"
    );

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn codeowners_drift_and_sync_follow_saved_owners_without_git_writes() {
    let tmp = create_temp_project(true);
    let project = tmp.path();
    let target = project.join(".github/CODEOWNERS");
    let (_app, webview) = build_test_app(None);
    let sync = || invoke_ipc(&webview, "sync_codeowners", json!({}));
    assert!(sync().is_err());
    let opened = invoke_ipc(&webview, "open_project", json!({"path": project})).unwrap();
    assert_eq!(opened["codeowners"]["status"], "drift");
    assert!(!target.exists());
    let index = fs::read(project.join(".git/index")).unwrap();
    assert_eq!(sync().unwrap()["codeowners"]["status"], "current");
    assert!(fs::read_to_string(&target).unwrap().contains("@auto-ee-arch/adas"));
    let teams = project.join("teams.yaml");
    fs::write(&teams, fs::read_to_string(&teams).unwrap().replace("/adas", "/vision")).unwrap();
    let reloaded = invoke_ipc(&webview, "reload_project", json!({})).unwrap();
    assert_eq!(reloaded["codeowners"]["status"], "drift");
    assert_eq!(sync().unwrap()["codeowners"]["status"], "current");
    assert!(fs::read_to_string(target).unwrap().contains("@auto-ee-arch/vision"));
    assert_eq!(index, fs::read(project.join(".git/index")).unwrap());
}

#[cfg(unix)]
#[test]
fn codeowners_sync_rejects_redirected_github_directory() {
    let tmp = create_temp_project(false);
    let outside = TempDir::new().unwrap();
    std::os::unix::fs::symlink(outside.path(), tmp.path().join(".github")).unwrap();
    let (_app, webview) = build_test_app(None);
    let snapshot = invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    assert!(invoke_ipc(&webview, "sync_codeowners", json!({})).is_err());
    assert_eq!(snapshot["codeowners"]["status"], "unavailable");
    assert!(!outside.path().join("CODEOWNERS").exists());
}

#[test]
fn codeowners_external_edits_report_drift_without_manual_reload() {
    let tmp = create_temp_project(false);
    let (app, webview) = build_test_app(None);
    let (tx, rx) = mpsc::channel::<DesktopReloadEvent>();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
    });

    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    invoke_ipc(&webview, "sync_codeowners", json!({})).unwrap();
    fs::write(tmp.path().join(".github/CODEOWNERS"), "# stale").unwrap();
    let event = recv_matching_event(&rx, Duration::from_secs(4), |ev| {
        matches!(ev, DesktopReloadEvent::Reloaded { changed_paths, .. }
            if changed_paths.iter().any(|path| path == ".github/CODEOWNERS"))
    });
    let event = serde_json::to_value(event).unwrap();
    assert_eq!(event["snapshot"]["codeowners"]["status"], "drift");
}

#[test]
fn codeowners_drift_tracks_whole_github_directory_moves() {
    let tmp = create_temp_project(false);
    let github = tmp.path().join(".github");
    let parked = tmp.path().join("parked");
    arction_core::sync_codeowners(tmp.path(), None, false).unwrap();
    let (app, webview) = build_test_app(None);
    let (tx, rx) = mpsc::channel::<DesktopReloadEvent>();
    app.listen(PROJECT_RELOADED_EVENT, move |event| {
        let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
    });
    let opened = invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    assert_eq!(opened["codeowners"]["status"], "current");

    for (from, to, expected) in [(&github, &parked, "drift"), (&parked, &github, "current")] {
        fs::rename(from, to).unwrap();
        recv_matching_event(&rx, Duration::from_secs(4), |ev| {
            matches!(ev, DesktopReloadEvent::Reloaded { snapshot, .. }
                if serde_json::to_value(snapshot).unwrap()["codeowners"]["status"] == expected)
        });
    }
}

#[test]
fn codeowners_invalid_utf8_is_unavailable_and_never_overwritten() {
    let tmp = create_temp_project(false);
    let target = tmp.path().join(".github/CODEOWNERS");
    fs::create_dir(tmp.path().join(".github")).unwrap();
    let original = b"# existing rules\n\xff";
    fs::write(&target, original).unwrap();

    let (_app, webview) = build_test_app(None);
    let opened = invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    assert_eq!(opened["codeowners"]["status"], "unavailable");
    assert!(opened["codeowners"]["message"]
        .as_str()
        .unwrap()
        .contains("CODEOWNERS"));
    assert!(invoke_ipc(&webview, "sync_codeowners", json!({})).is_err());
    assert_eq!(fs::read(target).unwrap(), original);
}

#[test]
fn codeowners_sync_succeeds_when_a_layout_breaks_after_open() {
    let tmp = create_temp_project(false);
    let (_app, webview) = build_test_app(None);
    let opened = invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    let views = tmp.path().join(".arction/views");
    fs::create_dir_all(&views).unwrap();
    fs::write(views.join("logical.layout.yaml"), "nodes: [").unwrap();
    assert!(invoke_ipc(&webview, "reload_project", json!({})).is_err());

    let result = invoke_ipc(&webview, "sync_codeowners", json!({})).unwrap();
    assert_eq!(result["project_path"], opened["project_path"]);
    assert_eq!(result["codeowners"]["status"], "current");
    assert_eq!(result["git_status"], opened["git_status"]);
    assert!(matches!(
        arction_core::sync_codeowners(tmp.path(), None, true).unwrap(),
        arction_core::SyncCodeownersOutcome::UpToDate { .. }
    ));
}

#[test]
fn v2_pdu_crud_refreshes_live_layout_problems() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path":tmp.path()})).unwrap();
    let created = invoke_ipc(
        &webview,
        "create_entity",
        json!({"kind":"pdu","data":{
            "id":"pdu-video","name":"Video","length_kind":"variable","max_length_bytes":1024,
            "mappings":[{"interface":"unknown","byte_order":"big_endian","start_bit":0}]
        }}),
    )
    .unwrap();
    assert_eq!(created["outcome"]["file"], "communication/pdus.yaml");
    assert!(created["snapshot"]["bundle"]["problems"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["code"] == "invalid_signal_mapping"));
    let edited = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({"entityId":"pdu-video","patches":[{"path":["mappings"],"op":"set","value":[]}]}),
    )
    .unwrap();
    assert_eq!(
        edited["snapshot"]["bundle"]["model"]["pdus"][0]["mappings"],
        json!([])
    );
    let deleted = invoke_ipc(&webview, "delete_entity", json!({"entityId":"pdu-video"})).unwrap();
    assert_eq!(deleted["snapshot"]["bundle"]["model"]["pdus"], json!([]));
}

#[test]
fn v2_layout_preview_reports_draft_problems_without_writing() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    let logical = tmp.path().join("logical/adas.yaml");
    let mut contents = fs::read_to_string(&logical).unwrap();
    contents.push_str(
        "  - id: speed
    name: Speed
    kind: signal
    payload_bytes: 2
    rate_hz: 10
    data_elements:
      - {id: value, name: Value, type: uint, length_bits: 8}
      - {id: valid, name: Valid, type: bool, length_bits: 1}
",
    );
    fs::write(logical, contents).unwrap();
    fs::create_dir(tmp.path().join("communication")).unwrap();
    let file = tmp.path().join("communication/status.yaml");
    let source = "pdus:
  - id: status
    name: Status
    length_kind: fixed
    length_bytes: 2
    e2e: {reserved_bits: 4}
    mappings:
      - {element: value, start_bit: 0, byte_order: little_endian}
      - {element: valid, start_bit: 8, byte_order: little_endian}
";
    fs::write(&file, source).unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path":tmp.path()})).unwrap();
    let preview = invoke_ipc(
        &webview,
        "preview_pdu_layout",
        json!({"entityId":"status","mappings":[
            {"element":"value","start_bit":5,"byte_order":"big_endian"}
        ]}),
    )
    .unwrap();
    assert_eq!(preview[0]["code"], "mapping_out_of_bounds");
    assert_eq!(preview[1]["code"], "missing_element_mapping");
    assert_eq!(preview[1]["entity_id"], "valid");
    assert_eq!(fs::read_to_string(file).unwrap(), source);
}

#[test]
fn layout_save_rejects_external_changes_before_the_watcher_reloads() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    fs::create_dir(tmp.path().join("communication")).unwrap();
    let file = tmp.path().join("communication/status.yaml");
    let source = "pdus:
  - id: status
    name: Status
    length_kind: fixed
    length_bytes: 8
    mappings:
      - interface: video
        start_bit: 0
        byte_order: little_endian
";
    fs::write(&file, source).unwrap();
    let (_app, webview) = build_test_app(None);
    let opened = invoke_ipc(&webview, "open_project", json!({"path":tmp.path()})).unwrap();
    let original = &opened["bundle"]["model"]["pdus"][0];
    let request = json!({"entityId":"status","patches":[{"path":["mappings"],"op":"set",
        "expected_pdu":original,
        "value":[{"interface":"video","start_bit":8,"byte_order":"little_endian"}]}]});
    let external = source.replace("little_endian", "big_endian");
    fs::write(&file, &external).unwrap();
    let error = invoke_ipc(&webview, "patch_entity_fields", request.clone()).unwrap_err();
    assert!(error["message"]
        .as_str()
        .unwrap()
        .contains("changed on disk"));
    assert_eq!(fs::read_to_string(&file).unwrap(), external);

    fs::write(&file, source).unwrap();
    invoke_ipc(&webview, "patch_entity_fields", request).unwrap();
    assert_eq!(
        fs::read_to_string(file).unwrap(),
        source.replace("start_bit: 0", "start_bit: 8")
    );
}

#[test]
fn layout_preview_reports_duplicate_elements_from_either_participating_pdu() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    fs::write(
        tmp.path().join("logical/speed.yaml"),
        "interfaces:
  - id: speed
    name: Speed
    kind: signal
    payload_bytes: 1
    rate_hz: 10
    data_elements:
      - {id: reading, name: Reading, type: uint, length_bits: 8}
",
    )
    .unwrap();
    fs::create_dir(tmp.path().join("communication")).unwrap();
    fs::write(
        tmp.path().join("communication/speed.yaml"),
        "pdus:
  - id: first
    name: First
    length_kind: fixed
    length_bytes: 1
    mappings: [{element: reading, start_bit: 0, byte_order: little_endian}]
  - id: second
    name: Second
    length_kind: fixed
    length_bytes: 1
    mappings: [{element: reading, start_bit: 0, byte_order: little_endian}]
",
    )
    .unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path":tmp.path()})).unwrap();
    for id in ["first", "second"] {
        let problems = invoke_ipc(&webview, "preview_pdu_layout", json!({
            "entityId": id, "mappings": [{"element":"reading","start_bit":0,"byte_order":"little_endian"}]
        })).unwrap();
        assert_eq!(
            problems[0]["code"], "duplicate_element_mapping",
            "{id}: {problems}"
        );
        assert_eq!(problems[0]["entity_id"], id);
    }
}

#[test]
fn bus_crud_preserves_slot_comments_and_refreshes_the_bundle() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path":tmp.path()})).unwrap();
    let mut path = tmp.path().to_owned();
    for (kind, data) in [
        (
            "frame",
            json!({"id":"poll-frame","name":"Reading","network":"lin","publisher":"ecu","pdu":"temperature","length_bytes":2,"frame_id":10}),
        ),
        (
            "schedule_table",
            json!({"id":"poll","name":"Cycle","network":"lin","slots":[{"frame":"poll-frame","delay_ms":12}]}),
        ),
    ] {
        let created =
            invoke_ipc(&webview, "create_entity", json!({"kind":kind,"data":data})).unwrap();
        path = tmp
            .path()
            .join(created["outcome"]["file"].as_str().unwrap());
        assert_eq!(
            created["snapshot"]["bundle"]["model"][format!("{kind}s")][0]["id"],
            data["id"]
        );
    }
    let original = fs::read_to_string(&path)
        .unwrap()
        .replace("delay_ms: 12.0", "delay_ms: 12.0 # poll interval");
    assert!(original.contains("# poll interval"), "{original}");
    fs::write(&path, &original).unwrap();
    let edited=invoke_ipc(&webview,"patch_entity_fields",json!({"entityId":"poll","patches":[{"path":["slots"],"op":"set","value":[{"frame":"poll-frame","delay_ms":20}]}]})).unwrap();
    assert_eq!(
        edited["snapshot"]["bundle"]["model"]["schedule_tables"][0]["slots"][0]["delay_ms"],
        20.0
    );
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        original.replace("12.0", "20")
    );
    for (id, key) in [("poll", "schedule_tables"), ("poll-frame", "frames")] {
        let deleted = invoke_ipc(&webview, "delete_entity", json!({"entityId":id})).unwrap();
        assert_eq!(deleted["snapshot"]["bundle"]["model"][key], json!([]));
    }
}

#[test]
fn deleting_first_duplicate_lin_slot_via_ipc_preserves_surviving_comment() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();
    invoke_ipc(
        &webview,
        "create_entity",
        json!({"kind": "frame", "data": {"id": "poll-frame", "name": "Reading", "network": "lin", "publisher": "ecu", "pdu": "temperature", "length_bytes": 2, "frame_id": 10}}),
    )
    .unwrap();
    let created = invoke_ipc(
        &webview,
        "create_entity",
        json!({"kind": "schedule_table", "data": {"id": "poll", "name": "Cycle", "network": "lin", "slots": [{"frame": "poll-frame", "delay_ms": 10}, {"frame": "poll-frame", "delay_ms": 10}]}}),
    )
    .unwrap();
    let path = tmp
        .path()
        .join(created["outcome"]["file"].as_str().unwrap());
    let text = fs::read_to_string(&path).unwrap();
    let (head, tail) = text.split_once("delay_ms: 10.0").unwrap();
    let commented = format!(
        "{head}delay_ms: 10.0 # first slot{}",
        tail.replacen("delay_ms: 10.0", "delay_ms: 10.0 # second slot", 1)
    );
    assert!(
        commented.contains("# first slot") && commented.contains("# second slot"),
        "{commented}"
    );
    fs::write(&path, &commented).unwrap();

    invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "poll",
            "patches": [{
                "path": ["slots"],
                "op": "set",
                "value": [{"frame": "poll-frame", "delay_ms": 10}],
                "mapping_rows": [1]
            }]
        }),
    )
    .unwrap();

    let updated = fs::read_to_string(&path).unwrap();
    assert!(!updated.contains("# first slot"), "{updated}");
    assert!(updated.contains("# second slot"), "{updated}");
}

#[test]
fn socket_connection_and_vlan_subnet_crud_preserves_comments_and_refreshes_bundle() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    fs::write(
        tmp.path().join("physical/networks/eth.yaml"),
        r#"networks:
  # Backbone comment
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - id: 10
          name: ADAS # keep vlan comment
"#,
    )
    .unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();

    // Patch VLAN subnet on Ethernet Network while preserving sibling comments
    let patched_net = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "net-eth",
            "patches": [{
                "path": ["ethernet"],
                "op": "set",
                "value": {
                    "vlans": [{"id": 10, "name": "ADAS", "subnet": "10.10.0.0/24"}],
                    "queues": []
                }
            }]
        }),
    )
    .unwrap();
    assert_eq!(
        patched_net["snapshot"]["bundle"]["model"]["networks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == "net-eth")
            .unwrap()["ethernet"]["vlans"][0]["subnet"],
        "10.10.0.0/24"
    );
    let eth_yaml = fs::read_to_string(tmp.path().join("physical/networks/eth.yaml")).unwrap();
    assert!(eth_yaml.contains("# Backbone comment"), "{eth_yaml}");
    assert!(eth_yaml.contains("# keep vlan comment"), "{eth_yaml}");
    assert!(eth_yaml.contains("subnet: 10.10.0.0/24"), "{eth_yaml}");
    assert!(!eth_yaml.contains("queues: []"), "{eth_yaml}");

    // Create, edit, and delete SocketConnection over IPC
    let created = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "socket_connection",
            "data": {
                "id": "sock-cam",
                "name": "Camera UDP",
                "protocol": "udp",
                "network": "net-eth",
                "vlan_id": 10,
                "pdus": ["temperature"],
                "provider": {"node": "node-a", "ip": "10.10.0.10", "l4_port": "dynamic"},
                "consumers": [{"node": "node-b", "ip": "10.10.0.20", "l4_port": 5000}]
            }
        }),
    )
    .unwrap();
    assert_eq!(
        created["snapshot"]["bundle"]["model"]["socket_connections"][0]["id"],
        "sock-cam"
    );
    let sock_file = tmp
        .path()
        .join(created["outcome"]["file"].as_str().unwrap());
    let commented = fs::read_to_string(&sock_file)
        .unwrap()
        .replace("name: Camera UDP", "name: Camera UDP # camera stream");
    fs::write(&sock_file, &commented).unwrap();

    let updated = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "sock-cam",
            "patches": [{
                "path": ["priority"],
                "op": "set",
                "value": 6
            }]
        }),
    )
    .unwrap();
    assert_eq!(
        updated["snapshot"]["bundle"]["model"]["socket_connections"][0]["priority"],
        6
    );
    let after_patch = fs::read_to_string(&sock_file).unwrap();
    assert!(after_patch.contains("# camera stream"), "{after_patch}");
    assert!(after_patch.contains("priority: 6"), "{after_patch}");

    let deleted = invoke_ipc(&webview, "delete_entity", json!({"entityId": "sock-cam"})).unwrap();
    assert_eq!(
        deleted["snapshot"]["bundle"]["model"]["socket_connections"],
        json!([])
    );
}


#[test]
fn service_binding_someip_and_dds_crud_preserves_comments_and_refreshes_bundle() {
    let tmp = create_temp_project(false);
    fs::write(tmp.path().join("arction.yaml"), "schema_version: 2\n").unwrap();
    fs::write(
        tmp.path().join("physical/networks/eth.yaml"),
        r#"networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: ADAS, subnet: 10.10.0.0/24}
"#,
    )
    .unwrap();
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path": tmp.path()})).unwrap();

    // Create SOME/IP ServiceBinding over IPC
    let created = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "service_binding",
            "data": {
                "id": "sb-svc-someip",
                "name": "Service SOME/IP",
                "interface": "if-svc",
                "protocol": "someip",
                "network": "net-eth",
                "vlan_id": 10,
                "provider": {"node": "node-a", "ip": "10.10.0.10", "l4_port": 30510, "l4_protocol": "udp"},
                "consumers": [{"node": "node-b", "ip": "10.10.0.20", "l4_port": "dynamic", "l4_protocol": "udp", "major_version": 1}],
                "someip": {
                    "service_id": 4097,
                    "instance_id": 1,
                    "major_version": 1,
                    "minor_version": 0,
                    "transport": "udp",
                    "methods": [{"id": 1, "name": "Ping"}],
                    "events": [{"id": 32769, "name": "Changed"}],
                    "eventgroups": [{"id": 1, "name": "Group1", "events": [32769]}]
                }
            }
        }),
    )
    .unwrap();
    assert_eq!(
        created["snapshot"]["bundle"]["model"]["service_bindings"][0]["id"],
        "sb-svc-someip"
    );

    let sb_file = tmp
        .path()
        .join(created["outcome"]["file"].as_str().unwrap());
    let commented = fs::read_to_string(&sb_file)
        .unwrap()
        .replace("name: Service SOME/IP", "name: Service SOME/IP # keep comment");
    fs::write(&sb_file, &commented).unwrap();

    let updated = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "sb-svc-someip",
            "patches": [{
                "path": ["priority"],
                "op": "set",
                "value": 5
            }]
        }),
    )
    .unwrap();
    assert_eq!(
        updated["snapshot"]["bundle"]["model"]["service_bindings"][0]["priority"],
        5
    );
    let after_patch = fs::read_to_string(&sb_file).unwrap();
    assert!(after_patch.contains("# keep comment"), "{after_patch}");
    assert!(after_patch.contains("priority: 5"), "{after_patch}");

    let deleted = invoke_ipc(
        &webview,
        "delete_entity",
        json!({"entityId": "sb-svc-someip"}),
    )
    .unwrap();
    assert_eq!(
        deleted["snapshot"]["bundle"]["model"]["service_bindings"],
        json!([])
    );
}

#[test]
fn preview_impact_covers_v1_to_v2_and_v2_communication_changes_and_bundle_tracks_unpacked_when_rule_off()
{
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    run_git(root, &["init", "-b", "main"]);
    run_git(root, &["config", "user.name", "Arction Test"]);
    run_git(root, &["config", "user.email", "test@arction.invalid"]);
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();

    // Base v1 commit with a cross-Node Signal (team-adas -> team-body) and cross-Node Service (team-body -> team-platform)
    fs::write(root.join("arction.yaml"), "schema_version: 1\n").unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"teams:
  - {id: team-adas, name: ADAS Team, github_team: "@auto-ee/adas"}
  - {id: team-body, name: Body Team, github_team: "@auto-ee/body"}
  - {id: team-platform, name: Platform Team, github_team: "@auto-ee/platform"}
domains:
  - {id: domain-adas, name: ADAS, default_owner: team-adas}
  - {id: domain-body, name: Body, default_owner: team-body}
  - {id: domain-platform, name: Platform, default_owner: team-platform}
"#,
    )
    .unwrap();
    fs::write(
        root.join("logical/core.yaml"),
        r#"functions:
  - {id: fn-sensor, name: Sensor, domain: domain-adas}
  - {id: fn-zcu, name: ZCU, domain: domain-body}
  - {id: fn-ccu, name: CCU, domain: domain-platform}
interfaces:
  - id: if-speed
    name: Speed Signal
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu]
    payload_bytes: 8
    rate_hz: 50
  - id: if-body-svc
    name: Body Service
    kind: service
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-ccu]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
"#,
    )
    .unwrap();
    fs::write(
        root.join("physical/nodes/nodes.yaml"),
        r#"nodes:
  - {id: node-sensor, name: Sensor, kind: sensor, domain: domain-adas}
  - id: node-zcu
    name: ZCU
    kind: ecu
    domain: domain-body
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth, tagged_vlans: [10]}}
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth, tagged_vlans: [10]}}
"#,
    )
    .unwrap();
    fs::write(
        root.join("physical/networks/nets.yaml"),
        r#"networks:
  - {id: net-canfd, name: Front CAN-FD, technology: can_fd, max_bandwidth_mbps: 5.0, domain: domain-platform}
  - id: net-eth
    name: Backbone Ethernet
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: Main}
links:
  - {id: link-s-can, name: Sensor CAN, from_node: node-sensor, network: net-canfd, domain: domain-platform}
  - {id: link-z-can, name: ZCU CAN, from_node: node-zcu, network: net-canfd, domain: domain-platform}
  - {id: link-z-c-eth, name: ZCU CCU Eth, from_node: node-zcu, from_port: eth0, to_node: node-ccu, to_port: eth0, max_bandwidth_mbps: 1000.0, domain: domain-platform}
"#,
    )
    .unwrap();
    fs::write(
        root.join("allocations/alloc.yaml"),
        r#"function_allocations:
  - {id: alloc-s, function: fn-sensor, node: node-sensor, domain: domain-adas}
  - {id: alloc-z, function: fn-zcu, node: node-zcu, domain: domain-body}
  - {id: alloc-c, function: fn-ccu, node: node-ccu, domain: domain-platform}
"#,
    )
    .unwrap();
    run_git(root, &["add", "-A"]);
    run_git(root, &["commit", "-m", "v1 baseline"]);

    // Upgrade working tree to v2 with full packing
    fs::write(root.join("arction.yaml"), "schema_version: 2\n").unwrap();
    fs::write(
        root.join("logical/core.yaml"),
        r#"functions:
  - {id: fn-sensor, name: Sensor, domain: domain-adas}
  - {id: fn-zcu, name: ZCU, domain: domain-body}
  - {id: fn-ccu, name: CCU, domain: domain-platform}
interfaces:
  - id: if-speed
    name: Speed Signal
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu]
    payload_bytes: 8
    rate_hz: 50
    data_elements:
      - {id: de-speed, name: Speed, type: uint, length_bits: 16}
  - id: if-body-svc
    name: Body Service
    kind: service
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-ccu]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
"#,
    )
    .unwrap();
    fs::write(
        root.join("physical/networks/nets.yaml"),
        fs::read_to_string(root.join("physical/networks/nets.yaml"))
            .unwrap()
            .replace("{id: 10, name: Main}", "{id: 10, name: Main, subnet: 10.10.0.0/24}"),
    )
    .unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::write(
        root.join("communication/comm.yaml"),
        r#"pdus:
  - id: pdu-speed
    name: Speed PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - {element: de-speed, start_bit: 0, byte_order: little_endian}
frames:
  - id: frame-speed
    name: Speed Frame
    network: net-canfd
    pdu: pdu-speed
    length_bytes: 8
    can_id: 0x100
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-sensor
service_bindings:
  - id: sb-body
    name: Body SOME/IP
    interface: if-body-svc
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu, ip: 10.10.0.20, l4_port: 30500, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp, major_version: 1}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
"#,
    )
    .unwrap();

    let (_app, webview) = build_test_app(None);
    let opened = invoke_ipc(&webview, "open_project", json!({"path": root})).unwrap();
    assert_eq!(opened["bundle"]["unpacked_interfaces"], json!([]));

    // 1. v1 -> v2 Local Impact Preview parity with arction_core::diff_revisions
    let mut v1_to_v2_preview = invoke_ipc(&webview, "preview_impact", json!({"base": "HEAD"})).unwrap();
    v1_to_v2_preview.as_object_mut().unwrap().remove("full_ref");
    let expected_v1_to_v2 =
        serde_json::to_value(arction_core::diff_revisions(root, "HEAD", ".").unwrap()).unwrap();
    assert_eq!(v1_to_v2_preview, expected_v1_to_v2);
    let added_entities = v1_to_v2_preview["entities"].as_array().unwrap();
    for (kind, id) in [
        ("pdu", "pdu-speed"),
        ("frame", "frame-speed"),
        ("service_binding", "sb-body"),
    ] {
        assert!(
            added_entities.iter().any(|e| {
                e["layer"] == "communication"
                    && e["kind"] == kind
                    && e["id"] == id
                    && e["change"] == "added"
            }),
            "expected added communication entity ({kind}, {id}) in v1 -> v2 preview: {added_entities:#?}"
        );
    }

    // 2. Commit v2 baseline, modify SignalMapping start_bit and ServiceBinding service_id, verify IPC parity & consumer impact
    run_git(root, &["add", "-A"]);
    run_git(root, &["commit", "-m", "v2 packed baseline"]);
    fs::write(
        root.join("communication/comm.yaml"),
        fs::read_to_string(root.join("communication/comm.yaml"))
            .unwrap()
            .replace("start_bit: 0", "start_bit: 8")
            .replace("service_id: 0x1001", "service_id: 0x1002"),
    )
    .unwrap();

    let mut v2_mod_preview = invoke_ipc(&webview, "preview_impact", json!({"base": "HEAD"})).unwrap();
    v2_mod_preview.as_object_mut().unwrap().remove("full_ref");
    let expected_v2_mod =
        serde_json::to_value(arction_core::diff_revisions(root, "HEAD", ".").unwrap()).unwrap();
    assert_eq!(v2_mod_preview, expected_v2_mod);
    let impacted = v2_mod_preview["impacted_teams"].as_array().unwrap();
    assert!(
        impacted.iter().any(|t| {
            t["team_id"] == "team-platform"
                && t["reasons"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["category"] == "communication" && r["via_entity_id"] == "sb-body")
        }),
        "expected team-platform communication impact in preview_impact: {impacted:#?}"
    );

    // 3. Lower unpacked_interface to off and remove ServiceBinding -> Problems stays 0 errors,
    //    but bundle.unpacked_interfaces still lists if-body-svc for Setup Guide completeness!
    fs::write(
        root.join("arction.yaml"),
        "schema_version: 2\nrules:\n  unpacked_interface: off\n",
    )
    .unwrap();
    fs::write(
        root.join("communication/comm.yaml"),
        fs::read_to_string(root.join("communication/comm.yaml"))
            .unwrap()
            .split("service_bindings:")
            .next()
            .unwrap(),
    )
    .unwrap();
    let reloaded = invoke_ipc(&webview, "reload_project", json!({})).unwrap();
    assert_eq!(reloaded["bundle"]["summary"]["errors"], 0);
    assert_eq!(
        reloaded["bundle"]["unpacked_interfaces"][0]["interface_id"],
        "if-body-svc"
    );
}

#[test]
fn desktop_ipc_preview_and_apply_auto_pack_clears_problems_and_preserves_comments() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();

    fs::write(
        root.join("arction.yaml"),
        "schema_version: 2\nproject:\n  id: desktop-pack\n  name: Desktop Pack Demo\n",
    )
    .unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"
teams:
  - id: team-adas
    name: ADAS Team
    github_team: "@org/adas"
  - id: team-body
    name: Body Team
    github_team: "@org/body"
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
  - id: domain-body
    name: Body
    default_owner: team-body
"#,
    )
    .unwrap();
    fs::write(
        root.join("physical/nodes/nodes.yaml"),
        r#"
nodes:
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
  - id: node-zcu
    name: Front ZCU
    kind: ecu
    domain: domain-body
    ports:
      - id: eth0
        technology: automotive_ethernet_1000base_t1
        ethernet: { vlan_network: net-eth, pvid: 10 }
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-adas
    ports:
      - id: eth0
        technology: automotive_ethernet_1000base_t1
        ethernet: { vlan_network: net-eth, pvid: 10 }
  - id: node-latch
    name: Latch Actuator
    kind: actuator
    domain: domain-body
"#,
    )
    .unwrap();
    fs::write(
        root.join("physical/networks/nets.yaml"),
        r#"
networks:
  - id: net-canfd
    name: Front CAN-FD
    technology: can_fd
    topology: bus
    can_fd: { arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000 }
    max_bandwidth_mbps: 5.0
    domain: domain-adas
  - id: net-lin
    name: Latch LIN
    technology: lin
    topology: bus
    max_bandwidth_mbps: 0.0192
    domain: domain-body
  - id: net-eth
    name: Backbone Ethernet
    technology: automotive_ethernet_1000base_t1
    topology: switched
    max_bandwidth_mbps: 1000.0
    ethernet:
      vlans:
        - { id: 10, name: ADAS, subnet: 10.10.0.0/24 }
    domain: domain-adas
links:
  - id: link-radar-can
    name: Radar CAN Tap
    from_node: node-radar
    network: net-canfd
    domain: domain-adas
  - id: link-zcu-can
    name: ZCU CAN Tap
    from_node: node-zcu
    network: net-canfd
    domain: domain-body
  - id: link-zcu-lin
    name: ZCU LIN Master
    from_node: node-zcu
    network: net-lin
    domain: domain-body
  - id: link-latch-lin
    name: Latch LIN Tap
    from_node: node-latch
    network: net-lin
    domain: domain-body
  - id: link-zcu-ccu
    name: ZCU to CCU Ethernet
    from_node: node-zcu
    from_port: eth0
    to_node: node-ccu
    to_port: eth0
    max_bandwidth_mbps: 1000.0
    domain: domain-adas
"#,
    )
    .unwrap();
    fs::write(
        root.join("logical/core.yaml"),
        r#"
functions:
  - id: fn-radar
    name: Radar App
    domain: domain-adas
  - id: fn-zcu
    name: ZCU App
    domain: domain-body
  - id: fn-ccu
    name: CCU App
    domain: domain-adas
  - id: fn-latch
    name: Latch App
    domain: domain-body
interfaces:
  - id: if-can-sig
    name: Radar Track Signal
    kind: signal
    domain: domain-adas
    producer: fn-radar
    consumers: [fn-zcu]
    payload_bytes: 6
    rate_hz: 100
    data_elements:
      - id: de-range
        name: Range
        type: uint
        length_bits: 16
  - id: if-lin-sig
    name: Latch Command
    kind: signal
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-latch]
    payload_bytes: 2
    rate_hz: 20
  - id: if-udp-sig
    name: ZCU Telemetry UDP
    kind: signal
    domain: domain-adas
    producer: fn-zcu
    consumers: [fn-ccu]
    payload_bytes: 16
    rate_hz: 50
    vlan_id: 10
  - id: if-svc
    name: Vehicle State Service
    kind: service
    domain: domain-adas
    producer: fn-ccu
    consumers: [fn-zcu]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
"#,
    )
    .unwrap();
    fs::write(
        root.join("allocations/alloc.yaml"),
        r#"
function_allocations:
  - id: alloc-radar
    function: fn-radar
    node: node-radar
    domain: domain-adas
  - id: alloc-zcu
    function: fn-zcu
    node: node-zcu
    domain: domain-body
  - id: alloc-ccu
    function: fn-ccu
    node: node-ccu
    domain: domain-adas
  - id: alloc-latch
    function: fn-latch
    node: node-latch
    domain: domain-body
"#,
    )
    .unwrap();
    fs::write(
        root.join("communication/existing.yaml"),
        "# Hand-authored communication notes\npdus: []\n",
    )
    .unwrap();

    let (_app, webview) = build_test_app(None);
    let opened = invoke_ipc(&webview, "open_project", json!({"path": root})).unwrap();
    assert_eq!(opened["bundle"]["unpacked_interfaces"].as_array().unwrap().len(), 4);
    assert_eq!(opened["bundle"]["summary"]["errors"], 5);

    // 1. Preview Auto-pack without mutating disk.
    let plan = invoke_ipc(
        &webview,
        "preview_auto_pack",
        json!({"options": {"target_file": "communication/existing.yaml"}}),
    )
    .unwrap();
    assert_eq!(
        plan["ordered_interface_ids"],
        json!(["if-can-sig", "if-udp-sig", "if-lin-sig", "if-svc"])
    );
    assert_eq!(plan["has_conflicts"], false);
    assert_eq!(plan["remaining_unpacked"], json!([]));
    assert_eq!(
        fs::read_to_string(root.join("communication/existing.yaml")).unwrap(),
        "# Hand-authored communication notes\npdus: []\n"
    );

    // A changed target must not be overwritten using an earlier confirmation.
    let target = root.join("communication/existing.yaml");
    let external = "# Edited outside Desktop\npdus: []\n";
    fs::write(&target, external).unwrap();
    let options = json!({"target_file": "communication/existing.yaml"});
    let request = json!({"options": options, "expectedRevision": plan["plan_revision"]});
    let stale = invoke_ipc(&webview, "apply_auto_pack", request).unwrap_err();
    assert!(stale.to_string().contains("Refresh Preview"), "{stale:?}");
    assert_eq!(fs::read_to_string(&target).unwrap(), external);

    let plan = invoke_ipc(&webview, "preview_auto_pack", json!({"options": options})).unwrap();
    // 2. Apply Auto-pack atomically with comment preservation and verify live snapshot clears Problems & populates Matrix.
    let applied = invoke_ipc(
        &webview,
        "apply_auto_pack",
        json!({"options": options, "expectedRevision": plan["plan_revision"]}),
    )
    .unwrap();
    assert_eq!(
        applied["outcome"]["written_files"],
        json!(["communication/existing.yaml"])
    );
    assert_eq!(applied["snapshot"]["bundle"]["summary"]["errors"], 0);
    assert_eq!(applied["snapshot"]["bundle"]["unpacked_interfaces"], json!([]));
    assert_eq!(applied["snapshot"]["bundle"]["model"]["pdus"].as_array().unwrap().len(), 3);
    assert_eq!(applied["snapshot"]["bundle"]["model"]["frames"].as_array().unwrap().len(), 2);
    assert_eq!(
        applied["snapshot"]["bundle"]["model"]["schedule_tables"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        applied["snapshot"]["bundle"]["model"]["socket_connections"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        applied["snapshot"]["bundle"]["model"]["service_bindings"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let on_disk = fs::read_to_string(root.join("communication/existing.yaml")).unwrap();
    assert!(on_disk.contains("# Edited outside Desktop"));
}


#[test]
fn v2_node_diagnostics_and_diagnostic_route_crud_preserves_comments() {
    let tmp = create_temp_project(false);
    let root = tmp.path();
    fs::write(root.join("arction.yaml"), "schema_version: 2\n").unwrap();
    let nodes_path = root.join("physical/nodes/compute.yaml");
    let orig_nodes = fs::read_to_string(&nodes_path).unwrap();
    fs::write(&nodes_path, format!("# Keep node comment\n{orig_nodes}")).unwrap();
    let alloc_path = root.join("allocations/compute.yaml");
    let orig_alloc = fs::read_to_string(&alloc_path).unwrap();
    fs::write(&alloc_path, format!("# Keep allocation comment\n{orig_alloc}")).unwrap();

    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path": root})).unwrap();

    // 1) Create a Tester ECU Node with diagnostics{}.
    let created_tester = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "node",
            "data": {
                "id": "node-diag-tester",
                "name": "OBD-II DoIP Tester",
                "kind": "ecu",
                "domain": "domain-platform",
                "diagnostics": {
                    "role": "tester",
                    "doip": { "logical_address": 0x0E00, "routing_activation": ["default"] },
                    "uds": { "services": ["0x10", "0x22", "0x3E"], "sessions": ["default", "extended"] }
                }
            }
        }),
    )
    .unwrap();
    assert!(created_tester["snapshot"]["bundle"]["model"]["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["id"] == "node-diag-tester" && n["diagnostics"]["role"] == "tester"));

    // Attach Tester to net-eth-backbone so it can reach node-ccu.
    invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "link",
            "data": {
                "id": "link-tester-eth",
                "name": "Tester Eth Tap",
                "from_node": "node-diag-tester",
                "network": "net-eth-backbone",
                "domain": "domain-platform"
            }
        }),
    )
    .unwrap();

    // 2) Patch diagnostics{} onto existing node-ccu and verify resolved_diagnostic_routes updates.
    let patched_ccu = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "node-ccu",
            "patches": [{
                "path": ["diagnostics"],
                "op": "set",
                "value": {
                    "role": "gateway",
                    "doip": { "logical_address": 0x0100, "routing_activation": ["default"] },
                    "uds": { "services": ["0x10", "0x22", "0x3E"], "sessions": ["default", "extended"] }
                }
            }]
        }),
    )
    .unwrap();
    assert!(patched_ccu["snapshot"]["bundle"]["resolved_diagnostic_routes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["tester"] == "node-diag-tester" && r["target"] == "node-ccu"));
    assert!(fs::read_to_string(&nodes_path)
        .unwrap()
        .contains("# Keep node comment"));

    // 3) Create, patch, and delete an explicit DiagnosticRoute via IPC with comment preservation.
    let created_route = invoke_ipc(
        &webview,
        "create_entity",
        json!({
            "kind": "diagnostic_route",
            "data": {
                "id": "droute-ccu",
                "tester": "node-diag-tester",
                "target": "node-ccu",
                "path": ["net-eth-backbone"]
            }
        }),
    )
    .unwrap();
    assert!(created_route["snapshot"]["bundle"]["model"]["diagnostic_routes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["id"] == "droute-ccu"));
    assert!(created_route["snapshot"]["bundle"]["resolved_diagnostic_routes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["route_id"] == "droute-ccu" && r["kind"] == "explicit"));
    assert!(fs::read_to_string(&alloc_path)
        .unwrap()
        .contains("# Keep allocation comment"));

    let deleted_route =
        invoke_ipc(&webview, "delete_entity", json!({"entityId": "droute-ccu"})).unwrap();
    assert_eq!(
        deleted_route["snapshot"]["bundle"]["model"]["diagnostic_routes"],
        json!([])
    );
    assert!(fs::read_to_string(&alloc_path)
        .unwrap()
        .contains("# Keep allocation comment"));
}

#[test]
fn v2_reprogramming_budget_node_and_manifest_ipc_preserves_comments() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("arction.yaml"),
        "# Manifest header comment\nschema_version: 2\nproject:\n  id: reprog-ipc\n  name: Reprog IPC\nbudgets:\n  # Keep network budget comment\n  network:\n    warning_pct: 70.0\n    error_pct: 85.0\n",
    )
    .unwrap();
    fs::write(
        root.join("teams.yaml"),
        "teams:\n  - {id: team-platform, name: Platform}\ndomains:\n  - {id: domain-platform, name: Platform, default_owner: team-platform}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/empty.yaml"),
        "functions: []\ninterfaces: []\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    let nodes_path = root.join("physical/nodes/nodes.yaml");
    fs::write(
        &nodes_path,
        "# Keep nodes comment\nnodes:\n  - id: node-tester\n    name: OBD-II Tester\n    kind: ecu\n    domain: domain-platform\n    diagnostics:\n      role: tester\n      doip: {logical_address: 0x0E00}\n  - id: node-ccu\n    name: Central Compute Unit\n    kind: ecu\n    domain: domain-platform\n    diagnostics:\n      role: gateway\n      doip: {logical_address: 0x0100}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(
        root.join("physical/networks/nets.yaml"),
        "networks:\n  - {id: net-eth, name: Ethernet, technology: ethernet, topology: switched, max_bandwidth_mbps: 1000, domain: domain-platform}\nlinks:\n  - {id: link-tester-ccu, name: Tester Link, from_node: node-tester, to_node: node-ccu, network: net-eth, max_bandwidth_mbps: 100, domain: domain-platform}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(
        root.join("allocations/diag.yaml"),
        "diagnostic_routes: []\n",
    )
    .unwrap();

    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({"path": root})).unwrap();

    // 1. Patch diagnostics.reprogramming onto node-ccu
    let patched = invoke_ipc(
        &webview,
        "patch_entity_fields",
        json!({
            "entityId": "node-ccu",
            "patches": [{
                "path": ["diagnostics", "reprogramming"],
                "op": "set",
                "value": { "image_mb": 1500.0, "max_time_min": 10.0 }
            }]
        }),
    )
    .unwrap();
    assert!(
        (patched["snapshot"]["bundle"]["budgets"]["reprogramming"]["nodes"]["node-ccu"]
            ["estimated_time_min"]
            .as_f64()
            .unwrap()
            - 4.0)
            .abs()
            < 1e-6
    );
    assert!(fs::read_to_string(&nodes_path)
        .unwrap()
        .contains("# Keep nodes comment"));

    // 2. Update manifest budgets.reprogramming via dedicated IPC command
    let updated_manifest = invoke_ipc(
        &webview,
        "update_reprogramming_budget_config",
        json!({
            "config": {
                "efficiency": 0.8,
                "warning_pct": 75.0,
                "error_pct": 95.0
            }
        }),
    )
    .unwrap();
    let reprog = &updated_manifest["bundle"]["budgets"]["reprogramming"];
    assert_eq!(reprog["efficiency"].as_f64(), Some(0.8));
    assert_eq!(reprog["warning_pct"].as_f64(), Some(75.0));
    assert_eq!(reprog["error_pct"].as_f64(), Some(95.0));
    // 1500 * 8 / (100 * 0.8) / 60 = 2.5 min
    assert!(
        (reprog["nodes"]["node-ccu"]["estimated_time_min"]
            .as_f64()
            .unwrap()
            - 2.5)
            .abs()
            < 1e-6
    );

    let manifest_raw = fs::read_to_string(root.join("arction.yaml")).unwrap();
    assert!(manifest_raw.contains("# Manifest header comment"));
    assert!(manifest_raw.contains("# Keep network budget comment"));

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn export_matrix_writes_csv_xlsx_and_html_and_rejects_yaml_writeback() {
    let tmp = TempDir::new().expect("create project tempdir");
    let root = tmp.path();

    fs::write(
        root.join("arction.yaml"),
        "schema_version: 2\nproject:\n  id: desktop-matrix\n  name: Desktop Matrix Fixture\n",
    )
    .unwrap();
    fs::write(
        root.join("teams.yaml"),
        "teams:\n  - {id: team-platform, name: Platform Team}\ndomains:\n  - {id: domain-platform, name: Platform, default_owner: team-platform}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/core.yaml"),
        "functions:\n  - {id: fn-a, name: Fn A, domain: domain-platform}\n  - {id: fn-b, name: Fn B, domain: domain-platform}\ninterfaces:\n  - id: if-sig\n    name: Speed Signal\n    kind: signal\n    domain: domain-platform\n    producer: fn-a\n    consumers: [fn-b]\n    payload_bytes: 2\n    rate_hz: 50\n    data_elements:\n      - {id: de-speed, name: Speed, type: uint, length_bits: 16}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(
        root.join("physical/nodes/nodes.yaml"),
        "nodes:\n  - {id: node-a, name: Node A, kind: ecu, domain: domain-platform}\n  - {id: node-b, name: Node B, kind: ecu, domain: domain-platform}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(
        root.join("physical/networks/can.yaml"),
        "networks:\n  - {id: net-can, name: Main CAN-FD, technology: can_fd, max_bandwidth_mbps: 5, domain: domain-platform}\nlinks:\n  - {id: link-a, name: A CAN, from_node: node-a, network: net-can, domain: domain-platform}\n  - {id: link-b, name: B CAN, from_node: node-b, network: net-can, domain: domain-platform}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(
        root.join("allocations/alloc.yaml"),
        "function_allocations:\n  - {id: alloc-a, function: fn-a, node: node-a, domain: domain-platform}\n  - {id: alloc-b, function: fn-b, node: node-b, domain: domain-platform}\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    let comm_path = root.join("communication/can.yaml");
    let comm_yaml = "pdus:\n  - id: pdu-speed\n    name: Speed PDU\n    length_kind: fixed\n    length_bytes: 2\n    mappings:\n      - {element: de-speed, start_bit: 0, byte_order: little_endian}\nframes:\n  - id: frame-speed\n    name: Speed Frame\n    network: net-can\n    pdu: pdu-speed\n    can_id: 0x101\n    id_format: standard\n    fd: true\n    brs: true\n    length_bytes: 2\n    send_type: cyclic\n    cycle_ms: 20\n    transmitter: node-a\n";
    fs::write(&comm_path, comm_yaml).unwrap();

    let (_app, webview) = build_test_app(None);
    let out_dir = TempDir::new().expect("create export tempdir");

    // No open project -> no_project_open
    let no_proj = invoke_ipc(
        &webview,
        "export_matrix",
        json!({
            "format": "csv",
            "outputPath": out_dir.path().join("early.csv"),
            "network": null
        }),
    )
    .expect_err("export_matrix without open project must fail");
    assert_eq!(no_proj["code"], "no_project_open");

    invoke_ipc(&webview, "open_project", json!({"path": root})).unwrap();

    let csv_out = out_dir.path().join("matrix.csv");
    let xlsx_out = out_dir.path().join("matrix.xlsx");
    let html_out = out_dir.path().join("matrix.html");

    let csv_res = invoke_ipc(
        &webview,
        "export_matrix",
        json!({"format": "csv", "outputPath": csv_out, "network": null}),
    )
    .unwrap();
    assert_eq!(csv_res["format"], "csv");
    assert!(csv_res["bytes_written"].as_u64().unwrap() > 0);
    let csv_text = fs::read_to_string(&csv_out).unwrap();
    assert!(csv_text.contains("0x101"));
    assert!(csv_text.contains("Speed"));

    let xlsx_res = invoke_ipc(
        &webview,
        "export_matrix",
        json!({"format": "xlsx", "outputPath": xlsx_out, "network": null}),
    )
    .unwrap();
    assert_eq!(xlsx_res["format"], "xlsx");
    assert_eq!(&fs::read(&xlsx_out).unwrap()[..4], b"PK\x03\x04");

    let html_res = invoke_ipc(
        &webview,
        "export_matrix",
        json!({"format": "html", "outputPath": html_out, "network": null}),
    )
    .unwrap();
    assert_eq!(html_res["format"], "html");
    let html_text = fs::read_to_string(&html_out).unwrap();
    assert!(html_text.starts_with("<!DOCTYPE html>"));
    assert!(!html_text.to_ascii_lowercase().contains("http://"));
    assert!(!html_text.to_ascii_lowercase().contains("https://"));

    // Reject writing matrix exports into YAML
    let yaml_err = invoke_ipc(
        &webview,
        "export_matrix",
        json!({"format": "csv", "outputPath": comm_path, "network": null}),
    )
    .expect_err("export_matrix must reject YAML targets");
    assert_eq!(yaml_err["code"], "matrix_export_failed");
    assert_eq!(fs::read_to_string(&comm_path).unwrap(), comm_yaml);

    let _ = invoke_ipc(&webview, "close_project", json!({}));
}

#[test]
fn yaml_save_checks_loaded_bytes_before_watcher_notification() {
    let tmp = create_temp_project(true);
    let (_app, webview) = build_test_app(None);
    invoke_ipc(&webview, "open_project", json!({ "path": tmp.path() })).unwrap();
    let path = "logical/adas.yaml";
    let original = invoke_ipc(&webview, "read_project_file", json!({ "relPath": path })).unwrap();
    let content = original["content"].as_str().unwrap();
    let external = format!("# External\n{content}");
    let draft = format!("# Draft\n{content}");
    fs::write(tmp.path().join(path), &external).unwrap();
    let save = |overwrite| invoke_ipc(&webview, "write_project_file", json!({
        "relPath": path, "content": draft, "expectedContent": content, "overwrite": overwrite
    }));
    let conflict = save(false).expect_err("ordinary save must preserve external edits");
    assert_eq!(conflict["code"], "file_conflict");
    assert_eq!(fs::read_to_string(tmp.path().join(path)).unwrap(), external);
    save(true).unwrap();
    assert_eq!(fs::read_to_string(tmp.path().join(path)).unwrap(), draft);
}
