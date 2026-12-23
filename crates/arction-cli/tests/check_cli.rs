use serde_json::Value;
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

fn create_valid_multifile_project() -> TempDir {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: demo-vehicle
  name: Demo Vehicle E/E
"#,
    );

    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
    github_team: "@org/adas"
  - id: team-platform
    name: Platform Team
    github_team: "@org/platform"
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );

    write_file(
        root,
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-planning
    avg_mbps: 12.5
    peak_mbps: 25.0
"#,
    );

    write_file(
        root,
        "logical/planning.yaml",
        r#"
functions:
  - id: fn-planning
    name: Path Planning
    domain: domain-adas
    owner: team-platform
"#,
    );

    write_file(
        root,
        "physical/nodes/compute.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute Unit
    kind: central_compute
    domain: domain-platform
    voltage_v: 12.0
    partitions:
      - id: part-soc
        name: Application SoC
"#,
    );

    write_file(
        root,
        "physical/nodes/zone.yaml",
        r#"
nodes:
  - id: node-front-zone
    name: Front Zone Controller
    kind: zone_controller
    domain: domain-platform
    voltage_v: 12.0
"#,
    );

    write_file(
        root,
        "physical/networks/backbone.yaml",
        r#"
networks:
  - id: net-eth-backbone
    name: Automotive Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
links:
  - id: link-ccu-eth
    name: CCU to Backbone
    from_node: node-ccu
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-fz-eth
    name: Front Zone to Backbone
    from_node: node-front-zone
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#,
    );

    write_file(
        root,
        "physical/power/rails.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: Main 12V Rail
    voltage_v: 12.0
    max_current_a: 200.0
    domain: domain-platform
power_channels:
  - id: ch-ccu-supply
    name: CCU Supply Channel
    source: rail-12v
    targets:
      - node-ccu
    max_current_a: 40.0
    domain: domain-platform
"#,
    );

    write_file(
        root,
        "allocations/compute.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-soc
    domain: domain-adas
  - id: alloc-planning
    function: fn-planning
    node: node-front-zone
    domain: domain-adas
interface_routes:
  - id: route-objects
    interface: if-objects
    path:
      - link-ccu-eth
      - net-eth-backbone
      - link-fz-eth
    domain: domain-adas
"#,
    );

    dir
}

fn run_arction_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .args(args)
        .output()
        .expect("run arction-cli")
}

#[test]
fn check_valid_multifile_project_succeeds_and_resolves_owners() {
    let project = create_valid_multifile_project();
    let project_path = project.path().to_str().expect("utf8 path");

    let json_output = run_arction_cli(&["check", project_path, "--format", "json"]);
    assert!(
        json_output.status.success(),
        "expected exit 0, stderr: {}, stdout: {}",
        String::from_utf8_lossy(&json_output.stderr),
        String::from_utf8_lossy(&json_output.stdout)
    );

    let report: Value =
        serde_json::from_slice(&json_output.stdout).expect("valid JSON check output");
    assert_eq!(report["schema_version"], 1);
    assert_eq!(report["status"], "ok");
    assert_eq!(report["summary"]["errors"], 0);
    assert_eq!(report["summary"]["warnings"], 0);
    assert_eq!(report["summary"]["entities"]["teams"], 2);
    assert_eq!(report["summary"]["entities"]["domains"], 2);
    assert_eq!(report["summary"]["entities"]["functions"], 2);
    assert_eq!(report["summary"]["entities"]["interfaces"], 1);
    assert_eq!(report["summary"]["entities"]["nodes"], 2);
    assert_eq!(report["summary"]["entities"]["networks"], 1);
    assert_eq!(report["summary"]["entities"]["links"], 2);
    assert_eq!(report["summary"]["entities"]["power_rails"], 1);
    assert_eq!(report["summary"]["entities"]["power_channels"], 1);
    assert_eq!(report["summary"]["entities"]["function_allocations"], 2);
    assert_eq!(report["summary"]["entities"]["interface_routes"], 1);

    // Inherited from domain-adas default_owner -> team-adas
    assert_eq!(report["resolved_owners"]["fn-perception"], "team-adas");
    // Explicit owner override -> team-platform
    assert_eq!(report["resolved_owners"]["fn-planning"], "team-platform");
    assert_eq!(report["resolved_owners"]["node-ccu"], "team-platform");
    assert_eq!(report["diagnostics"].as_array().unwrap().len(), 0);

    let human_output = run_arction_cli(&["check", project_path]);
    assert!(human_output.status.success());
    let human_stdout = String::from_utf8_lossy(&human_output.stdout);
    assert!(human_stdout.contains("OK") || human_stdout.contains("0 errors"));
}

