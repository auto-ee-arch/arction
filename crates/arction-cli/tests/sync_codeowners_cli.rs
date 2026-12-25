use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

fn write_file(root: &Path, rel_path: &str, content: &str) {
    let path = root.join(rel_path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(&path, content).expect("write fixture file");
}

fn run_arction_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .args(args)
        .output()
        .expect("run arction-cli")
}

fn create_multiteam_project() -> TempDir {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: codeowners-demo
  name: Codeowners Demo
"#,
    );

    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
    github_team: "@auto-ee/adas"
  - id: team-body
    name: Body Team
    github_team: "auto-ee/body"
  - id: team-platform
    name: Platform Team
    github_team: "@auto-ee/platform"
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
  - id: domain-body
    name: Body
    default_owner: team-body
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );

    // Mixed owners in one file: inherited ADAS + explicit Platform override
    write_file(
        root,
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
  - id: fn-supervisor
    name: Safety Supervisor
    domain: domain-adas
    owner: team-platform
interfaces:
  - id: if-objects
    name: Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-supervisor
    avg_mbps: 10.0
    peak_mbps: 20.0
"#,
    );

    write_file(
        root,
        "physical/nodes/ecu.yaml",
        r#"
nodes:
  - id: node-ccu
    name: CCU
    kind: central_compute
    domain: domain-platform
    voltage_v: 12.0
"#,
    );

    write_file(
        root,
        "physical/networks/eth.yaml",
        r#"
networks:
  - id: net-eth
    name: Ethernet Backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
links:
  - id: link-ccu-eth
    name: CCU Link
    from_node: node-ccu
    network: net-eth
    domain: domain-platform
"#,
    );

    write_file(
        root,
        "physical/power/rails.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    domain: domain-platform
power_channels:
  - id: ch-ccu
    name: CCU Supply
    source: rail-12v
    targets:
      - node-ccu
    domain: domain-platform
"#,
    );

    write_file(
        root,
        "allocations/shared.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    domain: domain-adas
  - id: alloc-supervisor
    function: fn-supervisor
    node: node-ccu
    domain: domain-body
"#,
    );

    dir
}

#[test]
fn sync_codeowners_generates_deterministic_file_and_check_passes_when_in_sync() {
    let project = create_multiteam_project();
    let root = project.path();
    let root_str = root.to_str().unwrap();

    // --check fails with exit code 3 (drift) when .github/CODEOWNERS does not exist yet
    // (distinct from clap argument-parse exit code 2 and runtime error exit code 1)
    let missing = run_arction_cli(&["sync-codeowners", "--check", "--", root_str]);
    assert_eq!(
        missing.status.code(),
        Some(3),
        "expected --check to exit 3 when CODEOWNERS is missing"
    );
    let missing_out = format!(
        "{}{}",
        String::from_utf8_lossy(&missing.stdout),
        String::from_utf8_lossy(&missing.stderr)
    );
    assert!(
        missing_out.contains("/logical/adas.yaml"),
        "expected diff output to list missing rules, got:\n{missing_out}"
    );
    assert!(
        !root.join(".github/CODEOWNERS").exists(),
        "--check must not create .github/CODEOWNERS"
    );

    // Sync generates .github/CODEOWNERS
    let sync1 = run_arction_cli(&["sync-codeowners", root_str]);
    assert!(
        sync1.status.success(),
        "expected sync-codeowners exit 0, stderr: {}",
        String::from_utf8_lossy(&sync1.stderr)
    );

    let codeowners_path = root.join(".github/CODEOWNERS");
    assert!(codeowners_path.is_file());
    let content1 = fs::read_to_string(&codeowners_path).expect("read CODEOWNERS");

    let expected_lines = [
        "/allocations/shared.yaml @auto-ee/adas @auto-ee/body",
        "/logical/adas.yaml @auto-ee/adas @auto-ee/platform",
        "/physical/networks/eth.yaml @auto-ee/platform",
        "/physical/nodes/ecu.yaml @auto-ee/platform",
        "/physical/power/rails.yaml @auto-ee/platform",
    ];
    let rule_lines: Vec<&str> = content1
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
        .collect();
    assert_eq!(rule_lines, expected_lines);
    assert!(content1.ends_with('\n'));

    // Re-running sync is byte-for-byte deterministic
    let sync2 = run_arction_cli(&["sync-codeowners", root_str]);
    assert!(sync2.status.success());
    let content2 = fs::read_to_string(&codeowners_path).expect("read CODEOWNERS again");
    assert_eq!(content1, content2);

    // --check now succeeds
    let check_ok = run_arction_cli(&["sync-codeowners", root_str, "--check"]);
    assert!(
        check_ok.status.success(),
        "expected --check exit 0 when up to date, stderr: {}",
        String::from_utf8_lossy(&check_ok.stderr)
    );
}

