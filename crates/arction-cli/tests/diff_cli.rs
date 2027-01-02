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

fn run_arction_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .args(args)
        .output()
        .expect("run arction-cli")
}

fn write_base_project(root: &Path) {
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: diff-demo
  name: Diff Demo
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
    github_team: "@auto-ee/body"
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
    write_file(
        root,
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 1024.0
  - id: fn-hmi
    name: HMI Display
    domain: domain-body
    compute_demand:
      cpu_cores: 1.0
      ram_mb: 512.0
  - id: fn-legacy
    name: Legacy Diagnostics
    domain: domain-body
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-hmi
    avg_mbps: 20.0
    peak_mbps: 40.0
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 30.0
      peak:
        power_w: 45.0
    compute_capacity:
      cpu_cores: 8.0
      ram_mb: 8192.0
  - id: node-zone
    name: Front Zone
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
      peak:
        power_w: 15.0
    compute_capacity:
      cpu_cores: 4.0
      ram_mb: 2048.0
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 100.0
    domain: domain-platform
links:
  - id: link-ccu-eth
    name: CCU Ethernet Link
    from_node: node-ccu
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-zone-eth
    name: Zone Ethernet Link
    from_node: node-zone
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "physical/power/power.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: Main 12V Rail
    voltage_v: 12.0
    max_power_w: 120.0
    domain: domain-platform
power_channels:
  - id: ch-shared
    name: Shared 12V Channel
    source: rail-12v
    targets:
      - node-ccu
      - node-zone
    max_power_w: 80.0
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    domain: domain-adas
  - id: alloc-hmi
    function: fn-hmi
    node: node-zone
    domain: domain-body
  - id: alloc-legacy
    function: fn-legacy
    node: node-zone
    domain: domain-body
"#,
    );
}

#[test]
fn diff_directories_detects_entity_additions_modifications_and_removals_across_all_layers() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let head_dir = TempDir::new().expect("create head tempdir");

    write_base_project(base_dir.path());
    write_base_project(head_dir.path());

    // Governance layer: add a new team
    write_file(
        head_dir.path(),
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
    github_team: "@auto-ee/adas"
  - id: team-body
    name: Body Team
    github_team: "@auto-ee/body"
  - id: team-platform
    name: Platform Team
    github_team: "@auto-ee/platform"
  - id: team-powertrain
    name: Powertrain Team
    github_team: "@auto-ee/powertrain"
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

    // Logical layer: remove fn-legacy, modify if-objects bandwidth, add fn-planner
    write_file(
        head_dir.path(),
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 1024.0
  - id: fn-hmi
    name: HMI Display
    domain: domain-body
    compute_demand:
      cpu_cores: 1.0
      ram_mb: 512.0
  - id: fn-planner
    name: Path Planner
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
      ram_mb: 512.0
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-hmi
    avg_mbps: 30.0
    peak_mbps: 60.0
"#,
    );

    // Physical layer: modify node-ccu power draw, add a CAN network
    write_file(
        head_dir.path(),
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 35.0
      peak:
        power_w: 55.0
    compute_capacity:
      cpu_cores: 8.0
      ram_mb: 8192.0
  - id: node-zone
    name: Front Zone
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
      peak:
        power_w: 15.0
    compute_capacity:
      cpu_cores: 4.0
      ram_mb: 2048.0
"#,
    );
    write_file(
        head_dir.path(),
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: net-can-body
    name: Body CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-body
links:
  - id: link-ccu-eth
    name: CCU Ethernet Link
    from_node: node-ccu
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-zone-eth
    name: Zone Ethernet Link
    from_node: node-zone
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
"#,
    );

    // Allocation layer: remove alloc-legacy, add alloc-planner
    write_file(
        head_dir.path(),
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    domain: domain-adas
  - id: alloc-hmi
    function: fn-hmi
    node: node-zone
    domain: domain-body
  - id: alloc-planner
    function: fn-planner
    node: node-ccu
    domain: domain-adas
"#,
    );

    let output = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);

    assert!(
        output.status.success(),
        "expected diff exit 0, stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let report: Value = serde_json::from_slice(&output.stdout).expect("valid JSON diff report");
    let entities = report["entities"].as_array().expect("entities array");

    let find_entity = |kind: &str, id: &str| {
        entities
            .iter()
            .find(|e| e["kind"] == kind && e["id"] == id)
            .unwrap_or_else(|| panic!("expected entity {kind}:{id} in {entities:#?}"))
    };

    // Governance addition
    let team_pt = find_entity("team", "team-powertrain");
    assert_eq!(team_pt["layer"], "governance");
    assert_eq!(team_pt["change"], "added");

    // Logical addition, modification, removal
    let fn_planner = find_entity("logical_function", "fn-planner");
    assert_eq!(fn_planner["layer"], "logical");
    assert_eq!(fn_planner["change"], "added");

    let fn_legacy = find_entity("logical_function", "fn-legacy");
    assert_eq!(fn_legacy["layer"], "logical");
    assert_eq!(fn_legacy["change"], "removed");

    let if_objects = find_entity("interface", "if-objects");
    assert_eq!(if_objects["layer"], "logical");
    assert_eq!(if_objects["change"], "modified");
    let field_names: Vec<&str> = if_objects["field_changes"]
        .as_array()
        .expect("field_changes array")
        .iter()
        .filter_map(|fc| fc["field"].as_str())
        .collect();
    assert_eq!(field_names, vec!["avg_mbps", "peak_mbps"]);

    // Physical addition and modification
    let net_can = find_entity("network", "net-can-body");
    assert_eq!(net_can["layer"], "physical");
    assert_eq!(net_can["change"], "added");

    let node_ccu = find_entity("node", "node-ccu");
    assert_eq!(node_ccu["layer"], "physical");
    assert_eq!(node_ccu["change"], "modified");

    // Allocation addition and removal
    let alloc_planner = find_entity("function_allocation", "alloc-planner");
    assert_eq!(alloc_planner["layer"], "allocation");
    assert_eq!(alloc_planner["change"], "added");

    let alloc_legacy = find_entity("function_allocation", "alloc-legacy");
    assert_eq!(alloc_legacy["layer"], "allocation");
    assert_eq!(alloc_legacy["change"], "removed");

    // Summary counts match exact number of entity changes
    assert_eq!(report["summary"]["added"], 4);
    assert_eq!(report["summary"]["modified"], 2);
    assert_eq!(report["summary"]["removed"], 2);

    // Identical base and head produces empty diff
    let same_out = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        base_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(same_out.status.success());
    let same_report: Value = serde_json::from_slice(&same_out.stdout).expect("valid JSON");
    assert_eq!(same_report["entities"].as_array().unwrap().len(), 0);
    assert_eq!(same_report["summary"]["added"], 0);
    assert_eq!(same_report["summary"]["modified"], 0);
    assert_eq!(same_report["summary"]["removed"], 0);
}

fn assert_approx(actual: f64, expected: f64, context: &str) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "{context}: expected {expected}, got {actual}"
    );
}

