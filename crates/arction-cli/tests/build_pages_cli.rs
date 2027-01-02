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

fn create_pages_fixture_project(with_layout: bool) -> TempDir {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: demo-zonal
  name: Demo Zonal Architecture
  description: Fixture for build-pages compiler tests
power_modes:
  - sleep
  - standby
  - normal
  - peak
budgets:
  network:
    warning_pct: 70.0
    error_pct: 85.0
  power:
    warning_pct: 75.0
    error_pct: 90.0
  compute:
    warning_pct: 70.0
    error_pct: 90.0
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
    compute_demand:
      cpu_cores: 4.0
      ram_mb: 1024.0
      npu_tops: 80.0
  - id: fn-planning
    name: Path Planning
    domain: domain-adas
    owner: team-platform
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 512.0
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-planning
    avg_mbps: 600.0
    peak_mbps: 750.0
"#,
    );

    write_file(
        root,
        "physical/nodes/hardware.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute Unit
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.02
      standby:
        power_w: 10.0
      normal:
        power_w: 60.0
      peak:
        power_w: 90.0
    partitions:
      - id: part-adas
        name: ADAS SoC
        compute_capacity:
          cpu_cores: 8.0
          ram_mb: 2048.0
          npu_tops: 100.0
  - id: node-zcu-front
    name: Front Zone Controller
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.01
      standby:
        power_w: 4.0
      normal:
        power_w: 20.0
      peak:
        power_w: 35.0
    compute_capacity:
      cpu_cores: 4.0
      ram_mb: 1024.0
"#,
    );

    write_file(
        root,
        "physical/networks/backbone.yaml",
        r#"
networks:
  - id: net-eth-backbone
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
links:
  - id: link-ccu-eth
    name: CCU Backbone Link
    from_node: node-ccu
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-zcu-eth
    name: Front Zone Backbone Link
    from_node: node-zcu-front
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#,
    );

    write_file(
        root,
        "physical/power/power.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: 12V Main Rail
    voltage_v: 12.0
    max_current_a: 100.0
    mode_limits:
      sleep:
        max_current_a: 0.2
    domain: domain-platform
power_channels:
  - id: ch-ccu
    name: CCU Power Channel
    source: rail-12v
    targets:
      - node-ccu
    max_current_a: 20.0
    domain: domain-platform
  - id: ch-zcu
    name: Front ZCU Power Channel
    source: rail-12v
    targets:
      - node-zcu-front
    max_current_a: 15.0
    domain: domain-platform
"#,
    );

    write_file(
        root,
        "allocations/allocations.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-adas
    domain: domain-adas
  - id: alloc-planning
    function: fn-planning
    node: node-zcu-front
    domain: domain-adas
interface_routes:
  - id: route-objects
    interface: if-objects
    path:
      - link-ccu-eth
      - net-eth-backbone
      - link-zcu-eth
    domain: domain-adas
"#,
    );

    if with_layout {
        write_file(
            root,
            ".arction/views/communication.layout.yaml",
            r#"
view: communication
nodes:
  node-ccu:
    x: 420.0
    y: 120.0
    width: 260.0
    height: 110.0
  net-eth-backbone:
    x: 180.0
    y: 310.0
"#,
        );
    }

    dir
}

fn run_arction_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .args(args)
        .output()
        .expect("run arction-cli")
}

#[test]
fn build_pages_emits_deterministic_model_json_with_layers_owners_budgets_traceability_and_layouts() {
    let project1 = create_pages_fixture_project(true);
    let project2 = create_pages_fixture_project(true);
    let out_dir1 = TempDir::new().expect("out dir 1");
    let out_dir2 = TempDir::new().expect("out dir 2");

    // --out pointing to a .json file directly
    let out_file1 = out_dir1.path().join("custom/model.json");
    let res1 = run_arction_cli(&[
        "build-pages",
        project1.path().to_str().unwrap(),
        "--out",
        out_file1.to_str().unwrap(),
    ]);
    assert!(
        res1.status.success(),
        "expected exit 0, stderr: {}",
        String::from_utf8_lossy(&res1.stderr)
    );
    assert!(out_file1.is_file(), "expected output model.json file");

    // --out pointing to a directory writes <dir>/model.json
    let res2 = run_arction_cli(&[
        "build-pages",
        project2.path().to_str().unwrap(),
        "--out",
        out_dir2.path().to_str().unwrap(),
    ]);
    assert!(
        res2.status.success(),
        "expected exit 0, stderr: {}",
        String::from_utf8_lossy(&res2.stderr)
    );
    let out_file2 = out_dir2.path().join("model.json");
    assert!(out_file2.is_file(), "expected <dir>/model.json file");

    let raw1 = fs::read_to_string(&out_file1).expect("read model.json 1");
    let raw2 = fs::read_to_string(&out_file2).expect("read model.json 2");
    assert_eq!(
        raw1, raw2,
        "build-pages output must be byte-for-byte deterministic across directories"
    );

    let doc: Value = serde_json::from_str(&raw1).expect("valid JSON");
    assert_eq!(doc["bundle_version"], 1);
    assert_eq!(doc["schema_version"], 1);
    assert_eq!(doc["project"]["id"], "demo-zonal");
    assert_eq!(doc["project"]["name"], "Demo Zonal Architecture");
    assert_eq!(doc["status"], "warning");
    assert_eq!(doc["summary"]["errors"], 0);
    // 750/1000 = 75% (>70% warn) on net-eth-backbone, link-ccu-eth, link-zcu-eth + 80/100 = 80% on part-adas NPU
    assert!(doc["summary"]["warnings"].as_u64().unwrap() >= 4);

    // All four layers present
    assert_eq!(doc["model"]["teams"].as_array().unwrap().len(), 2);
    assert_eq!(doc["model"]["domains"].as_array().unwrap().len(), 2);
    assert_eq!(doc["model"]["functions"].as_array().unwrap().len(), 2);
    assert_eq!(doc["model"]["interfaces"].as_array().unwrap().len(), 1);
    assert_eq!(doc["model"]["nodes"].as_array().unwrap().len(), 2);
    assert_eq!(doc["model"]["networks"].as_array().unwrap().len(), 1);
    assert_eq!(doc["model"]["links"].as_array().unwrap().len(), 2);
    assert_eq!(doc["model"]["power_rails"].as_array().unwrap().len(), 1);
    assert_eq!(doc["model"]["power_channels"].as_array().unwrap().len(), 2);
    assert_eq!(
        doc["model"]["function_allocations"].as_array().unwrap().len(),
        2
    );
    assert_eq!(
        doc["model"]["interface_routes"].as_array().unwrap().len(),
        1
    );

    // Resolved owners
    assert_eq!(doc["resolved_owners"]["fn-perception"], "team-adas");
    assert_eq!(doc["resolved_owners"]["fn-planning"], "team-platform");
    assert_eq!(doc["resolved_owners"]["node-ccu"], "team-platform");

    // Pre-computed Budgets across all PowerModes
    assert_eq!(
        doc["power_modes"],
        serde_json::json!(["sleep", "standby", "normal", "peak"])
    );
    assert_eq!(
        doc["budgets"]["network"]["networks"]["net-eth-backbone"]["peak_utilization_pct"],
        75.0
    );
    assert_eq!(
        doc["budgets"]["network"]["networks"]["net-eth-backbone"]["status"],
        "warning"
    );
    let rail_modes = &doc["budgets"]["power"]["rails"]["rail-12v"]["modes"];
    for mode in ["sleep", "standby", "normal", "peak"] {
        assert!(
            rail_modes[mode]["power_w"].is_number(),
            "expected pre-computed power budget for mode {mode}"
        );
    }
    assert_eq!(
        doc["budgets"]["compute"]["nodes"]["node-ccu"]["partitions"]["part-adas"]["dimensions"]
            ["npu_tops"]["utilization_pct"],
        80.0
    );

    // Problems included
    let problems = doc["problems"].as_array().unwrap();
    assert!(problems
        .iter()
        .any(|d| d["code"] == "network_budget_warning" && d["entity_id"] == "net-eth-backbone"));

    // Traceability index
    let fn_perc_trace = &doc["traceability"]["fn-perception"];
    assert_eq!(fn_perc_trace["kind"], "logical_function");
    assert!(fn_perc_trace["downstream"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("if-objects")));
    let part = &doc["traceability"]["part-adas"];
    assert_eq!(part["kind"], "compute_partition");
    assert_eq!(part["layer"], "physical");
    assert_eq!(part["upstream"], serde_json::json!(["node-ccu"]));
    assert_eq!(part["downstream"], serde_json::json!(["fn-perception"]));
    assert!(part["related"].as_array().unwrap().contains(&serde_json::json!("alloc-perception")));
    let hosts = fn_perc_trace["upstream"].as_array().unwrap();
    assert!(hosts.contains(&serde_json::json!("part-adas")));
    assert!(!hosts.contains(&serde_json::json!("node-ccu")));

    let rail_trace = &doc["traceability"]["rail-12v"];
    assert!(rail_trace["downstream"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("ch-ccu")));

    let net_trace = &doc["traceability"]["net-eth-backbone"];
    assert!(net_trace["downstream"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("if-objects")));
    assert!(net_trace["related"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("link-ccu-eth")));

    // Layout overrides from .arction/views/*.layout.yaml
    let ccu_layout = &doc["layouts"]["communication"]["nodes"]["node-ccu"];
    assert_eq!(ccu_layout["x"], 420.0);
    assert_eq!(ccu_layout["y"], 120.0);
    assert_eq!(ccu_layout["width"], 260.0);
    assert_eq!(ccu_layout["height"], 110.0);
    let net_layout = &doc["layouts"]["communication"]["nodes"]["net-eth-backbone"];
    assert_eq!(net_layout["x"], 180.0);
    assert_eq!(net_layout["y"], 310.0);
}

