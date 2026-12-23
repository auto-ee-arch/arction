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
fn empty_layer_yaml_file_loads_cleanly() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(root, "logical/empty.yaml", "   \n");

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Ok);
    assert_eq!(report.summary.errors, 0);
    assert_eq!(report.summary.warnings, 0);
}