#[test]
fn diff_computes_network_power_and_compute_budget_deltas_and_status_transitions() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let head_dir = TempDir::new().expect("create head tempdir");

    // Base project:
    // - net-eth (100 Mbps): if-objects peak 40 Mbps (40% -> Ok)
    // - net-can (10 Mbps): if-diag peak 7.5 Mbps (75% -> Warning, since default warn > 70%)
    // - ch-shared (80 W max, sleep mode limit 0.5 A = 6 W at 12V):
    //     base sleep: node-ccu 0.4 A (4.8 W) + node-zone 0.2 A (2.4 W) = 0.6 A / 0.5 A = 120% -> Error
    //     base peak: node-ccu 45 W + node-zone 15 W = 60 W / 80 W = 75% -> Ok
    // - node-ccu (cpu_cores: 8.0) with partition part-adas (cpu_cores: 4.0):
    //     base: fn-perception uses 2.0 cores -> part-adas 50% (Ok), node-ccu 25% (Ok)
    let write_common_manifest_and_teams = |root: &Path| {
        write_file(
            root,
            "arction.yaml",
            r#"
schema_version: 1
project:
  id: budget-delta-demo
  name: Budget Delta Demo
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
    github_team: "@auto-ee/body"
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
        write_file(
            root,
            "physical/networks/net.yaml",
            r#"
networks:
  - id: net-eth
    name: Ethernet Backbone
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: net-can
    name: Body CAN-FD
    max_bandwidth_mbps: 10.0
    domain: domain-body
links:
  - id: link-ccu-eth
    name: CCU Eth Link
    from_node: node-ccu
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-zone-eth
    name: Zone Eth Link
    from_node: node-zone
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-zone-can
    name: Zone CAN Link
    from_node: node-zone
    network: net-can
    max_bandwidth_mbps: 10.0
    domain: domain-body
  - id: link-door-can
    name: Door CAN Link
    from_node: node-door
    network: net-can
    max_bandwidth_mbps: 10.0
    domain: domain-body
"#,
        );
        write_file(
            root,
            "physical/power/power.yaml",
            r#"
power_rails:
  - id: rail-12v
    name: Main 12V Rail
    voltage_v: 12.0
    max_power_w: 120.0
    domain: domain-platform
power_channels:
  - id: ch-shared
    name: Shared 12V Channel
    source: rail-12v
    targets:
      - node-ccu
      - node-zone
    max_power_w: 80.0
    mode_limits:
      sleep:
        max_current_a: 0.5
    domain: domain-platform
"#,
        );
    };

    write_common_manifest_and_teams(base_dir.path());
    write_common_manifest_and_teams(head_dir.path());

    // Base logical, nodes, allocations
    write_file(
        base_dir.path(),
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 1024.0
  - id: fn-hmi
    name: HMI
    domain: domain-body
    compute_demand:
      cpu_cores: 1.0
  - id: fn-door
    name: Door Control
    domain: domain-body
    compute_demand:
      cpu_cores: 0.5
interfaces:
  - id: if-objects
    name: Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-hmi
    avg_mbps: 20.0
    peak_mbps: 40.0
  - id: if-diag
    name: Door Diag
    kind: service
    domain: domain-body
    producer: fn-hmi
    consumers:
      - fn-door
    avg_mbps: 5.0
    peak_mbps: 7.5
"#,
    );
    write_file(
        base_dir.path(),
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.4
      normal:
        power_w: 30.0
      peak:
        power_w: 45.0
    compute_capacity:
      cpu_cores: 8.0
      ram_mb: 8192.0
    partitions:
      - id: part-adas
        name: ADAS SoC
        compute_capacity:
          cpu_cores: 4.0
          ram_mb: 4096.0
  - id: node-zone
    name: Front Zone
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.2
      normal:
        power_w: 10.0
      peak:
        power_w: 15.0
    compute_capacity:
      cpu_cores: 4.0
  - id: node-door
    name: Door ECU
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 2.0
"#,
    );
    write_file(
        base_dir.path(),
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-adas
    domain: domain-adas
  - id: alloc-hmi
    function: fn-hmi
    node: node-zone
    domain: domain-body
  - id: alloc-door
    function: fn-door
    node: node-door
    domain: domain-body
"#,
    );

    // Head changes:
    // 1) if-objects peak 40 -> 90 Mbps (net-eth & links: Ok -> Error, introduced_error)
    // 2) if-diag peak 7.5 -> 5.0 Mbps (net-can & links: Warning -> Ok, resolved_warning)
    // 3) node-ccu sleep current 0.4 -> 0.1 A (ch-shared sleep: 0.6 A [120% Error] -> 0.3 A [60% Ok], resolved_error)
    // 4) node-ccu peak power 45 -> 55 W (ch-shared peak: 60 W [75% Ok] -> 70 W [87.5% Warning], introduced_warning)
    // 5) add fn-planner (cpu_cores: 1.5, ram_mb: 1024.0) onto node-ccu/part-adas:
    //    part-adas cpu_cores: 2.0 (50% Ok) -> 3.5 (87.5% Warning, introduced_warning)
    //    node-ccu cpu_cores: 2.0 (25% Ok) -> 3.5 (43.75% Ok, unchanged)
    write_file(
        head_dir.path(),
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 1024.0
  - id: fn-planner
    name: Planner
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
      ram_mb: 1024.0
  - id: fn-hmi
    name: HMI
    domain: domain-body
    compute_demand:
      cpu_cores: 1.0
  - id: fn-door
    name: Door Control
    domain: domain-body
    compute_demand:
      cpu_cores: 0.5
interfaces:
  - id: if-objects
    name: Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-hmi
    avg_mbps: 50.0
    peak_mbps: 90.0
  - id: if-diag
    name: Door Diag
    kind: service
    domain: domain-body
    producer: fn-hmi
    consumers:
      - fn-door
    avg_mbps: 3.0
    peak_mbps: 5.0
"#,
    );
    write_file(
        head_dir.path(),
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.1
      normal:
        power_w: 30.0
      peak:
        power_w: 55.0
    compute_capacity:
      cpu_cores: 8.0
      ram_mb: 8192.0
    partitions:
      - id: part-adas
        name: ADAS SoC
        compute_capacity:
          cpu_cores: 4.0
          ram_mb: 4096.0
  - id: node-zone
    name: Front Zone
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.2
      normal:
        power_w: 10.0
      peak:
        power_w: 15.0
    compute_capacity:
      cpu_cores: 4.0
  - id: node-door
    name: Door ECU
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 2.0
"#,
    );
    write_file(
        head_dir.path(),
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-adas
    domain: domain-adas
  - id: alloc-planner
    function: fn-planner
    node: node-ccu
    partition: part-adas
    domain: domain-adas
  - id: alloc-hmi
    function: fn-hmi
    node: node-zone
    domain: domain-body
  - id: alloc-door
    function: fn-door
    node: node-door
    domain: domain-body
"#,
    );

    let output = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let report: Value = serde_json::from_slice(&output.stdout).expect("valid JSON diff report");
    let net_deltas = report["budgets"]["network"]
        .as_array()
        .expect("budgets.network array");
    let power_deltas = report["budgets"]["power"]
        .as_array()
        .expect("budgets.power array");
    let compute_deltas = report["budgets"]["compute"]
        .as_array()
        .expect("budgets.compute array");

    // Network deltas
    let net_eth = net_deltas
        .iter()
        .find(|d| d["kind"] == "network" && d["id"] == "net-eth")
        .expect("net-eth delta");
    assert_approx(net_eth["before_peak_mbps"].as_f64().unwrap(), 40.0, "net-eth before peak");
    assert_approx(net_eth["after_peak_mbps"].as_f64().unwrap(), 90.0, "net-eth after peak");
    assert_approx(net_eth["delta_peak_mbps"].as_f64().unwrap(), 50.0, "net-eth delta peak");
    assert_approx(net_eth["before_peak_utilization_pct"].as_f64().unwrap(), 40.0, "net-eth before util");
    assert_approx(net_eth["after_peak_utilization_pct"].as_f64().unwrap(), 90.0, "net-eth after util");
    assert_approx(net_eth["delta_peak_utilization_pct"].as_f64().unwrap(), 50.0, "net-eth delta util");
    assert_eq!(net_eth["before_status"], "ok");
    assert_eq!(net_eth["after_status"], "error");
    assert_eq!(net_eth["state_change"], "introduced_error");

    let link_ccu = net_deltas
        .iter()
        .find(|d| d["kind"] == "link" && d["id"] == "link-ccu-eth")
        .expect("link-ccu-eth delta");
    assert_eq!(link_ccu["state_change"], "introduced_error");

    let net_can = net_deltas
        .iter()
        .find(|d| d["kind"] == "network" && d["id"] == "net-can")
        .expect("net-can delta");
    assert_approx(net_can["delta_peak_mbps"].as_f64().unwrap(), -2.5, "net-can delta peak");
    assert_eq!(net_can["before_status"], "warning");
    assert_eq!(net_can["after_status"], "ok");
    assert_eq!(net_can["state_change"], "resolved_warning");

    // Power deltas (per PowerMode)
    let ch_sleep = power_deltas
        .iter()
        .find(|d| d["kind"] == "power_channel" && d["id"] == "ch-shared" && d["mode"] == "sleep")
        .expect("ch-shared sleep delta");
    assert_approx(ch_sleep["before_current_a"].as_f64().unwrap(), 0.6, "ch-shared sleep before A");
    assert_approx(ch_sleep["after_current_a"].as_f64().unwrap(), 0.3, "ch-shared sleep after A");
    assert_approx(ch_sleep["delta_current_a"].as_f64().unwrap(), -0.3, "ch-shared sleep delta A");
    assert_eq!(ch_sleep["before_status"], "error");
    assert_eq!(ch_sleep["after_status"], "ok");
    assert_eq!(ch_sleep["state_change"], "resolved_error");

    let ch_peak = power_deltas
        .iter()
        .find(|d| d["kind"] == "power_channel" && d["id"] == "ch-shared" && d["mode"] == "peak")
        .expect("ch-shared peak delta");
    assert_approx(ch_peak["before_power_w"].as_f64().unwrap(), 60.0, "ch-shared peak before W");
    assert_approx(ch_peak["after_power_w"].as_f64().unwrap(), 70.0, "ch-shared peak after W");
    assert_approx(ch_peak["delta_power_w"].as_f64().unwrap(), 10.0, "ch-shared peak delta W");
    assert_approx(ch_peak["before_utilization_pct"].as_f64().unwrap(), 75.0, "ch-shared peak before pct");
    assert_approx(ch_peak["after_utilization_pct"].as_f64().unwrap(), 87.5, "ch-shared peak after pct");
    assert_eq!(ch_peak["state_change"], "introduced_warning");

    let rail_peak = power_deltas
        .iter()
        .find(|d| d["kind"] == "power_rail" && d["id"] == "rail-12v" && d["mode"] == "peak")
        .expect("rail-12v peak delta");
    assert_approx(rail_peak["delta_power_w"].as_f64().unwrap(), 10.0, "rail-12v peak delta W");

    // Unchanged normal mode must not appear in power deltas
    assert!(
        !power_deltas.iter().any(|d| d["mode"] == "normal"),
        "unchanged normal mode should not be reported in power deltas"
    );

    // Compute deltas (Node & ComputePartition)
    let part_cpu = compute_deltas
        .iter()
        .find(|d| {
            d["kind"] == "compute_partition"
                && d["node_id"] == "node-ccu"
                && d["partition_id"] == "part-adas"
                && d["dimension"] == "cpu_cores"
        })
        .expect("part-adas cpu_cores delta");
    assert_approx(part_cpu["before_demand"].as_f64().unwrap(), 2.0, "part-adas before cpu");
    assert_approx(part_cpu["after_demand"].as_f64().unwrap(), 3.5, "part-adas after cpu");
    assert_approx(part_cpu["delta_demand"].as_f64().unwrap(), 1.5, "part-adas delta cpu");
    assert_approx(part_cpu["before_utilization_pct"].as_f64().unwrap(), 50.0, "part-adas before pct");
    assert_approx(part_cpu["after_utilization_pct"].as_f64().unwrap(), 87.5, "part-adas after pct");
    assert_eq!(part_cpu["state_change"], "introduced_warning");

    let node_cpu = compute_deltas
        .iter()
        .find(|d| {
            d["kind"] == "node" && d["node_id"] == "node-ccu" && d["dimension"] == "cpu_cores"
        })
        .expect("node-ccu cpu_cores delta");
    assert_approx(node_cpu["delta_demand"].as_f64().unwrap(), 1.5, "node-ccu delta cpu");
    assert_eq!(node_cpu["before_status"], "ok");
    assert_eq!(node_cpu["after_status"], "ok");
    assert_eq!(node_cpu["state_change"], "unchanged");

    // Partition warning transition must be counted once in DiffSummary (ch-shared peak + part-adas cpu_cores = 2)
    assert_eq!(report["summary"]["introduced_warnings"], 2);

    let node_ram = compute_deltas
        .iter()
        .find(|d| d["kind"] == "node" && d["node_id"] == "node-ccu" && d["dimension"] == "ram_mb")
        .expect("node-ccu ram_mb delta");
    assert_approx(node_ram["delta_demand"].as_f64().unwrap(), 1024.0, "node-ccu delta ram");
    assert_eq!(node_ram["state_change"], "unchanged");

    // Untouched node-zone must not appear in compute deltas
    assert!(
        !compute_deltas.iter().any(|d| d["node_id"] == "node-zone"),
        "unchanged node-zone should not appear in compute deltas"
    );
}