#[test]
fn build_pages_handles_absent_layouts_filename_inferred_views_and_budget_errors() {
    let project = create_pages_fixture_project(false);
    // Push network demand past 85% error threshold (900 / 1000 = 90%)
    write_file(
        project.path(),
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
  - id: fn-planning
    name: Path Planning
    domain: domain-adas
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-planning
    avg_mbps: 600.0
    peak_mbps: 900.0
"#,
    );

    let out_dir = TempDir::new().expect("out dir");
    let res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "build-pages should still emit model.json for loaded projects with budget errors, stderr: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    let doc: Value =
        serde_json::from_str(&fs::read_to_string(out_dir.path().join("model.json")).unwrap())
            .expect("valid JSON");
    assert_eq!(doc["layouts"], serde_json::json!({}));
    assert_eq!(doc["status"], "error");
    assert!(doc["summary"]["errors"].as_u64().unwrap() >= 1);
    assert_eq!(
        doc["budgets"]["network"]["networks"]["net-eth-backbone"]["status"],
        "error"
    );

    // Layout file omitting explicit `view:` infers view name from filename stem
    write_file(
        project.path(),
        ".arction/views/power.layout.yml",
        r#"
nodes:
  rail-12v:
    x: 10
    y: 20
"#,
    );
    let res_inferred = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(res_inferred.status.success());
    let doc2: Value =
        serde_json::from_str(&fs::read_to_string(out_dir.path().join("model.json")).unwrap())
            .expect("valid JSON");
    assert_eq!(doc2["layouts"]["power"]["view"], "power");
    assert_eq!(doc2["layouts"]["power"]["nodes"]["rail-12v"]["x"], 10.0);
    assert_eq!(doc2["layouts"]["power"]["nodes"]["rail-12v"]["y"], 20.0);
}