#[test]
fn check_unowned_elements_emit_blocking_errors() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
domains:
  - id: domain-unowned
    name: Unowned Domain
"#,
    );
    write_file(
        root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-no-domain-no-owner
    name: Floating Function
  - id: fn-domain-without-default
    name: Domain Without Default Owner
    domain: domain-unowned
"#,
    );

    let output = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !output.status.success(),
        "expected non-zero exit for unowned elements"
    );

    let report: Value = serde_json::from_slice(&output.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    assert_eq!(report["summary"]["errors"], 2);

    let diags = report["diagnostics"].as_array().unwrap();
    let unowned: Vec<&Value> = diags
        .iter()
        .filter(|d| d["code"] == "unowned_element")
        .collect();
    assert_eq!(unowned.len(), 2);
    assert!(unowned.iter().all(|d| d["severity"] == "error"));
    assert!(unowned.iter().all(|d| d["file"] == "logical/funcs.yaml"));
    let entity_ids: Vec<&str> = unowned
        .iter()
        .filter_map(|d| d["entity_id"].as_str())
        .collect();
    assert!(entity_ids.contains(&"fn-no-domain-no-owner"));
    assert!(entity_ids.contains(&"fn-domain-without-default"));
}

#[test]
fn check_duplicate_ids_and_invalid_slugs_emit_errors_with_file_context() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
"#,
    );
    write_file(
        root,
        "logical/a.yaml",
        r#"
functions:
  - id: shared-slug
    name: Function A
    domain: domain-adas
  - id: Invalid Slug!
    name: Bad Slug Function
    domain: domain-adas
"#,
    );
    write_file(
        root,
        "physical/nodes/b.yaml",
        r#"
nodes:
  - id: shared-slug
    name: Colliding Node
    kind: ecu
    domain: domain-adas
"#,
    );

    let output = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!output.status.success());

    let report: Value = serde_json::from_slice(&output.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let diags = report["diagnostics"].as_array().unwrap();

    let dup = diags
        .iter()
        .find(|d| d["code"] == "duplicate_id")
        .expect("duplicate_id diagnostic");
    assert_eq!(dup["severity"], "error");
    assert_eq!(dup["entity_id"], "shared-slug");
    assert_eq!(dup["file"], "physical/nodes/b.yaml");
    assert!(
        dup["message"].as_str().unwrap().contains("logical/a.yaml"),
        "expected message to mention first definition file, got: {}",
        dup["message"]
    );

    let bad_slug = diags
        .iter()
        .find(|d| d["code"] == "invalid_slug_id")
        .expect("invalid_slug_id diagnostic");
    assert_eq!(bad_slug["severity"], "error");
    assert_eq!(bad_slug["entity_id"], "Invalid Slug!");
    assert_eq!(bad_slug["file"], "logical/a.yaml");
}