#[test]
fn diff_separates_direct_owners_from_indirectly_impacted_teams_with_causal_reasons() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let head_dir = TempDir::new().expect("create head tempdir");

    let write_scenario = |root: &Path, is_head: bool| {
        write_file(
            root,
            "arction.yaml",
            r#"
schema_version: 1
project:
  id: impact-demo
  name: Cross-Team Impact Demo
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
  - id: team-cockpit
    name: Cockpit Team
    github_team: "@auto-ee/cockpit"
  - id: team-body
    name: Body Team
    github_team: "@auto-ee/body"
  - id: team-chassis
    name: Chassis Team
    github_team: "@auto-ee/chassis"
  - id: team-platform
    name: Platform Team
    github_team: "@auto-ee/platform"
  - id: team-infotainment
    name: Infotainment Team
    github_team: "@auto-ee/infotainment"
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
  - id: domain-cockpit
    name: Cockpit
    default_owner: team-cockpit
  - id: domain-body
    name: Body
    default_owner: team-body
  - id: domain-chassis
    name: Chassis
    default_owner: team-chassis
  - id: domain-platform
    name: Platform
    default_owner: team-platform
  - id: domain-infotainment
    name: Infotainment
    default_owner: team-infotainment
"#,
        );

        let radar_peak = if is_head { 70.0 } else { 20.0 };
        let extra_fn = if is_head {
            r#"
  - id: fn-adas-extra
    name: ADAS Extra Fusion
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.0
"#
        } else {
            ""
        };
        write_file(
            root,
            "logical/all.yaml",
            &format!(
                r#"
functions:
  - id: fn-radar
    name: Radar Processing
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.0
{extra_fn}
  - id: fn-cluster
    name: Instrument Cluster
    domain: domain-cockpit
    compute_demand:
      cpu_cores: 1.0
  - id: fn-video-src
    name: Video Source
    domain: domain-cockpit
    compute_demand:
      cpu_cores: 0.5
  - id: fn-brake-mon
    name: Brake Monitor
    domain: domain-chassis
    compute_demand:
      cpu_cores: 1.0
  - id: fn-ivi
    name: Infotainment App
    domain: domain-infotainment
    compute_demand:
      cpu_cores: 1.0
interfaces:
  - id: if-radar-stream
    name: Radar Stream
    kind: service
    domain: domain-adas
    producer: fn-radar
    consumers:
      - fn-cluster
    avg_mbps: 15.0
    peak_mbps: {radar_peak}
  - id: if-cluster-video
    name: Cluster Video
    kind: service
    domain: domain-cockpit
    producer: fn-video-src
    consumers:
      - fn-cluster
    avg_mbps: 10.0
    peak_mbps: 15.0
"#
            ),
        );

        let radar_peak_w = if is_head { 45.0 } else { 15.0 };
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            &format!(
                r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 8.0
    partitions:
      - id: part-shared
        name: Shared Safety Partition
        compute_capacity:
          cpu_cores: 4.0
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
      peak:
        power_w: {radar_peak_w}
    compute_capacity:
      cpu_cores: 2.0
  - id: node-cockpit
    name: Cockpit ECU
    kind: ecu
    domain: domain-cockpit
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 4.0
  - id: node-door-ecu
    name: Door ECU
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 8.0
      peak:
        power_w: 12.0
  - id: node-ivi
    name: Isolated IVI
    kind: ecu
    domain: domain-infotainment
    voltage_v: 48.0
    power_draw:
      normal:
        power_w: 20.0
      peak:
        power_w: 25.0
    compute_capacity:
      cpu_cores: 4.0
"#
            ),
        );

        write_file(
            root,
            "physical/networks/net.yaml",
            r#"
networks:
  - id: net-eth
    name: Ethernet Backbone
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: net-ivi
    name: Isolated IVI Bus
    max_bandwidth_mbps: 100.0
    domain: domain-infotainment
links:
  - id: link-radar-eth
    name: Radar Link
    from_node: node-radar
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-ccu-eth
    name: CCU Link
    from_node: node-ccu
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-cockpit-eth
    name: Cockpit Link
    from_node: node-cockpit
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-ivi
    name: IVI Link
    from_node: node-ivi
    network: net-ivi
    max_bandwidth_mbps: 100.0
    domain: domain-infotainment
"#,
        );

        write_file(
            root,
            "physical/power/power.yaml",
            r#"
power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    max_power_w: 100.0
    domain: domain-platform
  - id: rail-48v
    name: Isolated 48V Rail
    voltage_v: 48.0
    max_power_w: 100.0
    domain: domain-infotainment
power_channels:
  - id: ch-zonal-front
    name: Front Zonal Power
    source: rail-12v
    targets:
      - node-radar
      - node-door-ecu
    max_power_w: 60.0
    domain: domain-platform
  - id: ch-ivi
    name: IVI Power
    source: rail-48v
    targets:
      - node-ivi
    max_power_w: 50.0
    domain: domain-infotainment
"#,
        );

        let extra_alloc = if is_head {
            r#"
  - id: alloc-adas-extra
    function: fn-adas-extra
    node: node-ccu
    partition: part-shared
    domain: domain-adas
"#
        } else {
            ""
        };
        write_file(
            root,
            "allocations/alloc.yaml",
            &format!(
                r#"
function_allocations:
  - id: alloc-radar
    function: fn-radar
    node: node-radar
    domain: domain-adas
{extra_alloc}
  - id: alloc-cluster
    function: fn-cluster
    node: node-cockpit
    domain: domain-cockpit
  - id: alloc-video-src
    function: fn-video-src
    node: node-ccu
    partition: part-shared
    domain: domain-cockpit
  - id: alloc-brake-mon
    function: fn-brake-mon
    node: node-ccu
    partition: part-shared
    domain: domain-chassis
  - id: alloc-ivi
    function: fn-ivi
    node: node-ivi
    domain: domain-infotainment
"#
            ),
        );
    };

    write_scenario(base_dir.path(), false);
    write_scenario(head_dir.path(), true);

    let output = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let report: Value = serde_json::from_slice(&output.stdout).expect("valid JSON");

    // Direct changes must contain ONLY team-adas
    let direct = report["direct_changes"]
        .as_array()
        .expect("direct_changes array");
    let direct_team_ids: Vec<&str> = direct
        .iter()
        .filter_map(|d| d["team_id"].as_str())
        .collect();
    assert_eq!(direct_team_ids, vec!["team-adas"]);
    assert_eq!(direct[0]["github_team"], "@auto-ee/adas");

    // Indirectly impacted teams must exclude team-adas and team-infotainment,
    // and include team-body, team-chassis, team-cockpit, team-platform.
    let impacted = report["impacted_teams"]
        .as_array()
        .expect("impacted_teams array");
    let impacted_team_ids: Vec<&str> = impacted
        .iter()
        .filter_map(|t| t["team_id"].as_str())
        .collect();
    assert_eq!(
        impacted_team_ids,
        vec!["team-body", "team-chassis", "team-cockpit", "team-platform"]
    );

    let reasons_for = |team_id: &str| -> Vec<String> {
        impacted
            .iter()
            .find(|t| t["team_id"] == team_id)
            .expect("team present")
            ["reasons"]
            .as_array()
            .expect("reasons array")
            .iter()
            .map(|r| r["reason"].as_str().unwrap().to_string())
            .collect()
    };

    // team-cockpit: consumes modified if-radar-stream AND if-cluster-video traverses net-eth
    let cockpit_reasons = reasons_for("team-cockpit");
    assert!(
        cockpit_reasons
            .iter()
            .any(|r| r.contains("if-radar-stream") && r.contains("fn-cluster")),
        "expected cockpit reason for modified consumed interface, got: {cockpit_reasons:#?}"
    );
    assert!(
        cockpit_reasons
            .iter()
            .any(|r| r.contains("if-cluster-video") && r.contains("net-eth")),
        "expected cockpit reason for interface traversing loaded net-eth, got: {cockpit_reasons:#?}"
    );

    // team-body: node-door-ecu shares ch-zonal-front whose power load increased
    let body_reasons = reasons_for("team-body");
    assert!(
        body_reasons
            .iter()
            .any(|r| r.contains("node-door-ecu") && r.contains("ch-zonal-front")),
        "expected body reason for shared power channel ch-zonal-front, got: {body_reasons:#?}"
    );

    // team-chassis: fn-brake-mon shares node-ccu / part-shared whose compute load increased
    let chassis_reasons = reasons_for("team-chassis");
    assert!(
        chassis_reasons
            .iter()
            .any(|r| r.contains("fn-brake-mon") && r.contains("node-ccu") && r.contains("part-shared")),
        "expected chassis reason for shared compute partition, got: {chassis_reasons:#?}"
    );

    // team-platform: owns net-eth, ch-zonal-front, rail-12v, node-ccu whose budgets changed
    let platform_reasons = reasons_for("team-platform");
    assert!(
        platform_reasons.iter().any(|r| r.contains("net-eth")),
        "expected platform reason for net-eth, got: {platform_reasons:#?}"
    );
    assert!(
        platform_reasons.iter().any(|r| r.contains("ch-zonal-front")),
        "expected platform reason for ch-zonal-front, got: {platform_reasons:#?}"
    );
    assert!(
        platform_reasons.iter().any(|r| r.contains("node-ccu")),
        "expected platform reason for node-ccu, got: {platform_reasons:#?}"
    );
}