#[test]
fn build_pages_fails_cleanly_on_missing_manifest_or_invalid_layout_yaml() {
    let empty_dir = TempDir::new().expect("empty dir");
    let out_dir = TempDir::new().expect("out dir");

    let missing = run_arction_cli(&[
        "build-pages",
        empty_dir.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("arction.yaml"));

    let bad_layout_project = create_pages_fixture_project(false);
    write_file(
        bad_layout_project.path(),
        ".arction/views/communication.layout.yaml",
        r#"
nodes:
  node-ccu:
    x: 100
    y: 200
    width: -50
"#,
    );
    let bad_layout = run_arction_cli(&[
        "build-pages",
        bad_layout_project.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(!bad_layout.status.success());
    let stderr = String::from_utf8_lossy(&bad_layout.stderr);
    assert!(
        stderr.contains("communication.layout.yaml") && stderr.contains("width"),
        "expected actionable layout error, got: {stderr}"
    );
}

#[test]
fn build_pages_accepts_comment_only_layout_yaml_and_rejects_duplicate_empty_layout() {
    let project = create_pages_fixture_project(true);
    let out_dir = TempDir::new().expect("out dir");

    // Comment-only layout YAML should parse cleanly as an empty view layout
    write_file(
        project.path(),
        ".arction/views/logical.layout.yaml",
        "# Baseline auto-layout only — no manual overrides yet\n",
    );
    let ok_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(
        ok_res.status.success(),
        "expected comment-only layout file to succeed, stderr: {}",
        String::from_utf8_lossy(&ok_res.stderr)
    );
    let doc: Value =
        serde_json::from_str(&fs::read_to_string(out_dir.path().join("model.json")).unwrap())
            .expect("valid JSON");
    assert_eq!(doc["layouts"]["logical"]["view"], "logical");
    assert_eq!(doc["layouts"]["logical"]["nodes"], serde_json::json!({}));

    // An empty duplicate .layout.yml for the same view must fail rather than overwrite .layout.yaml
    write_file(project.path(), ".arction/views/communication.layout.yml", "");
    let dup_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(
        !dup_res.status.success(),
        "expected duplicate empty layout file to fail"
    );
    let stderr = String::from_utf8_lossy(&dup_res.stderr);
    assert!(
        stderr.contains("duplicate layout override") && stderr.contains("communication"),
        "expected duplicate layout override error, got: {stderr}"
    );
}

#[test]
fn build_pages_supports_switch_nodes_and_explicit_network_topology() {
    let project = create_pages_fixture_project(false);
    write_file(
        project.path(),
        "physical/nodes/hardware.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.01
      normal:
        power_w: 60.0
    partitions:
      - id: part-adas
        name: ADAS SoC
        compute_capacity:
          cpu_cores: 8.0
          ram_mb: 2048.0
          npu_tops: 100.0
  - id: node-eth-switch
    name: Central Ethernet Switch
    kind: switch
    domain: domain-platform
  - id: node-zcu-front
    name: Front Zone Controller
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.005
      normal:
        power_w: 20.0
    compute_capacity:
      cpu_cores: 4.0
      ram_mb: 1024.0
"#,
    );
    write_file(
        project.path(),
        "physical/networks/backbone.yaml",
        r#"
networks:
  - id: net-eth-backbone
    name: Ethernet Backbone
    technology: automotive_ethernet_10g
    topology: switched
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: net-canfd-zone
    name: Zonal CAN-FD Bus
    technology: can_fd
    topology: bus
    max_bandwidth_mbps: 5.0
    domain: domain-platform
links:
  - id: link-ccu-eth
    name: CCU to Switch
    from_node: node-ccu
    to_node: node-eth-switch
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-zcu-eth
    name: ZCU to Switch
    from_node: node-zcu-front
    to_node: node-eth-switch
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#,
    );

    let out_dir = TempDir::new().expect("out dir");
    let res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "expected build-pages to succeed with switch node and network topology, stderr: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    let doc: Value =
        serde_json::from_str(&fs::read_to_string(out_dir.path().join("model.json")).unwrap())
            .expect("valid JSON");
    assert_eq!(doc["summary"]["errors"], 0);

    let nodes = doc["model"]["nodes"].as_array().unwrap();
    let switch_node = nodes
        .iter()
        .find(|n| n["id"] == "node-eth-switch")
        .expect("switch node in bundle");
    assert_eq!(switch_node["kind"], "switch");

    let networks = doc["model"]["networks"].as_array().unwrap();
    let eth_net = networks
        .iter()
        .find(|n| n["id"] == "net-eth-backbone")
        .expect("eth network in bundle");
    assert_eq!(eth_net["topology"], "switched");
    let can_net = networks
        .iter()
        .find(|n| n["id"] == "net-canfd-zone")
        .expect("can network in bundle");
    assert_eq!(can_net["topology"], "bus");

    // Interface routed through node-eth-switch charges both P2P links and net-eth-backbone once
    assert_eq!(
        doc["budgets"]["network"]["networks"]["net-eth-backbone"]["peak_mbps"],
        750.0
    );
    assert_eq!(
        doc["budgets"]["network"]["links"]["link-ccu-eth"]["peak_mbps"],
        750.0
    );
    assert_eq!(
        doc["budgets"]["network"]["links"]["link-zcu-eth"]["peak_mbps"],
        750.0
    );
}

#[test]
fn build_pages_serializes_integrated_switch_ports_and_inferred_network_topology() {
    let project = TempDir::new().expect("project dir");
    write_file(project.path(), "arction.yaml", "schema_version: 1\n");
    write_file(
        project.path(),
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
        project.path(),
        "physical/nodes/hardware.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        name: ETH0
        technology: ethernet
        phy: 10GBASE-T1
        max_bandwidth_mbps: 10000.0
  - id: node-eth-switch
    name: Integrated Switch
    kind: switch
    parent_node: node-ccu
    domain: domain-platform
    ports:
      - id: p0
        name: P0
        technology: ethernet
        phy: 10GBASE-T1
        max_bandwidth_mbps: 10000.0
      - id: p1
        name: P1
        technology: ethernet
        phy: 1000BASE-T1
        max_bandwidth_mbps: 1000.0
      - id: p2
        name: P2-Spare
        technology: ethernet
        phy: 100BASE-TX
        max_bandwidth_mbps: 100.0
  - id: node-zcu
    name: Zonal Controller
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        name: ETH0
        technology: ethernet
        phy: 1000BASE-T1
        max_bandwidth_mbps: 1000.0
"#,
    );
    write_file(
        project.path(),
        "physical/networks/backbone.yaml",
        r#"
networks:
  - id: net-eth-inferred
    name: Inferred Ethernet
    technology: automotive_ethernet_10g
    max_bandwidth_mbps: 10000.0
    domain: domain-platform
  - id: net-can-inferred
    name: Inferred CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
links:
  - id: link-ccu-sw
    name: Internal Host Link
    from_node: node-ccu
    from_port: eth0
    to_node: node-eth-switch
    to_port: p0
    network: net-eth-inferred
    max_bandwidth_mbps: 10000.0
    domain: domain-platform
  - id: link-zcu-sw
    name: ZCU Uplink
    from_node: node-zcu
    from_port: eth0
    to_node: node-eth-switch
    to_port: p1
    network: net-eth-inferred
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#,
    );

    let out_dir = TempDir::new().expect("out dir");
    let res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "build-pages failed: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    let doc: Value =
        serde_json::from_str(&fs::read_to_string(out_dir.path().join("model.json")).unwrap())
            .expect("valid JSON");
    assert_eq!(doc["summary"]["errors"], 0);

    let nodes = doc["model"]["nodes"].as_array().unwrap();
    let sw = nodes
        .iter()
        .find(|n| n["id"] == "node-eth-switch")
        .expect("integrated switch");
    assert_eq!(sw["parent_node"], "node-ccu");
    assert_eq!(sw["ports"].as_array().unwrap().len(), 3);
    assert_eq!(sw["ports"][2]["phy"], "100BASE-TX");

    let links = doc["model"]["links"].as_array().unwrap();
    let internal = links
        .iter()
        .find(|l| l["id"] == "link-ccu-sw")
        .expect("internal link");
    assert_eq!(internal["from_port"], "eth0");
    assert_eq!(internal["to_port"], "p0");

    // Networks omitting explicit topology must serialize inferred topology in model.json
    let networks = doc["model"]["networks"].as_array().unwrap();
    let eth_net = networks
        .iter()
        .find(|n| n["id"] == "net-eth-inferred")
        .expect("inferred eth");
    assert_eq!(eth_net["topology"], "switched");
    let can_net = networks
        .iter()
        .find(|n| n["id"] == "net-can-inferred")
        .expect("inferred can");
    assert_eq!(can_net["topology"], "bus");
}

#[test]
fn build_pages_with_ui_bundle_directory_assembles_static_site_and_overwrites_placeholder_model() {
    let project = create_pages_fixture_project(true);
    let bundle_dir = TempDir::new().expect("ui bundle dir");
    write_file(
        bundle_dir.path(),
        "index.html",
        "<!doctype html><html><head><script type=\"module\" src=\"./assets/app.js\"></script></head><body><div id=\"root\"></div></body></html>\n",
    );
    write_file(
        bundle_dir.path(),
        "assets/app.js",
        "console.log('arction-pages-ui');\n",
    );
    write_file(bundle_dir.path(), "assets/app.css", "body { margin: 0; }\n");
    write_file(
        bundle_dir.path(),
        "model.json",
        "{\"project\":{\"id\":\"stale-placeholder\"}}\n",
    );

    let out_dir = TempDir::new().expect("site out dir");
    let site_dir = out_dir.path().join("site");
    let res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        bundle_dir.path().to_str().unwrap(),
        "--out",
        site_dir.to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "expected build-pages --ui-bundle <dir> to succeed, stderr: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    assert_eq!(
        fs::read_to_string(site_dir.join("index.html")).expect("read index.html"),
        "<!doctype html><html><head><script type=\"module\" src=\"./assets/app.js\"></script></head><body><div id=\"root\"></div></body></html>\n"
    );
    assert_eq!(
        fs::read_to_string(site_dir.join("assets/app.js")).expect("read app.js"),
        "console.log('arction-pages-ui');\n"
    );
    assert_eq!(
        fs::read_to_string(site_dir.join("assets/app.css")).expect("read app.css"),
        "body { margin: 0; }\n"
    );
    assert!(
        site_dir.join(".nojekyll").is_file(),
        "expected .nojekyll marker for GitHub Pages static assets"
    );

    let model: Value =
        serde_json::from_str(&fs::read_to_string(site_dir.join("model.json")).unwrap())
            .expect("valid compiled model.json");
    assert_eq!(model["project"]["id"], "demo-zonal");
    assert_eq!(
        model["layouts"]["communication"]["nodes"]["node-ccu"]["x"],
        420.0
    );
}

fn create_tar_gz_archive(archive_path: &Path, entries: &[(&str, &[u8])]) {
    let file = fs::File::create(archive_path).expect("create tar.gz");
    let encoder = flate2::write::GzEncoder::new(file, flate2::Compression::default());
    let mut builder = tar::Builder::new(encoder);
    for (entry_path, content) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, *entry_path, *content)
            .expect("append tar entry");
    }
    let encoder = builder.into_inner().expect("finish tar");
    encoder.finish().expect("finish gzip");
}