#[test]
fn check_invalid_schema_version_and_malformed_yaml_emit_actionable_errors() {
    // 1. Unsupported schema_version
    let bad_ver_dir = TempDir::new().expect("create tempdir");
    write_file(bad_ver_dir.path(), "arction.yaml", "schema_version: 99\n");

    let out_ver = run_arction_cli(&[
        "check",
        bad_ver_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(!out_ver.status.success());
    let report_ver: Value = serde_json::from_slice(&out_ver.stdout).expect("valid JSON");
    assert_eq!(report_ver["status"], "error");
    let diags_ver = report_ver["diagnostics"].as_array().unwrap();
    let ver_diag = diags_ver
        .iter()
        .find(|d| d["code"] == "invalid_schema_version")
        .expect("invalid_schema_version diagnostic");
    assert_eq!(ver_diag["severity"], "error");
    assert_eq!(ver_diag["file"], "arction.yaml");

    // 2. Malformed YAML syntax + wrong schema type in layer files
    let bad_yaml_dir = TempDir::new().expect("create tempdir");
    let root = bad_yaml_dir.path();
    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "logical/syntax.yaml",
        "functions:\n  - id: [unclosed\n",
    );
    write_file(
        root,
        "physical/nodes/wrong_type.yaml",
        r#"
nodes:
  - id: node-bad
    name: Bad Node
    kind: spaceship
"#,
    );

    let out_yaml = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out_yaml.status.success());
    let report_yaml: Value = serde_json::from_slice(&out_yaml.stdout).expect("valid JSON");
    assert_eq!(report_yaml["status"], "error");
    let diags_yaml = report_yaml["diagnostics"].as_array().unwrap();
    assert!(diags_yaml
        .iter()
        .any(|d| d["code"] == "yaml_parse_error" && d["file"] == "logical/syntax.yaml"));
    assert!(diags_yaml
        .iter()
        .any(|d| d["code"] == "yaml_parse_error" && d["file"] == "physical/nodes/wrong_type.yaml"));
}

#[test]
fn check_dangling_cross_file_references_emit_errors_with_file_context() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
  - id: domain-bad
    name: Bad Domain
    default_owner: team-missing
"#,
    );
    write_file(
        root,
        "logical/ifaces.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-missing
    owner: team-missing-2
interfaces:
  - id: if-broken
    name: Broken Interface
    kind: signal
    domain: domain-adas
    producer: fn-missing-producer
    consumers:
      - fn-missing-consumer
"#,
    );
    write_file(
        root,
        "physical/nodes/ecu.yaml",
        r#"
nodes:
  - id: node-ecu
    name: ECU
    kind: ecu
    domain: domain-adas
    partitions:
      - id: part-real
        name: Real Partition
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
links:
  - id: link-broken
    name: Broken Link
    from_node: node-missing-from
    to_node: node-missing-to
    network: net-missing
    domain: domain-adas
"#,
    );
    write_file(
        root,
        "physical/power/pwr.yaml",
        r#"
power_channels:
  - id: ch-broken
    name: Broken Channel
    source: rail-missing
    targets:
      - node-missing-target
    domain: domain-adas
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-broken
    function: fn-missing-alloc
    node: node-ecu
    partition: part-missing
    domain: domain-adas
interface_routes:
  - id: route-broken
    interface: if-missing
    path:
      - link-missing-hop
    domain: domain-adas
"#,
    );

    let output = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!output.status.success());

    let report: Value = serde_json::from_slice(&output.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let diags = report["diagnostics"].as_array().unwrap();
    let dangling: Vec<&Value> = diags
        .iter()
        .filter(|d| d["code"] == "dangling_reference")
        .collect();

    let has_ref = |file: &str, entity: &str, target: &str| {
        dangling.iter().any(|d| {
            d["file"] == file
                && d["entity_id"] == entity
                && d["message"].as_str().unwrap_or("").contains(target)
        })
    };

    assert!(has_ref("teams.yaml", "domain-bad", "team-missing"));
    assert!(has_ref("logical/ifaces.yaml", "fn-a", "domain-missing"));
    assert!(has_ref("logical/ifaces.yaml", "fn-a", "team-missing-2"));
    assert!(has_ref(
        "logical/ifaces.yaml",
        "if-broken",
        "fn-missing-producer"
    ));
    assert!(has_ref(
        "logical/ifaces.yaml",
        "if-broken",
        "fn-missing-consumer"
    ));
    assert!(has_ref(
        "physical/networks/net.yaml",
        "link-broken",
        "node-missing-from"
    ));
    assert!(has_ref(
        "physical/networks/net.yaml",
        "link-broken",
        "node-missing-to"
    ));
    assert!(has_ref(
        "physical/networks/net.yaml",
        "link-broken",
        "net-missing"
    ));
    assert!(has_ref(
        "physical/power/pwr.yaml",
        "ch-broken",
        "rail-missing"
    ));
    assert!(has_ref(
        "physical/power/pwr.yaml",
        "ch-broken",
        "node-missing-target"
    ));
    assert!(has_ref(
        "allocations/alloc.yaml",
        "alloc-broken",
        "fn-missing-alloc"
    ));
    assert!(has_ref(
        "allocations/alloc.yaml",
        "alloc-broken",
        "part-missing"
    ));
    assert!(has_ref(
        "allocations/alloc.yaml",
        "route-broken",
        "if-missing"
    ));
    assert!(has_ref(
        "allocations/alloc.yaml",
        "route-broken",
        "link-missing-hop"
    ));
}