#[test]
fn diff_markdown_and_json_outputs_are_deterministic_pr_ready_and_errors_exit_nonzero() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let head_dir = TempDir::new().expect("create head tempdir");

    write_base_project(base_dir.path());
    write_base_project(head_dir.path());

    // Modify if-objects peak 40 -> 90 Mbps (causes Warning/Error on net-eth and indirect impact on team-body & team-platform)
    write_file(
        head_dir.path(),
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 1024.0
  - id: fn-hmi
    name: HMI Display
    domain: domain-body
    compute_demand:
      cpu_cores: 1.0
      ram_mb: 512.0
  - id: fn-legacy
    name: Legacy Diagnostics
    domain: domain-body
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-hmi
    avg_mbps: 50.0
    peak_mbps: 90.0
"#,
    );

    let base_s = base_dir.path().to_str().unwrap();
    let head_s = head_dir.path().to_str().unwrap();

    let md1 = run_arction_cli(&["diff", "--base", base_s, "--head", head_s, "--format", "markdown"]);
    assert!(
        md1.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&md1.stderr)
    );
    let md2 = run_arction_cli(&["diff", "--base", base_s, "--head", head_s, "--format", "markdown"]);
    assert!(md2.status.success());
    assert_eq!(md1.stdout, md2.stdout, "markdown output must be byte-for-byte deterministic");

    let json1 = run_arction_cli(&["diff", "--base", base_s, "--head", head_s, "--format", "json"]);
    let json2 = run_arction_cli(&["diff", "--base", base_s, "--head", head_s, "--format", "json"]);
    assert!(json1.status.success() && json2.status.success());
    assert_eq!(json1.stdout, json2.stdout, "json output must be byte-for-byte deterministic");

    let md = String::from_utf8(md1.stdout).expect("valid utf-8 markdown");
    assert!(md.contains("## Arction Architecture Impact Report"), "missing title:\n{md}");
    assert!(md.contains("### Direct Changes"), "missing Direct Changes section:\n{md}");
    assert!(md.contains("### Indirectly Impacted Teams"), "missing Indirectly Impacted Teams section:\n{md}");
    assert!(md.contains("### Semantic Entity Diff"), "missing Semantic Entity Diff section:\n{md}");
    assert!(md.contains("### Budget Deltas"), "missing Budget Deltas section:\n{md}");
    assert!(md.contains("@auto-ee/adas"), "missing direct owner mention:\n{md}");
    assert!(md.contains("@auto-ee/body"), "missing impacted body team mention:\n{md}");
    assert!(md.contains("@auto-ee/platform"), "missing impacted platform team mention:\n{md}");
    assert!(md.contains("if-objects"), "missing changed entity id:\n{md}");
    assert!(md.contains("net-eth"), "missing affected network budget:\n{md}");
    assert!(md.contains("40 → 90 Mbps (+50 Mbps)"), "missing before/after peak Mbps:\n{md}");
    assert!(md.contains("New Error"), "missing highlighted newly introduced Error state:\n{md}");

    // Invalid/missing target fails cleanly with exit code != 0
    let bad_dir = TempDir::new().expect("create empty tempdir");
    let bad_res = run_arction_cli(&[
        "diff",
        "--base",
        bad_dir.path().to_str().unwrap(),
        "--head",
        head_s,
        "--format",
        "markdown",
    ]);
    assert!(!bad_res.status.success(), "missing arction.yaml must fail");
    assert!(
        String::from_utf8_lossy(&bad_res.stderr).contains("manifest_not_found"),
        "expected manifest_not_found error, got: {}",
        String::from_utf8_lossy(&bad_res.stderr)
    );
}