#[test]
fn build_pages_with_ui_bundle_tar_gz_assembles_site_and_rejects_invalid_or_unsafe_bundles() {
    let project = create_pages_fixture_project(true);
    let tmp = TempDir::new().expect("tmp dir");

    // 1. Valid .tar.gz archive (including leading ./ prefixes as produced by tar -czf ... ./*)
    let valid_archive = tmp.path().join("arction-pages-ui-v0.3.0.tar.gz");
    create_tar_gz_archive(
        &valid_archive,
        &[
            (
                "./index.html",
                b"<!doctype html><html><body><script type=\"module\" src=\"./assets/index.js\"></script></body></html>\n",
            ),
            ("./assets/index.js", b"export const ok = true;\n"),
            ("./assets/index.css", b"html { background: #0b1220; }\n"),
        ],
    );

    let site_dir = tmp.path().join("assembled-site");
    let ok_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        valid_archive.to_str().unwrap(),
        "--out",
        site_dir.to_str().unwrap(),
    ]);
    assert!(
        ok_res.status.success(),
        "expected build-pages --ui-bundle <tar.gz> to succeed, stderr: {}",
        String::from_utf8_lossy(&ok_res.stderr)
    );
    assert!(site_dir.join("index.html").is_file());
    assert_eq!(
        fs::read_to_string(site_dir.join("assets/index.js")).unwrap(),
        "export const ok = true;\n"
    );
    assert_eq!(
        fs::read_to_string(site_dir.join("assets/index.css")).unwrap(),
        "html { background: #0b1220; }\n"
    );
    assert!(site_dir.join(".nojekyll").is_file());
    let model: Value =
        serde_json::from_str(&fs::read_to_string(site_dir.join("model.json")).unwrap())
            .expect("valid model.json");
    assert_eq!(model["project"]["id"], "demo-zonal");

    // 2. Reject --out pointing to a .json file when --ui-bundle is specified
    let bad_out = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        valid_archive.to_str().unwrap(),
        "--out",
        tmp.path().join("model.json").to_str().unwrap(),
    ]);
    assert!(!bad_out.status.success());
    assert!(String::from_utf8_lossy(&bad_out.stderr).contains("directory"));

    // 3. Reject archive missing root index.html
    let missing_index = tmp.path().join("no-index.tar.gz");
    create_tar_gz_archive(&missing_index, &[("assets/app.js", b"console.log(1);\n")]);
    let no_index_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        missing_index.to_str().unwrap(),
        "--out",
        tmp.path().join("site-no-index").to_str().unwrap(),
    ]);
    assert!(!no_index_res.status.success());
    assert!(String::from_utf8_lossy(&no_index_res.stderr).contains("index.html"));

    // 4. Reject archive with path traversal entry
    let evil_archive = tmp.path().join("evil.tar.gz");
    {
        let file = fs::File::create(&evil_archive).expect("create evil tar.gz");
        let encoder = flate2::write::GzEncoder::new(file, flate2::Compression::default());
        let mut builder = tar::Builder::new(encoder);
        let mut header = tar::Header::new_gnu();
        let data = b"pwned";
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        // Write raw path bytes to bypass tar::Builder's client-side check and test extractor defense
        header.as_gnu_mut().unwrap().name[..11].copy_from_slice(b"../evil.txt");
        header.set_cksum();
        builder
            .append(&header, &data[..])
            .expect("append raw evil entry");
        builder.into_inner().unwrap().finish().unwrap();
    }
    let evil_site = tmp.path().join("site-evil");
    let evil_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        evil_archive.to_str().unwrap(),
        "--out",
        evil_site.to_str().unwrap(),
    ]);
    assert!(!evil_res.status.success());
    assert!(
        !tmp.path().join("evil.txt").exists(),
        "path traversal must never write outside output directory"
    );

    // 5. Reject missing --ui-bundle path
    let missing_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        tmp.path().join("does-not-exist.tar.gz").to_str().unwrap(),
        "--out",
        tmp.path().join("site-missing").to_str().unwrap(),
    ]);
    assert!(!missing_res.status.success());

    // 6. Reject archive missing index.html even when --out already contains a stale index.html,
    //    and leave existing --out directory untouched on failure
    write_file(&site_dir, "assets/stale-old.js", "console.log('stale');\n");
    let broken_into_existing = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        missing_index.to_str().unwrap(),
        "--out",
        site_dir.to_str().unwrap(),
    ]);
    assert!(
        !broken_into_existing.status.success(),
        "stale index.html in --out must not mask missing index.html in UI bundle"
    );
    assert!(
        String::from_utf8_lossy(&broken_into_existing.stderr).contains("index.html"),
        "expected index.html error, got: {}",
        String::from_utf8_lossy(&broken_into_existing.stderr)
    );
    assert!(
        site_dir.join("assets/stale-old.js").is_file(),
        "failed assembly must leave existing output directory untouched"
    );

    // 7. Rebuilding with a valid bundle into an existing --out directory clears stale assets
    let rebuild_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        valid_archive.to_str().unwrap(),
        "--out",
        site_dir.to_str().unwrap(),
    ]);
    assert!(
        rebuild_res.status.success(),
        "expected rebuild into existing --out to succeed, stderr: {}",
        String::from_utf8_lossy(&rebuild_res.stderr)
    );
    assert!(
        !site_dir.join("assets/stale-old.js").exists(),
        "successful rebuild must clear stale assets from existing output directory"
    );
    assert!(site_dir.join("assets/index.js").is_file());
    assert!(site_dir.join("model.json").is_file());
}