#[test]
fn check_warnings_exit_zero_and_respect_rule_severity_and_custom_globs() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
paths:
  teams: "org/teams.yaml"
  logical: "model/logical/*.yaml"
budgets:
  network:
    warning_pct: 65.0
    error_pct: 80.0
"#,
    );
    write_file(
        root,
        "org/teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
domains:
  - id: domain-misc
    name: Misc Domain
"#,
    );
    write_file(
        root,
        "model/logical/part1.yaml",
        r#"
functions:
  - id: fn-producer
    name: Producer
    domain: domain-misc
    owner: team-adas
interfaces:
  - id: if-unused
    name: Unused Signal
    kind: signal
    owner: team-adas
    producer: fn-producer
    consumers: []
"#,
    );

    let out1 = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out1.status.success(),
        "warnings alone must exit 0, stdout: {}",
        String::from_utf8_lossy(&out1.stdout)
    );
    let out2 = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert_eq!(
        out1.stdout, out2.stdout,
        "JSON output must be deterministic"
    );

    let report: Value = serde_json::from_slice(&out1.stdout).expect("valid JSON");
    assert_eq!(report["status"], "warning");
    assert_eq!(report["summary"]["errors"], 0);
    assert_eq!(report["summary"]["warnings"], 3);

    let diags = report["diagnostics"].as_array().unwrap();
    assert!(diags.iter().any(|d| {
        d["code"] == "domain_missing_default_owner"
            && d["severity"] == "warning"
            && d["file"] == "org/teams.yaml"
            && d["entity_id"] == "domain-misc"
    }));
    assert!(diags.iter().any(|d| {
        d["code"] == "interface_no_consumers"
            && d["severity"] == "warning"
            && d["file"] == "model/logical/part1.yaml"
            && d["entity_id"] == "if-unused"
    }));
    assert!(diags.iter().any(|d| {
        d["code"] == "unallocated_function"
            && d["severity"] == "warning"
            && d["file"] == "model/logical/part1.yaml"
            && d["entity_id"] == "fn-producer"
    }));

    // Escalate domain_missing_default_owner to error and silence interface_no_consumers + unallocated_function
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
paths:
  teams: "org/teams.yaml"
  logical: "model/logical/*.yaml"
rules:
  domain_missing_default_owner: error
  interface_no_consumers: off
  unallocated_function: off
"#,
    );

    let out_escalated = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !out_escalated.status.success(),
        "escalated rule must fail with non-zero exit"
    );
    let escalated: Value = serde_json::from_slice(&out_escalated.stdout).expect("valid JSON");
    assert_eq!(escalated["status"], "error");
    assert_eq!(escalated["summary"]["errors"], 1);
    assert_eq!(escalated["summary"]["warnings"], 0);
}
