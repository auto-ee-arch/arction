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
    kind: central_compute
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
    kind: zone_controller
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

    // Diagnostics included
    let diags = doc["diagnostics"].as_array().unwrap();
    assert!(diags
        .iter()
        .any(|d| d["code"] == "network_budget_warning" && d["entity_id"] == "net-eth-backbone"));

    // Traceability index
    let fn_perc_trace = &doc["traceability"]["fn-perception"];
    assert_eq!(fn_perc_trace["kind"], "logical_function");
    assert!(fn_perc_trace["downstream"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("if-objects")));
    assert!(fn_perc_trace["upstream"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("node-ccu")));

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
    kind: central_compute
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
    kind: zone_controller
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
    kind: central_compute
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
    kind: zone_controller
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