#[test]
fn build_pages_with_ui_bundle_directory_rejects_overlapping_paths_and_symlinks() {
    let project = create_pages_fixture_project(true);
    let tmp = TempDir::new().expect("tmp dir");
    let bundle_dir = tmp.path().join("dist");
    write_file(&bundle_dir, "index.html", "<!doctype html><html></html>\n");
    write_file(&bundle_dir, "assets/app.js", "console.log('ok');\n");

    // Same directory as --ui-bundle and --out
    let same_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        bundle_dir.to_str().unwrap(),
        "--out",
        bundle_dir.to_str().unwrap(),
    ]);
    assert!(!same_res.status.success());
    assert!(String::from_utf8_lossy(&same_res.stderr).contains("overlap"));

    // --out nested inside --ui-bundle
    let nested_out = bundle_dir.join("site");
    let nested_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        bundle_dir.to_str().unwrap(),
        "--out",
        nested_out.to_str().unwrap(),
    ]);
    assert!(!nested_res.status.success());
    assert!(String::from_utf8_lossy(&nested_res.stderr).contains("overlap"));
    assert!(!nested_out.exists());

    // --out as parent directory containing --ui-bundle
    let parent_res = run_arction_cli(&[
        "build-pages",
        project.path().to_str().unwrap(),
        "--ui-bundle",
        bundle_dir.to_str().unwrap(),
        "--out",
        tmp.path().to_str().unwrap(),
    ]);
    assert!(!parent_res.status.success());
    assert!(String::from_utf8_lossy(&parent_res.stderr).contains("overlap"));
    assert!(bundle_dir.join("index.html").is_file());

    // Reject symlinks inside directory UI bundles (consistent with tar.gz extraction)
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let sym_bundle = tmp.path().join("dist-with-symlink");
        write_file(&sym_bundle, "index.html", "<!doctype html><html></html>\n");
        let outside_file = tmp.path().join("secret.txt");
        fs::write(&outside_file, "secret").expect("write outside file");
        symlink(&outside_file, sym_bundle.join("leak.txt")).expect("create symlink");

        let sym_out = tmp.path().join("site-symlink");
        let sym_res = run_arction_cli(&[
            "build-pages",
            project.path().to_str().unwrap(),
            "--ui-bundle",
            sym_bundle.to_str().unwrap(),
            "--out",
            sym_out.to_str().unwrap(),
        ]);
        assert!(!sym_res.status.success());
        assert!(
            String::from_utf8_lossy(&sym_res.stderr).contains("symlink"),
            "expected symlink rejection error, got: {}",
            String::from_utf8_lossy(&sym_res.stderr)
        );
        assert!(
            !sym_out.exists(),
            "failed symlink bundle must not create output directory"
        );
    }
}

fn run_git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_git_repo(repo: &Path) {
    run_git(repo, &["init", "-b", "main"]);
    run_git(repo, &["config", "user.name", "Arction Test"]);
    run_git(repo, &["config", "user.email", "test@arction.local"]);
}

fn commit_all(repo: &Path, message: &str) -> String {
    run_git(repo, &["add", "-A"]);
    run_git(
        repo,
        &[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            message,
        ],
    );
    run_git(repo, &["rev-parse", "HEAD"])
}