fn run_git(repo: &Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(repo)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed:\nstdout: {}\nstderr: {}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn diff_against_temporary_git_repo_across_multicommit_branches_and_working_tree() {
    let repo_dir = TempDir::new().expect("create git repo tempdir");
    let repo = repo_dir.path();

    run_git(repo, &["init", "-b", "main"]);
    run_git(repo, &["config", "user.name", "Arction Test"]);
    run_git(repo, &["config", "user.email", "test@arction.local"]);

    // Commit 1 on main: initial multi-team architecture
    write_file(
        repo,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: git-diff-demo
  name: Git Diff Demo
"#,
    );
    write_file(
        repo,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
    github_team: "@auto-ee/adas"
  - id: team-body
    name: Body Team
    github_team: "@auto-ee/body"
  - id: team-cockpit
    name: Cockpit Team
    github_team: "@auto-ee/cockpit"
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
  - id: domain-cockpit
    name: Cockpit
    default_owner: team-cockpit
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        repo,
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
  - id: fn-cluster
    name: Cluster Display
    domain: domain-cockpit
    compute_demand:
      cpu_cores: 1.0
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-cluster
    avg_mbps: 15.0
    peak_mbps: 30.0
"#,
    );
    write_file(
        repo,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 8.0
    partitions:
      - id: part-shared
        name: Shared Compute
        compute_capacity:
          cpu_cores: 4.0
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
      peak:
        power_w: 15.0
  - id: node-door
    name: Front Door ECU
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 8.0
      peak:
        power_w: 12.0
  - id: node-cockpit
    name: Cockpit ECU
    kind: ecu
    domain: domain-cockpit
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 4.0
"#,
    );
    write_file(
        repo,
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-eth
    name: Ethernet Backbone
    max_bandwidth_mbps: 100.0
    domain: domain-platform
links:
  - id: link-ccu-eth
    name: CCU Eth Link
    from_node: node-ccu
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-cockpit-eth
    name: Cockpit Eth Link
    from_node: node-cockpit
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
"#,
    );
    write_file(
        repo,
        "physical/power/power.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: Main 12V Rail
    voltage_v: 12.0
    max_power_w: 100.0
    domain: domain-platform
power_channels:
  - id: ch-zonal-front
    name: Front Zonal Channel
    source: rail-12v
    targets:
      - node-radar
      - node-door
    max_power_w: 60.0
    domain: domain-platform
"#,
    );
    write_file(
        repo,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-shared
    domain: domain-adas
  - id: alloc-cluster
    function: fn-cluster
    node: node-cockpit
    domain: domain-cockpit
"#,
    );
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", "chore: initial baseline"]);

    // Commit 2 on main: add a cockpit function on node-ccu/part-shared so main has 2 commits
    write_file(
        repo,
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
  - id: fn-cluster
    name: Cluster Display
    domain: domain-cockpit
    compute_demand:
      cpu_cores: 1.0
  - id: fn-cluster-hud
    name: HUD Renderer
    domain: domain-cockpit
    compute_demand:
      cpu_cores: 0.5
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-cluster
    avg_mbps: 15.0
    peak_mbps: 30.0
"#,
    );
    write_file(
        repo,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-shared
    domain: domain-adas
  - id: alloc-cluster
    function: fn-cluster
    node: node-cockpit
    domain: domain-cockpit
  - id: alloc-hud
    function: fn-cluster-hud
    node: node-ccu
    partition: part-shared
    domain: domain-cockpit
"#,
    );
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", "feat: add HUD renderer on main"]);

    // Create feature branch with 2 commits by ADAS team
    run_git(repo, &["checkout", "-b", "feat/adas-upgrade"]);

    // Feature commit 1: add fn-planner on node-ccu/part-shared and increase if-objects bandwidth
    write_file(
        repo,
        "logical/core.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
  - id: fn-planner
    name: Path Planner
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
  - id: fn-cluster
    name: Cluster Display
    domain: domain-cockpit
    compute_demand:
      cpu_cores: 1.0
  - id: fn-cluster-hud
    name: HUD Renderer
    domain: domain-cockpit
    compute_demand:
      cpu_cores: 0.5
interfaces:
  - id: if-objects
    name: Detected Objects
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-cluster
    avg_mbps: 45.0
    peak_mbps: 80.0
"#,
    );
    write_file(
        repo,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-shared
    domain: domain-adas
  - id: alloc-planner
    function: fn-planner
    node: node-ccu
    partition: part-shared
    domain: domain-adas
  - id: alloc-cluster
    function: fn-cluster
    node: node-cockpit
    domain: domain-cockpit
  - id: alloc-hud
    function: fn-cluster-hud
    node: node-ccu
    partition: part-shared
    domain: domain-cockpit
"#,
    );
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", "feat(adas): add planner and higher radar bandwidth"]);

    // Feature commit 2: increase node-radar peak power draw
    write_file(
        repo,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 8.0
    partitions:
      - id: part-shared
        name: Shared Compute
        compute_capacity:
          cpu_cores: 4.0
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
      peak:
        power_w: 42.0
  - id: node-door
    name: Front Door ECU
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 8.0
      peak:
        power_w: 12.0
  - id: node-cockpit
    name: Cockpit ECU
    kind: ecu
    domain: domain-cockpit
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 4.0
"#,
    );
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", "feat(adas): higher peak power for front radar"]);

    // 1. Run `arction-cli diff --base main --head feat/adas-upgrade --format json` inside repo CWD
    let out = Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .current_dir(repo)
        .args([
            "diff",
            "--base",
            "main",
            "--head",
            "feat/adas-upgrade",
            "--format",
            "json",
        ])
        .output()
        .expect("run arction-cli diff on git refs");
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["base"], "main");
    assert_eq!(report["head"], "feat/adas-upgrade");

    // Verify entity diffs across the 2 feature commits
    let entities = report["entities"].as_array().unwrap();
    assert!(entities.iter().any(|e| e["id"] == "fn-planner" && e["change"] == "added"));
    assert!(entities.iter().any(|e| e["id"] == "alloc-planner" && e["change"] == "added"));
    assert!(entities.iter().any(|e| e["id"] == "if-objects" && e["change"] == "modified"));
    assert!(entities.iter().any(|e| e["id"] == "node-radar" && e["change"] == "modified"));

    // Verify Network, Power, Compute budget deltas
    let net_eth = report["budgets"]["network"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["kind"] == "network" && d["id"] == "net-eth")
        .expect("net-eth delta");
    assert_approx(net_eth["delta_peak_mbps"].as_f64().unwrap(), 50.0, "net-eth peak delta");
    assert_eq!(net_eth["state_change"], "introduced_warning");

    let ch_peak = report["budgets"]["power"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["kind"] == "power_channel" && d["id"] == "ch-zonal-front" && d["mode"] == "peak")
        .expect("ch-zonal-front peak delta");
    assert_approx(ch_peak["delta_power_w"].as_f64().unwrap(), 27.0, "ch-zonal-front delta W");
    assert_eq!(ch_peak["state_change"], "introduced_warning");

    let part_cpu = report["budgets"]["compute"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["kind"] == "compute_partition"
                && d["node_id"] == "node-ccu"
                && d["partition_id"] == "part-shared"
                && d["dimension"] == "cpu_cores"
        })
        .expect("part-shared cpu delta");
    assert_approx(part_cpu["before_demand"].as_f64().unwrap(), 2.0, "part-shared before cpu");
    assert_approx(part_cpu["after_demand"].as_f64().unwrap(), 3.5, "part-shared after cpu");
    assert_eq!(part_cpu["state_change"], "introduced_warning");

    // Verify Direct Owners vs Indirectly Impacted Teams
    let direct_ids: Vec<&str> = report["direct_changes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["team_id"].as_str())
        .collect();
    assert_eq!(direct_ids, vec!["team-adas"]);

    let impacted_ids: Vec<&str> = report["impacted_teams"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["team_id"].as_str())
        .collect();
    assert_eq!(
        impacted_ids,
        vec!["team-body", "team-cockpit", "team-platform"]
    );

    // 2. Run with --repo from outside repo CWD and mixed Git ref (base) + working tree dir (head)
    // Make an uncommitted working-tree edit on node-door (team-body)
    write_file(
        repo,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 8.0
    partitions:
      - id: part-shared
        name: Shared Compute
        compute_capacity:
          cpu_cores: 4.0
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
      peak:
        power_w: 42.0
  - id: node-door
    name: Front Door ECU
    kind: ecu
    domain: domain-body
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 8.0
      peak:
        power_w: 18.0
  - id: node-cockpit
    name: Cockpit ECU
    kind: ecu
    domain: domain-cockpit
    voltage_v: 12.0
    compute_capacity:
      cpu_cores: 4.0
"#,
    );

    let mixed = run_arction_cli(&[
        "diff",
        "--repo",
        repo.to_str().unwrap(),
        "--base",
        "HEAD",
        "--head",
        repo.to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        mixed.status.success(),
        "mixed ref/dir diff failed, stderr: {}",
        String::from_utf8_lossy(&mixed.stderr)
    );
    let mixed_report: Value = serde_json::from_slice(&mixed.stdout).expect("valid JSON");
    assert_eq!(mixed_report["summary"]["modified"], 1);
    assert_eq!(mixed_report["entities"][0]["id"], "node-door");
    let ch_mixed = mixed_report["budgets"]["power"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["kind"] == "power_channel" && d["id"] == "ch-zonal-front" && d["mode"] == "peak")
        .expect("ch-zonal-front mixed delta");
    assert_eq!(ch_mixed["state_change"], "introduced_error");

    // 3. Unknown Git ref fails cleanly with non-zero exit
    let bad_ref = Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .current_dir(repo)
        .args(["diff", "--base", "does-not-exist-ref", "--head", "HEAD"])
        .output()
        .expect("run arction-cli with invalid ref");
    assert!(!bad_ref.status.success());
    assert!(
        String::from_utf8_lossy(&bad_ref.stderr).contains("does-not-exist-ref"),
        "expected stderr to mention invalid ref, got: {}",
        String::from_utf8_lossy(&bad_ref.stderr)
    );
}


#[test]
fn diff_resolves_repo_dot_head_from_outside_cwd_and_branch_colliding_with_subdir() {
    let repo_dir = TempDir::new().expect("create temp git repo");
    let repo = repo_dir.path();
    let other_cwd_dir = TempDir::new().expect("create external cwd");
    let other_cwd = other_cwd_dir.path();

    // Put a DIFFERENT Architecture Project in `other_cwd` to prove `--head .` with `--repo <repo>`
    // resolves to `<repo>`, NOT to `other_cwd`.
    write_base_project(other_cwd);

    // Initialize `repo` with a base project on `main`.
    write_base_project(repo);
    run_git(repo, &["init", "-b", "main"]);
    run_git(repo, &["config", "user.email", "ci@arction.dev"]);
    run_git(repo, &["config", "user.name", "Arction CI"]);
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", "base architecture on main"]);

    // Create a branch literally named `logical` (collides with `repo/logical/` directory).
    run_git(repo, &["checkout", "-b", "logical"]);
    let core_yaml_path = repo.join("logical/core.yaml");
    let core_yaml = fs::read_to_string(&core_yaml_path).expect("read logical/core.yaml");
    let updated_core = core_yaml.replacen("peak_mbps: 40.0", "peak_mbps: 55.0", 1);
    assert_ne!(core_yaml, updated_core, "expected peak_mbps fixture line");
    fs::write(&core_yaml_path, updated_core).expect("update logical/core.yaml");
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", "update interface on branch named logical"]);

    // 1. Inside `repo` (where `logical/` subdirectory exists without arction.yaml),
    //    `--head logical` must resolve as the Git branch `logical`.
    let branch_collision = Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .current_dir(repo)
        .args(["diff", "--base", "main", "--head", "logical", "--format", "json"])
        .output()
        .expect("run arction-cli with branch name colliding with subdir");
    assert!(
        branch_collision.status.success(),
        "branch name colliding with subdir failed, stderr: {}",
        String::from_utf8_lossy(&branch_collision.stderr)
    );
    let collision_report: Value =
        serde_json::from_slice(&branch_collision.stdout).expect("valid JSON");
    assert_eq!(collision_report["summary"]["modified"], 1);
    assert_eq!(collision_report["entities"][0]["id"], "if-objects");

    // 2. Make an uncommitted working-tree edit on `node-zone` in `repo`, then run
    //    `arction-cli diff --repo <repo> --base main --head .` from `other_cwd`.
    let nodes_yaml_path = repo.join("physical/nodes/nodes.yaml");
    let nodes_yaml = fs::read_to_string(&nodes_yaml_path).expect("read physical/nodes/nodes.yaml");
    let updated_nodes = nodes_yaml.replacen("power_w: 15.0", "power_w: 35.0", 1);
    assert_ne!(nodes_yaml, updated_nodes, "expected node-zone peak power fixture line");
    fs::write(&nodes_yaml_path, updated_nodes).expect("update physical/nodes/nodes.yaml");

    let from_other_cwd = Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .current_dir(other_cwd)
        .args([
            "diff",
            "--repo",
            repo.to_str().unwrap(),
            "--base",
            "main",
            "--head",
            ".",
            "--format",
            "json",
        ])
        .output()
        .expect("run arction-cli with --repo and --head . from outside repo");
    assert!(
        from_other_cwd.status.success(),
        "--repo with --head . failed, stderr: {}",
        String::from_utf8_lossy(&from_other_cwd.stderr)
    );
    let repo_dot_report: Value =
        serde_json::from_slice(&from_other_cwd.stdout).expect("valid JSON");
    let modified_ids: Vec<&str> = repo_dot_report["entities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["id"].as_str())
        .collect();
    assert!(
        modified_ids.contains(&"node-zone") && modified_ids.contains(&"if-objects"),
        "expected changes from repo working tree (not external CWD), got: {modified_ids:?}"
    );
}

#[test]
fn diff_nested_field_changes_produce_exact_paths_and_readable_markdown() {
    let base_dir = TempDir::new().expect("create base dir");
    let head_dir = TempDir::new().expect("create head dir");

    let write_fixture = |root: &Path, peak_w: f64, part_cpu: f64| {
        write_file(
            root,
            "arction.yaml",
            r#"
schema_version: 1
project:
  id: nested-diff
  name: Nested Field Diff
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
  - id: team-platform
    name: Platform Team
    github_team: "@auto-ee/platform"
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
  - id: fn-adas
    name: ADAS Function
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
"#,
        );
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            &format!(
                r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
      peak:
        power_w: {peak_w}
    partitions:
      - id: part-safety
        name: Safety Partition
        compute_capacity:
          cpu_cores: {part_cpu}
"#
            ),
        );
        write_file(
            root,
            "allocations/alloc.yaml",
            r#"
function_allocations:
  - id: alloc-adas
    function: fn-adas
    node: node-ccu
    partition: part-safety
    domain: domain-adas
"#,
        );
    };

    write_fixture(base_dir.path(), 15.0, 4.0);
    write_fixture(head_dir.path(), 45.0, 2.0);

    let json_out = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(json_out.status.success());
    let report: Value = serde_json::from_slice(&json_out.stdout).expect("valid JSON");
    let node_diff = report["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "node-ccu")
        .expect("node-ccu diff");
    let changes = node_diff["field_changes"].as_array().unwrap();
    let power_fc = changes
        .iter()
        .find(|fc| fc["field"] == "power_draw.peak.power_w")
        .expect("leaf power_draw.peak.power_w change");
    assert_approx(power_fc["before"].as_f64().unwrap(), 15.0, "before peak W");
    assert_approx(power_fc["after"].as_f64().unwrap(), 45.0, "after peak W");

    let part_fc = changes
        .iter()
        .find(|fc| fc["field"] == "partitions[part-safety].compute_capacity.cpu_cores")
        .expect("leaf partition cpu_cores change");
    assert_approx(part_fc["before"].as_f64().unwrap(), 4.0, "before part cpu");
    assert_approx(part_fc["after"].as_f64().unwrap(), 2.0, "after part cpu");

    // Verify Markdown renders distinct leaf values and canonical ComputePartition header
    let md_out = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "markdown",
    ]);
    assert!(md_out.status.success());
    let md = String::from_utf8(md_out.stdout).expect("utf-8 markdown");
    assert!(
        md.contains("`power_draw.peak.power_w`: 15.0 → 45.0"),
        "expected exact leaf power diff in markdown, got:\n{md}"
    );
    assert!(
        md.contains("`partitions[part-safety].compute_capacity.cpu_cores`: 4.0 → 2.0"),
        "expected exact partition leaf diff in markdown, got:\n{md}"
    );
    assert!(
        md.contains("| Node | ComputePartition | Dimension | Demand | Util | Status |"),
        "expected canonical ComputePartition column header in markdown, got:\n{md}"
    );
    // Capacity reduction with unchanged demand should explain capacity change (not "+0.00")
    let impacted_section = md
        .split("### Indirectly Impacted Teams")
        .nth(1)
        .and_then(|s| s.split("### Semantic Entity Diff").next())
        .expect("impacted teams section");
    assert!(
        impacted_section.contains("capacity 4.00 -> 2.00"),
        "expected capacity change explanation in impacted teams, got:\n{impacted_section}"
    );
    assert!(
        !impacted_section.contains("(+0.00)"),
        "must not emit misleading (+0.00) reason for capacity reduction, got:\n{impacted_section}"
    );
}