#[test]
fn sync_codeowners_check_exits_nonzero_with_diff_when_stale() {
    let project = create_multiteam_project();
    let root = project.path();
    let root_str = root.to_str().unwrap();

    let sync = run_arction_cli(&["sync-codeowners", root_str]);
    assert!(sync.status.success());

    let codeowners_path = root.join(".github/CODEOWNERS");
    let stale = fs::read_to_string(&codeowners_path)
        .unwrap()
        .replace(
            "/logical/adas.yaml @auto-ee/adas @auto-ee/platform",
            "/logical/adas.yaml @auto-ee/adas",
        );
    fs::write(&codeowners_path, &stale).expect("write stale CODEOWNERS");

    let check_fail = run_arction_cli(&["sync-codeowners", "--check", "--", root_str]);
    assert_eq!(
        check_fail.status.code(),
        Some(3),
        "expected --check to exit 3 on stale CODEOWNERS"
    );

    // Clap CLI usage errors exit 2, which must remain distinct from CODEOWNERS drift (3)
    let usage_err = run_arction_cli(&["sync-codeowners", "--unknown-flag"]);
    assert_eq!(
        usage_err.status.code(),
        Some(2),
        "expected clap usage error to exit 2 (distinct from drift exit 3)"
    );

    let combined = format!(
        "{}{}",
        String::from_utf8_lossy(&check_fail.stdout),
        String::from_utf8_lossy(&check_fail.stderr)
    );
    assert!(
        combined.contains("-/logical/adas.yaml @auto-ee/adas")
            && combined.contains("+/logical/adas.yaml @auto-ee/adas @auto-ee/platform"),
        "expected clear line diff in output, got:\n{combined}"
    );
    // --check must not overwrite the file
    assert_eq!(fs::read_to_string(&codeowners_path).unwrap(), stale);
}

#[test]
fn sync_codeowners_fails_when_owner_team_lacks_github_handle_or_element_is_unowned() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-no-gh
    name: Team Without GitHub Handle
domains:
  - id: domain-a
    name: Domain A
    default_owner: team-no-gh
"#,
    );
    write_file(
        root,
        "logical/a.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-a
"#,
    );

    let res = run_arction_cli(&["sync-codeowners", root.to_str().unwrap()]);
    assert!(
        !res.status.success(),
        "expected non-zero exit when referenced team has no github_team"
    );
    let stderr = String::from_utf8_lossy(&res.stderr);
    assert!(
        stderr.contains("team-no-gh"),
        "expected stderr to mention team-no-gh, got: {stderr}"
    );
    assert!(!root.join(".github/CODEOWNERS").exists());

    // Unowned element also fails cleanly
    let dir2 = TempDir::new().expect("create tempdir 2");
    write_file(dir2.path(), "arction.yaml", "schema_version: 1\n");
    write_file(
        dir2.path(),
        "teams.yaml",
        "teams:\n  - id: team-a\n    name: Team A\n    github_team: \"@org/a\"\n",
    );
    write_file(
        dir2.path(),
        "logical/unowned.yaml",
        "functions:\n  - id: fn-orphan\n    name: Orphan\n",
    );
    let res2 = run_arction_cli(&["sync-codeowners", dir2.path().to_str().unwrap()]);
    assert!(!res2.status.success());
    let stderr2 = String::from_utf8_lossy(&res2.stderr);
    assert!(
        stderr2.contains("fn-orphan") && stderr2.contains("logical/unowned.yaml"),
        "expected unowned error details, got: {stderr2}"
    );

    // Invalid github_team containing whitespace fails cleanly
    let dir3 = TempDir::new().expect("create tempdir 3");
    write_file(dir3.path(), "arction.yaml", "schema_version: 1\n");
    write_file(
        dir3.path(),
        "teams.yaml",
        r#"
teams:
  - id: team-bad
    name: Bad Handle Team
    github_team: "@org/bad team"
domains:
  - id: domain-bad
    name: Bad Domain
    default_owner: team-bad
"#,
    );
    write_file(
        dir3.path(),
        "logical/bad.yaml",
        "functions:\n  - id: fn-bad\n    name: Bad\n    domain: domain-bad\n",
    );
    let res3 = run_arction_cli(&["sync-codeowners", dir3.path().to_str().unwrap()]);
    assert!(!res3.status.success());
    assert!(String::from_utf8_lossy(&res3.stderr).contains("team-bad"));
}

#[test]
fn sync_codeowners_supports_custom_output_and_escapes_spaces_in_paths() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
paths:
  logical: "model/logical/**/*.yaml"
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS
    github_team: "@org/adas"
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
"#,
    );
    write_file(
        root,
        "model/logical/adas functions.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-adas
"#,
    );

    let custom_out = root.join("custom/CODEOWNERS");
    let res = run_arction_cli(&[
        "sync-codeowners",
        root.to_str().unwrap(),
        "--output",
        custom_out.to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&res.stderr)
    );
    let content = fs::read_to_string(&custom_out).expect("read custom CODEOWNERS");
    assert!(
        content.contains(r"/model/logical/adas\ functions.yaml @org/adas"),
        "expected escaped space in path, got:\n{content}"
    );

    let check = run_arction_cli(&[
        "sync-codeowners",
        root.to_str().unwrap(),
        "--output",
        custom_out.to_str().unwrap(),
        "--check",
    ]);
    assert!(check.status.success());
}