fn collect_rel_files(root: &Path) -> Vec<String> {
    fn walk(base: &Path, cur: &Path, out: &mut Vec<String>) {
        let mut entries: Vec<_> = fs::read_dir(cur)
            .expect("read_dir")
            .map(|e| e.expect("dir entry"))
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let p = entry.path();
            if p.is_dir() {
                walk(base, &p, out);
            } else {
                let rel = p
                    .strip_prefix(base)
                    .expect("strip prefix")
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push(rel);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

#[test]
fn build_pages_compare_generates_deterministic_diff_json_and_manifest_without_wasm_or_historical_models() {
    let project = create_pages_fixture_project(true);
    let root = project.path();
    init_git_repo(root);

    let sha_v1 = commit_all(root, "v1.0.0 baseline");
    run_git(root, &["tag", "v1.0.0"]);

    // Commit 2: modify interface bandwidth (triggers network budget delta & team impact)
    write_file(
        root,
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 4.0
      ram_mb: 1024.0
      npu_tops: 80.0
  - id: fn-planning
    name: Path Planning
    domain: domain-adas
    owner: team-platform
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 512.0
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-planning
    avg_mbps: 650.0
    peak_mbps: 800.0
"#,
    );
    let sha_v1_1 = commit_all(root, "v1.1 increase objects bandwidth");
    run_git(root, &["tag", "release/v1.1"]);
    run_git(root, &["tag", "release-v1.1"]);

    // Commit 3: add a new function and raise bandwidth further
    write_file(
        root,
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 4.0
      ram_mb: 1024.0
      npu_tops: 80.0
  - id: fn-planning
    name: Path Planning
    domain: domain-adas
    owner: team-platform
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 512.0
  - id: fn-fusion
    name: Sensor Fusion
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.0
      ram_mb: 256.0
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-planning
    avg_mbps: 650.0
    peak_mbps: 880.0
"#,
    );
    let sha_head = commit_all(root, "v1.2 add fusion and raise peak bandwidth");

    let out1 = TempDir::new().expect("out1");
    let out2 = TempDir::new().expect("out2");

    let run_compare_build = |out_dir: &Path| {
        run_arction_cli(&[
            "build-pages",
            root.to_str().unwrap(),
            "--compare",
            "v1.0.0",
            "--compare",
            "release/v1.1",
            "--compare",
            "release-v1.1",
            "--compare",
            "v1.0.0",
            "--out",
            out_dir.to_str().unwrap(),
        ])
    };

    let res1 = run_compare_build(out1.path());
    assert!(
        res1.status.success(),
        "expected build-pages --compare to succeed, stderr: {}",
        String::from_utf8_lossy(&res1.stderr)
    );
    let res2 = run_compare_build(out2.path());
    assert!(res2.status.success());

    // Byte-for-byte determinism across runs
    let files1 = collect_rel_files(out1.path());
    let files2 = collect_rel_files(out2.path());
    assert_eq!(files1, files2);
    for rel in &files1 {
        assert_eq!(
            fs::read(out1.path().join(rel)).unwrap(),
            fs::read(out2.path().join(rel)).unwrap(),
            "file {rel} must be byte-for-byte deterministic"
        );
    }

    // Zero WASM and no historical full models
    assert!(
        !files1.iter().any(|f| f.ends_with(".wasm")),
        "must not emit any WASM files: {files1:?}"
    );
    let model_json_files: Vec<_> = files1
        .iter()
        .filter(|f| f.ends_with("model.json"))
        .collect();
    assert_eq!(
        model_json_files,
        vec!["model.json"],
        "must ship only the current model.json and zero historical full models"
    );

    // Verify comparison index manifest and model.json pointer
    let index_raw = fs::read_to_string(out1.path().join("comparisons/index.json"))
        .expect("read comparisons/index.json");
    let index_doc: Value = serde_json::from_str(&index_raw).expect("valid index.json");
    let model_doc: Value =
        serde_json::from_str(&fs::read_to_string(out1.path().join("model.json")).unwrap())
            .expect("valid model.json");

    assert_eq!(index_doc["manifest_version"], 1);
    assert_eq!(index_doc["index_path"], "comparisons/index.json");
    assert_eq!(model_doc["comparisons"], index_doc);

    let pairs = index_doc["pairs"].as_array().expect("pairs array");
    assert_eq!(pairs.len(), 3, "duplicate --compare refs must be deduplicated");
    assert_eq!(pairs[0]["base_ref"], "v1.0.0");
    assert_eq!(pairs[0]["id"], "v1.0.0");
    assert_eq!(pairs[0]["base_commit"], sha_v1);
    assert_eq!(pairs[0]["head_ref"], "current");
    assert_eq!(pairs[0]["head_commit"], sha_head);
    assert_eq!(pairs[0]["diff_path"], "comparisons/v1.0.0/diff.json");
    assert_eq!(pairs[0]["base_schema_version"], 1);
    assert_eq!(pairs[0]["head_schema_version"], 1);
    assert_eq!(pairs[0]["base_status"], "warning");
    assert_eq!(pairs[0]["head_status"], "error");
    assert_eq!(pairs[0]["summary"]["added"], 1);
    assert_eq!(pairs[0]["summary"]["modified"], 1);

    // Slug collision between release/v1.1 and release-v1.1 produces distinct deterministic diff paths
    assert_eq!(pairs[1]["base_ref"], "release/v1.1");
    assert_eq!(pairs[1]["base_commit"], sha_v1_1);
    assert_eq!(pairs[2]["base_ref"], "release-v1.1");
    assert_eq!(pairs[2]["base_commit"], sha_v1_1);
    assert_ne!(pairs[1]["id"], pairs[2]["id"]);
    assert_ne!(pairs[1]["diff_path"], pairs[2]["diff_path"]);

    // Verify diff.json matches `arction-cli diff --format json`
    let v1_diff_path = out1.path().join(pairs[0]["diff_path"].as_str().unwrap());
    let precomputed_diff: Value =
        serde_json::from_str(&fs::read_to_string(&v1_diff_path).unwrap()).expect("valid diff.json");
    let cli_diff_out = run_arction_cli(&[
        "diff",
        "--repo",
        root.to_str().unwrap(),
        "--base",
        "v1.0.0",
        "--head",
        ".",
        "--format",
        "json",
    ]);
    assert!(cli_diff_out.status.success());
    let mut expected_diff: Value =
        serde_json::from_slice(&cli_diff_out.stdout).expect("valid cli diff json");
    expected_diff["head"] = Value::String("current".to_string());
    assert_eq!(precomputed_diff, expected_diff);

    // Invalid ref fails cleanly
    let bad_out = TempDir::new().expect("bad out");
    let bad_res = run_arction_cli(&[
        "build-pages",
        root.to_str().unwrap(),
        "--compare",
        "nonexistent-tag-999",
        "--out",
        bad_out.path().to_str().unwrap(),
    ]);
    assert!(!bad_res.status.success());
    assert!(String::from_utf8_lossy(&bad_res.stderr).contains("nonexistent-tag-999"));
}

#[test]
fn build_pages_compare_supports_cross_schema_v1_to_v2_comm_tsn_diagnostics_reprogramming_and_ui_bundle() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();
    init_git_repo(root);

    // Commit 1: schema_version: 1 baseline
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: cross-schema-pages
  name: Cross Schema Pages Demo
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
  - id: team-body
    name: Body Team
    github_team: "@org/body"
  - id: team-platform
    name: Platform Team
    github_team: "@org/platform"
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
    write_file(
        root,
        "logical/core.yaml",
        r#"
functions:
  - id: fn-cam
    name: Camera
    domain: domain-adas
  - id: fn-zcu
    name: ZCU App
    domain: domain-body
  - id: fn-ccu
    name: CCU App
    domain: domain-platform
interfaces:
  - id: if-speed
    name: Speed Signal
    kind: signal
    domain: domain-adas
    producer: fn-cam
    consumers: [fn-zcu]
    payload_bytes: 8
    rate_hz: 50
  - id: if-video
    name: Camera Stream
    kind: signal
    domain: domain-adas
    producer: fn-cam
    consumers: [fn-ccu]
    bandwidth_mbps: 100.0
    vlan_id: 10
    priority: 5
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
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-cam
    name: Front Camera
    kind: sensor
    domain: domain-adas
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: { vlan_network: net-eth, tagged_vlans: [10] }
      - id: eth1
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: { vlan_network: net-eth, tagged_vlans: [10] }
  - id: node-zcu
    name: Front ZCU
    kind: ecu
    domain: domain-body
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: { vlan_network: net-eth, tagged_vlans: [10] }
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: { vlan_network: net-eth, tagged_vlans: [10] }
      - id: eth1
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: { vlan_network: net-eth, tagged_vlans: [10] }
  - id: node-latch
    name: Door Latch
    kind: actuator
    domain: domain-body
"#,
    );
    write_file(
        root,
        "physical/networks/nets.yaml",
        r#"
networks:
  - id: net-canfd
    name: Front CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: net-lin
    name: Door LIN
    technology: lin
    max_bandwidth_mbps: 0.0192
    domain: domain-body
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - { id: 10, name: Main }
links:
  - id: link-cam-can
    name: Cam CAN
    from_node: node-cam
    network: net-canfd
    domain: domain-platform
  - id: link-zcu-can
    name: ZCU CAN
    from_node: node-zcu
    network: net-canfd
    domain: domain-platform
  - id: link-zcu-lin
    name: ZCU LIN
    from_node: node-zcu
    network: net-lin
    domain: domain-body
  - id: link-latch-lin
    name: Latch LIN
    from_node: node-latch
    network: net-lin
    domain: domain-body
  - id: link-cam-ccu-primary
    name: Cam CCU Primary
    from_node: node-cam
    from_port: eth0
    to_node: node-ccu
    to_port: eth0
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-cam-ccu-backup
    name: Cam CCU Backup
    from_node: node-cam
    from_port: eth1
    to_node: node-ccu
    to_port: eth1
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-zcu-ccu
    name: ZCU CCU Eth
    from_node: node-zcu
    from_port: eth0
    to_node: node-ccu
    to_port: eth0
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - { id: alloc-cam, function: fn-cam, node: node-cam, domain: domain-adas }
  - { id: alloc-zcu, function: fn-zcu, node: node-zcu, domain: domain-body }
  - { id: alloc-ccu, function: fn-ccu, node: node-ccu, domain: domain-platform }
interface_routes:
  - id: route-video
    interface: if-video
    path: [link-cam-ccu-primary]
    domain: domain-adas
"#,
    );
    commit_all(root, "v1 baseline");
    run_git(root, &["tag", "v1-baseline"]);

    // Commit 2: schema_version: 2 with communication entities, TSN, diagnostics, Reprogramming Budget
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 2
project:
  id: cross-schema-pages
  name: Cross Schema Pages Demo
budgets:
  reprogramming:
    efficiency: 0.5
    warning_pct: 80.0
    error_pct: 100.0
"#,
    );
    write_file(
        root,
        "logical/core.yaml",
        r#"
functions:
  - id: fn-cam
    name: Camera
    domain: domain-adas
  - id: fn-zcu
    name: ZCU App
    domain: domain-body
  - id: fn-ccu
    name: CCU App
    domain: domain-platform
  - id: fn-latch
    name: Latch Control
    domain: domain-body
interfaces:
  - id: if-speed
    name: Speed Signal
    kind: signal
    domain: domain-adas
    producer: fn-cam
    consumers: [fn-zcu]
    payload_bytes: 8
    rate_hz: 50
    data_elements:
      - { id: de-speed, name: Speed, type: uint, length_bits: 16 }
  - id: if-latch
    name: Latch Command
    kind: signal
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-latch]
    payload_bytes: 2
    rate_hz: 10
    data_elements:
      - { id: de-latch, name: LatchState, type: uint, length_bits: 8 }
  - id: if-video
    name: Camera Stream
    kind: signal
    domain: domain-adas
    producer: fn-cam
    consumers: [fn-ccu]
    bandwidth_mbps: 100.0
    vlan_id: 10
    priority: 5
    tsn_stream: { stream_id: "0x0101", traffic_class: 5 }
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
    );
    let write_v2_nodes = |image_mb: f64| {
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            &format!(
                r#"
nodes:
  - id: node-tester
    name: OBD Tester
    kind: ecu
    domain: domain-platform
    diagnostics:
      role: tester
      doip: {{ logical_address: 0x0E80 }}
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 100
        ethernet: {{ vlan_network: net-eth, tagged_vlans: [10] }}
  - id: node-cam
    name: Front Camera
    kind: sensor
    domain: domain-adas
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet:
          vlan_network: net-eth
          tagged_vlans: [10]
          gptp_role: slave
          tsn:
            qbv:
              cycle_us: 1000
              gates:
                - {{ queue: 5, open_us: 0, close_us: 300 }}
            cbs:
              - {{ queue: 5, idle_slope_pct: 30 }}
      - id: eth1
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: {{ vlan_network: net-eth, tagged_vlans: [10], gptp_role: slave }}
  - id: node-zcu
    name: Front ZCU
    kind: ecu
    domain: domain-body
    diagnostics:
      role: node
      doip: {{ logical_address: 0x1002 }}
      uds:
        services: ["0x10", "0x22", "0x34"]
        sessions: [default, programming]
      reprogramming:
        image_mb: {image_mb}
        max_time_min: 10.0
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: {{ vlan_network: net-eth, tagged_vlans: [10], gptp_role: slave }}
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    diagnostics:
      role: gateway
      doip: {{ logical_address: 0x1001, routing_activation: [default] }}
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: {{ vlan_network: net-eth, tagged_vlans: [10], gptp_role: master }}
      - id: eth1
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: {{ vlan_network: net-eth, tagged_vlans: [10], gptp_role: master }}
      - id: eth2
        technology: ethernet
        max_bandwidth_mbps: 100
        ethernet: {{ vlan_network: net-eth, tagged_vlans: [10], gptp_role: passive }}
      - id: eth3
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet: {{ vlan_network: net-eth, tagged_vlans: [10], gptp_role: master }}
  - id: node-latch
    name: Door Latch
    kind: actuator
    domain: domain-body
"#
            ),
        );
    };
    write_v2_nodes(1000.0);
    write_file(
        root,
        "physical/networks/nets.yaml",
        r#"
networks:
  - id: net-canfd
    name: Front CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: net-lin
    name: Door LIN
    technology: lin
    max_bandwidth_mbps: 0.0192
    domain: domain-body
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      gptp:
        domain: 0
        grandmaster_node: node-ccu
      vlans:
        - { id: 10, name: Main, subnet: 10.10.0.0/24 }
      queues:
        - { id: 5, name: Video, vlan_id: 10 }
links:
  - id: link-cam-can
    name: Cam CAN
    from_node: node-cam
    network: net-canfd
    domain: domain-platform
  - id: link-zcu-can
    name: ZCU CAN
    from_node: node-zcu
    network: net-canfd
    domain: domain-platform
  - id: link-zcu-lin
    name: ZCU LIN
    from_node: node-zcu
    network: net-lin
    domain: domain-body
  - id: link-latch-lin
    name: Latch LIN
    from_node: node-latch
    network: net-lin
    domain: domain-body
  - id: link-cam-ccu-primary
    name: Cam CCU Primary
    from_node: node-cam
    from_port: eth0
    to_node: node-ccu
    to_port: eth0
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-cam-ccu-backup
    name: Cam CCU Backup
    from_node: node-cam
    from_port: eth1
    to_node: node-ccu
    to_port: eth1
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-zcu-ccu
    name: ZCU CCU Eth
    from_node: node-zcu
    from_port: eth0
    to_node: node-ccu
    to_port: eth3
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-tester-ccu
    name: Tester OBD Link
    from_node: node-tester
    from_port: eth0
    to_node: node-ccu
    to_port: eth2
    max_bandwidth_mbps: 100.0
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - { id: alloc-cam, function: fn-cam, node: node-cam, domain: domain-adas }
  - { id: alloc-zcu, function: fn-zcu, node: node-zcu, domain: domain-body }
  - { id: alloc-ccu, function: fn-ccu, node: node-ccu, domain: domain-platform }
  - { id: alloc-latch, function: fn-latch, node: node-latch, domain: domain-body }
interface_routes:
  - id: route-video
    interface: if-video
    path: [link-cam-ccu-primary]
    redundant_paths:
      - [link-cam-ccu-backup]
    frer:
      replication_node: node-cam
      elimination_node: node-ccu
      max_differential_delay_us: 2000
      sequence_recovery:
        algorithm: vector
        history_length: 32
        reset_timeout_ms: 50
    domain: domain-adas
diagnostic_routes:
  - id: droute-zcu
    tester: node-tester
    target: node-zcu
    path: [link-tester-ccu, link-zcu-ccu]
    domain: domain-body
"#,
    );
    let write_v2_comm = |can_id: &str| {
        write_file(
            root,
            "communication/comm.yaml",
            &format!(
                r#"
pdus:
  - id: pdu-speed
    name: Speed PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - {{ element: de-speed, start_bit: 0, byte_order: little_endian }}
  - id: pdu-latch
    name: Latch PDU
    length_kind: fixed
    length_bytes: 2
    mappings:
      - {{ element: de-latch, start_bit: 0, byte_order: little_endian }}
  - id: pdu-video
    name: Video PDU
    length_kind: variable
    max_length_bytes: 1400
    mappings:
      - {{ interface: if-video, start_bit: 0, byte_order: little_endian }}
frames:
  - id: frame-speed
    name: Speed Frame
    network: net-canfd
    pdu: pdu-speed
    length_bytes: 8
    can_id: {can_id}
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-cam
  - id: frame-latch
    name: Latch Frame
    network: net-lin
    pdu: pdu-latch
    length_bytes: 2
    frame_id: 0x10
    publisher: node-zcu
schedule_tables:
  - id: sched-lin
    name: Door LIN Schedule
    network: net-lin
    slots:
      - {{ frame: frame-latch, delay_ms: 20 }}
socket_connections:
  - id: sock-video
    name: Camera Stream Socket
    protocol: udp
    network: net-eth
    vlan_id: 10
    priority: 5
    pdus: [pdu-video]
    provider: {{ node: node-cam, ip: 10.10.0.2, l4_port: 5000 }}
    consumers:
      - {{ node: node-ccu, ip: 10.10.0.1, l4_port: 5000 }}
service_bindings:
  - id: sb-body
    name: Body SOME/IP
    interface: if-body-svc
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider: {{ node: node-zcu, ip: 10.10.0.3, l4_port: 30500, l4_protocol: udp }}
    consumers:
      - {{ node: node-ccu, ip: 10.10.0.1, l4_port: dynamic, l4_protocol: udp, major_version: 1 }}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
"#
            ),
        );
    };
    write_v2_comm("0x100");
    commit_all(root, "v2 baseline");
    run_git(root, &["tag", "v2-baseline"]);

    // Commit 3: bump reprogramming image_mb (4000 MB over 100 Mbps @ 0.5 eff => 10.67 min > 10 min error)
    // and change TSN max_differential_delay_us (2000 -> 2500)
    write_v2_nodes(4000.0);
    let alloc_updated = fs::read_to_string(root.join("allocations/alloc.yaml"))
        .unwrap()
        .replace(
            "max_differential_delay_us: 2000",
            "max_differential_delay_us: 2500",
        );
    write_file(root, "allocations/alloc.yaml", &alloc_updated);
    commit_all(root, "v2.1 update reprogramming and TSN delay");
    run_git(root, &["tag", "v2.1-reprog"]);

    // Commit 4: change frame-speed CAN ID only (owned by team-platform -> indirectly impacts consumer team-body and producer team-adas)
    write_v2_comm("0x120");
    commit_all(root, "v2.2 change CAN frame ID");

    // Assemble full Pages site with --ui-bundle and --compare
    let tmp = TempDir::new().expect("tmp");
    let ui_bundle = tmp.path().join("ui-dist");
    write_file(&ui_bundle, "index.html", "<!doctype html><html><body>OK</body></html>\n");
    write_file(&ui_bundle, "assets/app.js", "console.log('pages');\n");
    let site_dir = tmp.path().join("site");

    let res = run_arction_cli(&[
        "build-pages",
        root.to_str().unwrap(),
        "--ui-bundle",
        ui_bundle.to_str().unwrap(),
        "--compare",
        "v1-baseline",
        "--compare",
        "v2-baseline",
        "--compare",
        "v2.1-reprog",
        "--out",
        site_dir.to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "build-pages --ui-bundle --compare failed: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    assert!(site_dir.join("index.html").is_file());
    assert!(site_dir.join(".nojekyll").is_file());
    assert!(site_dir.join("model.json").is_file());
    assert!(site_dir.join("comparisons/index.json").is_file());
    assert!(site_dir.join("comparisons/v1-baseline/diff.json").is_file());
    assert!(site_dir.join("comparisons/v2-baseline/diff.json").is_file());
    assert!(site_dir.join("comparisons/v2.1-reprog/diff.json").is_file());

    let index_doc: Value = serde_json::from_str(
        &fs::read_to_string(site_dir.join("comparisons/index.json")).unwrap(),
    )
    .unwrap();
    let pairs = index_doc["pairs"].as_array().unwrap();
    assert_eq!(pairs.len(), 3);
    assert_eq!(pairs[0]["base_schema_version"], 1);
    assert_eq!(pairs[0]["head_schema_version"], 2);
    assert_eq!(pairs[1]["base_schema_version"], 2);
    assert_eq!(pairs[1]["head_schema_version"], 2);
    assert_eq!(pairs[2]["base_schema_version"], 2);
    assert_eq!(pairs[2]["head_schema_version"], 2);

    // Pair 0 (v1 -> v2 cross-schema): communication entities, TSN, diagnostics, Reprogramming Budget
    let v1_diff: Value = serde_json::from_str(
        &fs::read_to_string(site_dir.join("comparisons/v1-baseline/diff.json")).unwrap(),
    )
    .unwrap();
    let v1_entities = v1_diff["entities"].as_array().unwrap();
    for expected_kind in [
        "pdu",
        "frame",
        "schedule_table",
        "socket_connection",
        "service_binding",
        "diagnostic_route",
    ] {
        assert!(
            v1_entities.iter().any(|e| e["kind"] == expected_kind && e["change"] == "added"),
            "cross-schema v1->v2 diff must include added {expected_kind}"
        );
    }
    let video_entity = v1_entities
        .iter()
        .find(|e| e["id"] == "if-video")
        .expect("if-video diff");
    assert!(video_entity["field_changes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|fc| fc["field"].as_str().unwrap().starts_with("tsn_stream")));
    assert!(
        !v1_diff["budgets"]["reprogramming"].as_array().unwrap().is_empty(),
        "v1->v2 diff must report added Reprogramming Budget deltas"
    );

    // Pair 1 (v2 -> v2.1): Reprogramming Budget delta, TSN FRER field diff, Frame CAN ID impact
    let v2_diff: Value = serde_json::from_str(
        &fs::read_to_string(site_dir.join("comparisons/v2-baseline/diff.json")).unwrap(),
    )
    .unwrap();
    let reprog = v2_diff["budgets"]["reprogramming"].as_array().unwrap();
    let zcu_reprog = reprog
        .iter()
        .find(|r| r["node_id"] == "node-zcu")
        .expect("node-zcu reprogramming delta");
    assert_eq!(zcu_reprog["before_status"], "ok");
    assert_eq!(zcu_reprog["after_status"], "error");
    assert_eq!(zcu_reprog["state_change"], "introduced_error");
    assert!(zcu_reprog["delta_estimated_time_min"].as_f64().unwrap() > 0.0);

    let route_diff = v2_diff["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "route-video")
        .expect("route-video diff");
    assert!(route_diff["field_changes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|fc| fc["field"] == "frer.max_differential_delay_us"
            && fc["before"] == 2000
            && fc["after"] == 2500));

    assert!(
        !v2_diff["direct_changes"].as_array().unwrap().is_empty(),
        "expected direct team changes"
    );

    // Pair 2 (v2.1-reprog -> current): Frame CAN ID change owned by team-platform impacts consumer team-body with causal reason
    let v2_1_diff: Value = serde_json::from_str(
        &fs::read_to_string(site_dir.join("comparisons/v2.1-reprog/diff.json")).unwrap(),
    )
    .unwrap();
    let direct_teams = v2_1_diff["direct_changes"].as_array().unwrap();
    assert_eq!(direct_teams.len(), 1);
    assert_eq!(direct_teams[0]["team_id"], "team-platform");
    let impacted_teams = v2_1_diff["impacted_teams"].as_array().unwrap();
    let body_impact = impacted_teams
        .iter()
        .find(|t| t["team_id"] == "team-body")
        .expect("team-body must be indirectly impacted by Frame CAN ID change");
    assert!(body_impact["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["via_entity_id"] == "frame-speed"
            && r["reason"].as_str().unwrap().contains("Frame ID")));
}

#[test]
fn build_pages_compare_avoids_index_json_manifest_collision() {
    let project = create_pages_fixture_project(false);
    let root = project.path();
    init_git_repo(root);
    commit_all(root, "baseline");
    run_git(root, &["tag", "index.json"]);

    let out = TempDir::new().expect("out");
    let res = run_arction_cli(&[
        "build-pages",
        root.to_str().unwrap(),
        "--compare",
        "index.json",
        "--out",
        out.path().to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "build-pages --compare index.json must succeed without colliding with comparisons/index.json, stderr: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    let index_path = out.path().join("comparisons/index.json");
    assert!(index_path.is_file(), "comparisons/index.json must be a regular file");
    let index_doc: Value =
        serde_json::from_str(&fs::read_to_string(&index_path).unwrap()).expect("valid index.json");
    let pairs = index_doc["pairs"].as_array().expect("pairs array");
    assert_eq!(pairs.len(), 1);
    let id = pairs[0]["id"].as_str().expect("pair id");
    assert!(
        id.starts_with("index.json-") && id.len() == "index.json-".len() + 8,
        "expected hashed id for reserved slug 'index.json', got '{id}'"
    );
    let diff_path = out.path().join(pairs[0]["diff_path"].as_str().expect("diff_path"));
    assert!(diff_path.is_file(), "expected diff.json at {}", diff_path.display());
}