#[test]
fn diff_preserves_displaced_allocation_targets_cascading_power_and_budget_edge_cases() {
    let base_dir = TempDir::new().expect("create base dir");
    let head_dir = TempDir::new().expect("create head dir");

    let write_scenario = |root: &Path, is_head: bool| {
        write_file(
            root,
            "arction.yaml",
            r#"
schema_version: 1
project:
  id: edge-cases
  name: Edge Cases
"#,
        );
        write_file(
            root,
            "teams.yaml",
            r#"
teams:
  - id: team-change
    name: Change Team
    github_team: "@auto-ee/change"
  - id: team-old-node
    name: Old Node Team
    github_team: "@auto-ee/old-node"
  - id: team-new-node
    name: New Node Team
    github_team: "@auto-ee/new-node"
  - id: team-old-iface
    name: Old Interface Team
    github_team: "@auto-ee/old-iface"
  - id: team-subch
    name: SubChannel Team
    github_team: "@auto-ee/subch"
  - id: team-leaf-node
    name: Leaf Node Team
    github_team: "@auto-ee/leaf-node"
domains:
  - id: domain-change
    name: Change
    default_owner: team-change
  - id: domain-old-node
    name: Old Node
    default_owner: team-old-node
  - id: domain-new-node
    name: New Node
    default_owner: team-new-node
  - id: domain-old-iface
    name: Old Interface
    default_owner: team-old-iface
  - id: domain-subch
    name: SubChannel
    default_owner: team-subch
  - id: domain-leaf-node
    name: Leaf Node
    default_owner: team-leaf-node
"#,
        );
        write_file(
            root,
            "logical/funcs.yaml",
            r#"
functions:
  - id: fn-mover
    name: Mover Function
    domain: domain-change
  - id: fn-src
    name: Source Function
    domain: domain-old-iface
  - id: fn-dst
    name: Dest Function
    domain: domain-new-node
interfaces:
  - id: if-old
    name: Old Interface
    kind: service
    producer: fn-src
    consumers:
      - fn-dst
    avg_mbps: 20.0
    peak_mbps: 40.0
    domain: domain-old-iface
  - id: if-new
    name: New Interface
    kind: service
    producer: fn-mover
    consumers:
      - fn-dst
    avg_mbps: 10.0
    peak_mbps: 20.0
    domain: domain-change
"#,
        );
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            if is_head {
                r#"
nodes:
  - id: node-old
    name: Old Node
    kind: ecu
    domain: domain-old-node
    voltage_v: 12.0
  - id: node-new
    name: New Node
    kind: ecu
    domain: domain-new-node
    voltage_v: 12.0
  - id: node-pdu
    name: Front PDU
    kind: pdu
    domain: domain-change
    voltage_v: 12.0
    description: Updated PDU spec
  - id: node-leaf
    name: Leaf Actuator
    kind: actuator
    domain: domain-leaf-node
    voltage_v: 12.0
"#
            } else {
                r#"
nodes:
  - id: node-old
    name: Old Node
    kind: ecu
    domain: domain-old-node
    voltage_v: 12.0
  - id: node-new
    name: New Node
    kind: ecu
    domain: domain-new-node
    voltage_v: 12.0
  - id: node-pdu
    name: Front PDU
    kind: pdu
    domain: domain-change
    voltage_v: 12.0
  - id: node-leaf
    name: Leaf Actuator
    kind: actuator
    domain: domain-leaf-node
    voltage_v: 12.0
"#
            },
        );
        // Unbounded -> bounded network (`net-main`) + removed 0%-load network (`net-unused`)
        write_file(
            root,
            "physical/networks/nets.yaml",
            if is_head {
                r#"
networks:
  - id: net-main
    name: Main Net
    technology: ethernet
    max_bandwidth_mbps: 100.0
    domain: domain-change
links:
  - id: link-old
    name: Old Link
    from_node: node-old
    network: net-main
    domain: domain-change
  - id: link-new
    name: New Link
    from_node: node-new
    network: net-main
    domain: domain-change
"#
            } else {
                r#"
networks:
  - id: net-main
    name: Main Net
    technology: ethernet
    domain: domain-change
  - id: net-unused
    name: Unused Net
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-change
links:
  - id: link-old
    name: Old Link
    from_node: node-old
    network: net-main
    domain: domain-change
  - id: link-new
    name: New Link
    from_node: node-new
    network: net-main
    domain: domain-change
"#
            },
        );
        // Cascading power: rail-12v -> ch-main (team-change) -> node-pdu (team-change)
        //   -> ch-sub (team-subch) -> node-leaf (team-leaf-node)
        // Also zero-load channel `ch-zero` changes max_power_w (50W -> 20W).
        write_file(
            root,
            "physical/power/power.yaml",
            if is_head {
                r#"
power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    max_power_w: 500.0
    domain: domain-change
power_channels:
  - id: ch-main
    name: Main Feed
    source: rail-12v
    targets:
      - node-pdu
    max_power_w: 150.0
    domain: domain-change
  - id: ch-sub
    name: Sub Feed
    source: node-pdu
    targets:
      - node-leaf
    max_power_w: 80.0
    domain: domain-subch
  - id: ch-zero
    name: Zero Load Feed
    source: rail-12v
    targets:
      - node-old
    max_power_w: 20.0
    domain: domain-change
"#
            } else {
                r#"
power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    max_power_w: 500.0
    domain: domain-change
power_channels:
  - id: ch-main
    name: Main Feed
    source: rail-12v
    targets:
      - node-pdu
    max_power_w: 200.0
    domain: domain-change
  - id: ch-sub
    name: Sub Feed
    source: node-pdu
    targets:
      - node-leaf
    max_power_w: 80.0
    domain: domain-subch
  - id: ch-zero
    name: Zero Load Feed
    source: rail-12v
    targets:
      - node-old
    max_power_w: 50.0
    domain: domain-change
"#
            },
        );
        // Retarget alloc-mover from node-old -> node-new, and route-1 from if-old -> if-new
        write_file(
            root,
            "allocations/alloc.yaml",
            if is_head {
                r#"
function_allocations:
  - id: alloc-mover
    function: fn-mover
    node: node-new
    domain: domain-change
  - id: alloc-src
    function: fn-src
    node: node-old
    domain: domain-old-iface
  - id: alloc-dst
    function: fn-dst
    node: node-new
    domain: domain-new-node
interface_routes:
  - id: route-1
    interface: if-new
    path:
      - net-main
    domain: domain-change
"#
            } else {
                r#"
function_allocations:
  - id: alloc-mover
    function: fn-mover
    node: node-old
    domain: domain-change
  - id: alloc-src
    function: fn-src
    node: node-old
    domain: domain-old-iface
  - id: alloc-dst
    function: fn-dst
    node: node-new
    domain: domain-new-node
interface_routes:
  - id: route-1
    interface: if-old
    path:
      - net-main
    domain: domain-change
"#
            },
        );
    };

    write_scenario(base_dir.path(), false);
    write_scenario(head_dir.path(), true);

    let json_out = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        json_out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&json_out.stderr)
    );
    let report: Value = serde_json::from_slice(&json_out.stdout).expect("valid JSON");

    // 1. Displaced FunctionAllocation node owner (team-old-node), displaced InterfaceRoute
    //    interface owner (team-old-iface), downstream cascading PowerChannel owner (team-subch),
    //    and downstream leaf Node owner (team-leaf-node) must all be indirectly impacted.
    let impacted_ids: Vec<&str> = report["impacted_teams"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["team_id"].as_str())
        .collect();
    for expected in [
        "team-old-node",
        "team-new-node",
        "team-old-iface",
        "team-subch",
        "team-leaf-node",
    ] {
        assert!(
            impacted_ids.contains(&expected),
            "expected '{expected}' in impacted_teams, got: {impacted_ids:?}"
        );
    }

    // 2. Unbounded -> bounded net-main must have null delta_peak_utilization_pct (not +40pp)
    let net_main = report["budgets"]["network"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == "net-main")
        .expect("net-main delta");
    assert!(net_main["before_peak_utilization_pct"].is_null());
    assert!(net_main["after_peak_utilization_pct"].as_f64().is_some());
    assert!(
        net_main["delta_peak_utilization_pct"].is_null(),
        "unbounded -> bounded must not fabricate a utilization pp delta"
    );

    // 3. Zero-load ch-zero max_power_w limit change must produce a PowerBudgetDelta
    let ch_zero = report["budgets"]["power"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == "ch-zero" && d["mode"] == "normal")
        .expect("ch-zero limit change should emit PowerBudgetDelta");
    assert_approx(ch_zero["before_max_power_w"].as_f64().unwrap(), 50.0, "ch-zero before max W");
    assert_approx(ch_zero["after_max_power_w"].as_f64().unwrap(), 20.0, "ch-zero after max W");

    // 4. Markdown must not contain `-0.0` (e.g. from removed 0% net-unused) or misleading `(+0.00 W)`
    let md_out = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "markdown",
    ]);
    assert!(md_out.status.success());
    let md = String::from_utf8(md_out.stdout).expect("utf-8 markdown");
    assert!(
        !md.contains("-0.0"),
        "markdown must not emit negative zero (-0.0), got:\n{md}"
    );
    assert!(
        !md.contains("(+0.00 W)"),
        "markdown must not emit misleading (+0.00 W) for power limit changes, got:\n{md}"
    );
    assert!(
        md.contains("max power 50.00 W -> 20.00 W"),
        "expected power limit change explanation in impacted teams, got:\n{md}"
    );
}