#[test]
fn sync_codeowners_rejects_duplicates_malformed_handles_and_reports_crlf_diff() {
    // 1. Duplicate Team IDs fail cleanly
    let dup_dir = TempDir::new().expect("create tempdir");
    write_file(dup_dir.path(), "arction.yaml", "schema_version: 1\n");
    write_file(
        dup_dir.path(),
        "teams.yaml",
        r#"
teams:
  - id: team-dup
    name: First
    github_team: "@org/first"
  - id: team-dup
    name: Second
    github_team: "@org/second"
domains:
  - id: domain-a
    name: Domain A
    default_owner: team-dup
"#,
    );
    write_file(
        dup_dir.path(),
        "logical/a.yaml",
        "functions:\n  - id: fn-a\n    name: A\n    domain: domain-a\n",
    );
    let dup_res = run_arction_cli(&["sync-codeowners", dup_dir.path().to_str().unwrap()]);
    assert!(!dup_res.status.success());
    assert!(String::from_utf8_lossy(&dup_res.stderr).contains("team-dup"));

    // 2. Bare "@" and "#" handles are rejected
    for bad_handle in ["@", "@org/a#comment"] {
        let dir = TempDir::new().expect("create tempdir");
        write_file(dir.path(), "arction.yaml", "schema_version: 1\n");
        write_file(
            dir.path(),
            "teams.yaml",
            &format!(
                "teams:\n  - id: team-x\n    name: X\n    github_team: \"{bad_handle}\"\ndomains:\n  - id: domain-x\n    name: X\n    default_owner: team-x\n"
            ),
        );
        write_file(
            dir.path(),
            "logical/x.yaml",
            "functions:\n  - id: fn-x\n    name: X\n    domain: domain-x\n",
        );
        let res = run_arction_cli(&["sync-codeowners", dir.path().to_str().unwrap()]);
        assert!(
            !res.status.success(),
            "expected handle '{bad_handle}' to be rejected"
        );
    }

    // 3. CRLF mismatch reports clear line ending diff
    let project = create_multiteam_project();
    let root_str = project.path().to_str().unwrap();
    assert!(run_arction_cli(&["sync-codeowners", root_str]).status.success());
    let path = project.path().join(".github/CODEOWNERS");
    let crlf = fs::read_to_string(&path).unwrap().replace('\n', "\r\n");
    fs::write(&path, crlf).expect("write crlf");

    let check = run_arction_cli(&["sync-codeowners", root_str, "--check"]);
    assert!(!check.status.success());
    assert!(
        String::from_utf8_lossy(&check.stderr).contains("CRLF vs LF"),
        "expected CRLF diff note, got: {}",
        String::from_utf8_lossy(&check.stderr)
    );
}

#[test]
fn sync_codeowners_succeeds_even_when_visual_layout_file_is_malformed() {
    let project = create_multiteam_project();
    let root = project.path();
    let root_str = root.to_str().unwrap();

    write_file(
        root,
        ".arction/views/logical.layout.yaml",
        "version: 1\nnodes:\n  fn-perception: [broken\n",
    );

    let sync = run_arction_cli(&["sync-codeowners", root_str]);
    assert!(
        sync.status.success(),
        "sync-codeowners should ignore malformed visual layout files, stderr: {}",
        String::from_utf8_lossy(&sync.stderr)
    );

    let check_codeowners = run_arction_cli(&["sync-codeowners", root_str, "--check"]);
    assert!(
        check_codeowners.status.success(),
        "sync-codeowners --check should ignore malformed visual layout files, stderr: {}",
        String::from_utf8_lossy(&check_codeowners.stderr)
    );

    // Visual/full commands must still report invalid layout files
    let check_cmd = run_arction_cli(&["check", root_str, "--format", "json"]);
    assert!(!check_cmd.status.success());
    let check_json: serde_json::Value =
        serde_json::from_slice(&check_cmd.stdout).expect("valid JSON check report");
    assert!(
        check_json["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "invalid_layout_file"),
        "arction-cli check must still report invalid_layout_file"
    );

    let out_model = root.join("dist/model.json");
    let pages_cmd = run_arction_cli(&[
        "build-pages",
        root_str,
        "--out",
        out_model.to_str().unwrap(),
    ]);
    assert!(
        !pages_cmd.status.success(),
        "arction-cli build-pages must still fail on invalid layout files"
    );
}
