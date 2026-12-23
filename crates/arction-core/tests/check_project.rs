use arction_core::{check_project, CheckStatus, Severity};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(path, content).expect("write file");
}

#[test]
fn missing_manifest_returns_actionable_error() {
    let dir = TempDir::new().expect("create tempdir");
    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert_eq!(report.summary.errors, 1);
    assert_eq!(report.diagnostics[0].code, "manifest_not_found");
    assert_eq!(report.diagnostics[0].severity, Severity::Error);
    assert_eq!(report.diagnostics[0].file.as_deref(), Some("arction.yaml"));
}

#[test]
fn duplicate_compute_partition_within_node_emits_error() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        root,
        "physical/nodes/ccu.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: central_compute
    domain: domain-platform
    partitions:
      - id: part-soc
        name: SoC A
      - id: part-soc
        name: SoC B
"#,
    );

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Error);
    assert!(report.diagnostics.iter().any(|d| {
        d.code == "duplicate_id"
            && d.severity == Severity::Error
            && d.file.as_deref() == Some("physical/nodes/ccu.yaml")
            && d.entity_id.as_deref() == Some("part-soc")
    }));
}

#[test]
fn empty_and_comment_only_layer_yaml_files_load_cleanly() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(root, "logical/empty.yaml", "   \n");
    write_file(root, "logical/comments.yaml", "# placeholder layer file\n");
    write_file(root, "logical/doc_marker.yaml", "---\n");

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Ok);
    assert_eq!(report.summary.errors, 0);
    assert_eq!(report.summary.warnings, 0);
}

#[test]
fn project_root_with_glob_metacharacters_loads_and_parent_traversal_is_rejected() {
    let outer = TempDir::new().expect("create tempdir");
    let root = outer.path().join("ci[1]-workspace");
    fs::create_dir_all(&root).expect("create metachar root");

    write_file(&root, "arction.yaml", "schema_version: 1\n");
    write_file(
        &root,
        "teams.yaml",
        r#"
teams:
  - id: team-a
    name: Team A
domains:
  - id: domain-a
    name: Domain A
    default_owner: team-a
"#,
    );
    write_file(
        &root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-a
"#,
    );
    write_file(
        &root,
        "physical/nodes/ecu.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-a
"#,
    );
    write_file(
        &root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-a
    function: fn-a
    node: node-a
    domain: domain-a
"#,
    );

    let ok_report = check_project(&root);
    assert_eq!(ok_report.status, CheckStatus::Ok);
    assert_eq!(ok_report.summary.entities.functions, 1);

    write_file(
        &root,
        "arction.yaml",
        r#"
schema_version: 1
paths:
  logical: "../escape/*.yaml"
"#,
    );

    let bad_report = check_project(&root);
    assert_eq!(bad_report.status, CheckStatus::Error);
    assert!(bad_report
        .diagnostics
        .iter()
        .any(|d| d.code == "invalid_glob_pattern" && d.file.as_deref() == Some("arction.yaml")));
}

#[test]
fn manifest_thresholds_unknown_rules_project_slug_link_endpoints_and_numeric_bounds_are_validated()
{
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: Bad Project ID
  name: Bad Project
budgets:
  network:
    warning_pct: 90.0
  power:
    warning_pct: 95.0
    error_pct: 80.0
rules:
  typo_rule: warning
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-a
    name: Team A
domains:
  - id: domain-a
    name: Domain A
    default_owner: team-a
"#,
    );
    write_file(
        root,
        "physical/nodes/ecu.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-a
    voltage_v: -12.0
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
links:
  - id: link-dangling-end
    name: Incomplete Link
    from_node: node-a
    domain: domain-a
"#,
    );

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Error);

    let has = |code: &str, file: &str| {
        report
            .diagnostics
            .iter()
            .any(|d| d.code == code && d.file.as_deref() == Some(file))
    };

    assert!(has("invalid_slug_id", "arction.yaml"));
    // network warning_pct=90 > default error_pct=85, and power warning_pct=95 > error_pct=80
    assert_eq!(
        report
            .diagnostics
            .iter()
            .filter(|d| d.code == "invalid_budget_threshold")
            .count(),
        2
    );
    assert!(has("unknown_rule_code", "arction.yaml"));
    assert!(has("invalid_numeric_value", "physical/nodes/ecu.yaml"));
    assert!(has("invalid_link_endpoints", "physical/networks/net.yaml"));
}