#[test]
fn diff_reads_the_git_baseline_for_a_nested_architecture_project() {
    let repo = TempDir::new().unwrap();
    let project = repo.path().join("fleet/vehicle");
    write_base_project(&project);
    run_git(repo.path(), &["init", "-b", "main"]);
    run_git(repo.path(), &["add", "."]);
    run_git(repo.path(), &["-c", "user.name=Test", "-c", "user.email=test@example.com",
        "commit", "-m", "Nested project"]);

    let result = run_arction_cli(&[
        "diff", "--repo", project.to_str().unwrap(), "--base", "HEAD", "--head", ".", "--format", "json",
    ]);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["entities"], serde_json::json!([]));
}

#[test]
fn diff_succeeds_even_when_visual_layout_file_is_malformed() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let head_dir = TempDir::new().expect("create head tempdir");
    write_base_project(base_dir.path());
    write_base_project(head_dir.path());

    write_file(
        base_dir.path(),
        ".arction/views/logical.layout.yaml",
        "version: 1\nnodes:\n  fn-perception: [broken\n",
    );
    write_file(
        head_dir.path(),
        ".arction/views/communication.layout.yaml",
        "version: 99\nnodes: {}\n",
    );

    let output = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        output.status.success(),
        "diff should succeed despite malformed visual layout files, stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: Value = serde_json::from_slice(&output.stdout).expect("valid JSON diff report");
    assert_eq!(report["base_status"], "ok");
    assert_eq!(report["head_status"], "ok");
    assert_eq!(report["entities"], serde_json::json!([]));
}

#[test]
fn diff_propagates_changes_between_integrated_switch_and_parent_host_and_escapes_backticks() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let switch_changed_dir = TempDir::new().expect("create switch-changed tempdir");
    let host_changed_dir = TempDir::new().expect("create host-changed tempdir");

    let write_scenario = |root: &Path, sw_desc: &str, host_desc: &str| {
        write_file(root, "arction.yaml", "schema_version: 1\n");
        write_file(
            root,
            "teams.yaml",
            r#"
teams:
  - id: team-platform
    name: Platform Team
    github_team: "@auto-ee/platform"
  - id: team-network
    name: Network Team
    github_team: "@auto-ee/network"
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
  - id: domain-network
    name: Network
    default_owner: team-network
"#,
        );
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            &format!(
                r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    description: {host_desc:?}
  - id: node-sw
    name: Integrated Switch
    kind: switch
    parent_node: node-ccu
    domain: domain-network
    description: {sw_desc:?}
"#
            ),
        );
    };

    write_scenario(base_dir.path(), "uses `p0` port", "hosts `ccu`");
    write_scenario(
        switch_changed_dir.path(),
        "uses ``eth0`` and `p1`",
        "hosts `ccu`",
    );
    write_scenario(host_changed_dir.path(), "uses `p0` port", "`host` updated");

    // 1. Modifying integrated switch must notify parent host's owner team
    let out_sw = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        switch_changed_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        out_sw.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out_sw.stderr)
    );
    let rep_sw: Value = serde_json::from_slice(&out_sw.stdout).expect("valid JSON");
    let impacted_sw = rep_sw["impacted_teams"].as_array().unwrap();
    let platform_impact = impacted_sw
        .iter()
        .find(|t| t["team_id"] == "team-platform")
        .expect("team-platform should be indirectly impacted when integrated switch changes");
    assert!(
        platform_impact["reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["affected_entity_id"] == "node-ccu" && r["via_entity_id"] == "node-sw"),
        "expected impact reason linking node-ccu and node-sw, got: {platform_impact:#?}"
    );

    // 2. Modifying parent host must notify integrated switch's owner team
    let out_host = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        host_changed_dir.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        out_host.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out_host.stderr)
    );
    let rep_host: Value = serde_json::from_slice(&out_host.stdout).expect("valid JSON");
    let impacted_host = rep_host["impacted_teams"].as_array().unwrap();
    let network_impact = impacted_host
        .iter()
        .find(|t| t["team_id"] == "team-network")
        .expect("team-network should be indirectly impacted when parent host changes");
    assert!(
        network_impact["reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["affected_entity_id"] == "node-sw" && r["via_entity_id"] == "node-ccu"),
        "expected impact reason linking node-sw and node-ccu, got: {network_impact:#?}"
    );

    // 3. Markdown rendering must safely escape embedded/leading/trailing backticks in FieldChange values
    let md_sw_out = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        switch_changed_dir.path().to_str().unwrap(),
        "--format",
        "markdown",
    ]);
    assert!(md_sw_out.status.success());
    let md_sw = String::from_utf8(md_sw_out.stdout).expect("utf-8 markdown");
    assert!(
        md_sw.contains("``uses `p0` port`` → ``` uses ``eth0`` and `p1` ```"),
        "expected balanced multi-backtick code spans in markdown, got:\n{md_sw}"
    );

    let md_host_out = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        host_changed_dir.path().to_str().unwrap(),
        "--format",
        "markdown",
    ]);
    assert!(md_host_out.status.success());
    let md_host = String::from_utf8(md_host_out.stdout).expect("utf-8 markdown");
    assert!(
        md_host.contains("`` hosts `ccu` `` → `` `host` updated ``"),
        "expected space-padded multi-backtick code spans for edge backticks, got:\n{md_host}"
    );
}

#[test]
fn diff_markdown_renders_empty_string_field_change_without_bare_double_backticks() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let head_dir = TempDir::new().expect("create head tempdir");

    let write_node_desc = |root: &Path, desc: &str| {
        write_file(root, "arction.yaml", "schema_version: 1\n");
        write_file(
            root,
            "teams.yaml",
            r#"
teams:
  - id: team-platform
    name: Platform Team
    github_team: "@auto-ee/platform"
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
        );
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            &format!(
                r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    description: {desc:?}
"#
            ),
        );
    };

    write_node_desc(base_dir.path(), "");
    write_node_desc(head_dir.path(), "uses `p0` port");

    let output = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "markdown",
    ]);
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let md = String::from_utf8(output.stdout).expect("utf-8 markdown");
    assert!(
        md.contains("`description`: `\"\"` → ``uses `p0` port``"),
        "expected non-empty code span token for empty string before backtick value, got:\n{md}"
    );
}

#[test]
fn diff_markdown_preserves_leading_and_trailing_spaces_in_non_backtick_code_spans() {
    let base_dir = TempDir::new().expect("create base tempdir");
    let head_dir = TempDir::new().expect("create head tempdir");

    let write_node_desc = |root: &Path, desc: &str| {
        write_file(root, "arction.yaml", "schema_version: 1\n");
        write_file(
            root,
            "teams.yaml",
            r#"
teams:
  - id: team-platform
    name: Platform Team
    github_team: "@auto-ee/platform"
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
        );
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            &format!(
                r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    description: {desc:?}
"#
            ),
        );
    };

    write_node_desc(base_dir.path(), " foo ");
    write_node_desc(head_dir.path(), "foo");

    let output = run_arction_cli(&[
        "diff",
        "--base",
        base_dir.path().to_str().unwrap(),
        "--head",
        head_dir.path().to_str().unwrap(),
        "--format",
        "markdown",
    ]);
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let md = String::from_utf8(output.stdout).expect("utf-8 markdown");
    assert!(
        md.contains("`description`: `  foo  ` → `foo`"),
        "expected CommonMark space padding for leading/trailing spaces without backticks, got:\n{md}"
    );
}

#[test]
fn diff_cli_covers_v1_to_v2_and_v2_communication_entities_and_consumer_impact_in_json_and_markdown()
{
    let base_v1 = TempDir::new().expect("base v1 tempdir");
    let head_v2 = TempDir::new().expect("head v2 tempdir");
    let head_v2_mod = TempDir::new().expect("head v2 mod tempdir");

    let write_common = |root: &Path, schema_version: u32, with_de: bool| {
        write_file(
            root,
            "arction.yaml",
            &format!("schema_version: {schema_version}\nproject:\n  id: cli-v2-diff\n  name: CLI v2 Diff\n"),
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
    github_team: "@auto-ee/body"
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
        let de = if with_de {
            "    data_elements:\n      - {id: de-speed, name: Speed, type: uint, length_bits: 16}\n"
        } else {
            ""
        };
        write_file(
            root,
            "logical/core.yaml",
            &format!(
                r#"
functions:
  - {{id: fn-sensor, name: Sensor, domain: domain-adas}}
  - {{id: fn-zcu, name: ZCU, domain: domain-body}}
  - {{id: fn-ccu, name: CCU, domain: domain-platform}}
interfaces:
  - id: if-speed
    name: Speed Signal
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu]
    payload_bytes: 8
    rate_hz: 50
{de}  - id: if-body-svc
    name: Body Service
    kind: service
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-ccu]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
"#
            ),
        );
        let subnet = if schema_version >= 2 {
            ", subnet: 10.10.0.0/24"
        } else {
            ""
        };
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            r#"
nodes:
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
        );
        write_file(
            root,
            "physical/networks/nets.yaml",
            &format!(
                r#"
networks:
  - {{id: net-canfd, name: Front CAN-FD, technology: can_fd, max_bandwidth_mbps: 5.0, domain: domain-platform}}
  - id: net-eth
    name: Backbone Ethernet
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {{id: 10, name: Main{subnet}}}
links:
  - {{id: link-s-can, name: Sensor CAN, from_node: node-sensor, network: net-canfd, domain: domain-platform}}
  - {{id: link-z-can, name: ZCU CAN, from_node: node-zcu, network: net-canfd, domain: domain-platform}}
  - {{id: link-z-c-eth, name: ZCU CCU Eth, from_node: node-zcu, from_port: eth0, to_node: node-ccu, to_port: eth0, max_bandwidth_mbps: 1000.0, domain: domain-platform}}
"#
            ),
        );
        write_file(
            root,
            "allocations/alloc.yaml",
            r#"
function_allocations:
  - {id: alloc-s, function: fn-sensor, node: node-sensor, domain: domain-adas}
  - {id: alloc-z, function: fn-zcu, node: node-zcu, domain: domain-body}
  - {id: alloc-c, function: fn-ccu, node: node-ccu, domain: domain-platform}
"#,
        );
    };

    let write_comm = |root: &Path, start_bit: u64, can_id: u32, svc_id: u16| {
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
      - {{element: de-speed, start_bit: {start_bit}, byte_order: little_endian}}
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
    transmitter: node-sensor
service_bindings:
  - id: sb-body
    name: Body SOME/IP
    interface: if-body-svc
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: 30500, l4_protocol: udp}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp, major_version: 1}}
    someip:
      service_id: {svc_id}
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
"#
            ),
        );
    };

    write_common(base_v1.path(), 1, false);
    write_common(head_v2.path(), 2, true);
    write_comm(head_v2.path(), 0, 0x100, 0x1001);
    write_common(head_v2_mod.path(), 2, true);
    write_comm(head_v2_mod.path(), 8, 0x100, 0x1001);

    // v1 -> v2 cross-schema diff
    let v1_to_v2 = run_arction_cli(&[
        "diff",
        "--base",
        base_v1.path().to_str().unwrap(),
        "--head",
        head_v2.path().to_str().unwrap(),
        "--format",
        "json",
    ]);
    assert!(
        v1_to_v2.status.success(),
        "v1->v2 diff failed: {}",
        String::from_utf8_lossy(&v1_to_v2.stderr)
    );
    let v1_to_v2_json: Value = serde_json::from_slice(&v1_to_v2.stdout).unwrap();
    assert_eq!(v1_to_v2_json["base_status"], "ok");
    assert_eq!(v1_to_v2_json["head_status"], "ok");
    let added_ids: Vec<&str> = v1_to_v2_json["entities"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["change"] == "added")
        .filter_map(|e| e["id"].as_str())
        .collect();
    assert!(added_ids.contains(&"pdu-speed"));
    assert!(added_ids.contains(&"frame-speed"));
    assert!(added_ids.contains(&"sb-body"));

    // v2 -> v2 SignalMapping bit offset change impacts consumer team-body in Markdown output
    let v2_mod_md = run_arction_cli(&[
        "diff",
        "--base",
        head_v2.path().to_str().unwrap(),
        "--head",
        head_v2_mod.path().to_str().unwrap(),
        "--format",
        "markdown",
    ]);
    assert!(
        v2_mod_md.status.success(),
        "v2->v2 diff failed: {}",
        String::from_utf8_lossy(&v2_mod_md.stderr)
    );
    let md = String::from_utf8(v2_mod_md.stdout).unwrap();
    assert!(
        md.contains("Body Team (`team-body`, @auto-ee/body)")
            && md.contains("SignalMapping bit offset changed")
            && md.contains("mappings[de-speed].start_bit: 0 -> 8"),
        "expected explicit SignalMapping bit offset consumer impact in markdown:\n{md}"
    );
}

#[test]
fn markdown_labels_small_loads_and_signed_deltas_on_gigabit_networks() {
    let base = TempDir::new().unwrap();
    let head = TempDir::new().unwrap();
    for (before, after, expected) in [
        ("1", "3", "1 Mbps → 3 Mbps (+2 Mbps)"),
        ("0.000003", "0.000001", "3 bps → 1 bps (-2 bps)"),
        ("0", "10", "0 → 0.01 Gbps (+0.01 Gbps)"),
    ] {
        for (dir, avg) in [(&base, before), (&head, after)] {
            write_base_project(dir.path());
            let file = dir.path().join("physical/networks/net.yaml");
            fs::write(&file, fs::read_to_string(&file).unwrap().replace("100.0", "1000.0")).unwrap();
            let file = dir.path().join("logical/core.yaml");
            fs::write(&file, fs::read_to_string(&file).unwrap().replace("avg_mbps: 20.0", &format!("avg_mbps: {avg}"))).unwrap();
        }
        let out = run_arction_cli(&["diff", "--base", base.path().to_str().unwrap(), "--head", head.path().to_str().unwrap(), "--format", "markdown"]);
        let md = String::from_utf8(out.stdout).unwrap();
        assert!(md.contains(expected) && md.contains("1 Gbps → 1 Gbps"), "{md}");
    }
}
