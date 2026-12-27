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

fn assert_approx(actual: f64, expected: f64, context: &str) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "{context}: expected {expected}, got {actual}"
    );
}

#[test]
fn default_and_custom_power_modes_with_power_w_and_current_a_draw() {
    // 1. Default PowerModes (sleep, standby, normal, peak) with power_w and current_a draw
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: power-modes-default
  name: Default Power Modes Test
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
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
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.01
      standby:
        power_w: 6.0
      normal:
        power_w: 48.0
      peak:
        power_w: 72.0
  - id: node-sensor
    name: Front Sensor
    kind: sensor
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.005
      normal:
        current_a: 1.5
      peak:
        current_a: 2.0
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
    domain: domain-power
power_channels:
  - id: ch-ccu
    name: CCU Feed
    source: rail-12v
    targets:
      - node-ccu
    max_current_a: 20.0
    domain: domain-power
  - id: ch-sensor
    name: Sensor Feed
    source: rail-12v
    targets:
      - node-sensor
    max_power_w: 50.0
    domain: domain-power
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out.status.success(),
        "expected exit 0, stdout: {}, stderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "ok");

    let power = &report["budgets"]["power"];
    let modes: Vec<&str> = power["power_modes"]
        .as_array()
        .expect("power_modes array")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(modes, vec!["sleep", "standby", "normal", "peak"]);

    // ch-ccu: sleep 0.01A = 0.12W; standby 6W = 0.5A; normal 48W = 4A (20% of 20A); peak 72W = 6A (30% of 20A)
    let ch_ccu = &power["channels"]["ch-ccu"];
    assert_approx(
        ch_ccu["modes"]["sleep"]["current_a"].as_f64().unwrap(),
        0.01,
        "ch-ccu sleep current_a",
    );
    assert_approx(
        ch_ccu["modes"]["sleep"]["power_w"].as_f64().unwrap(),
        0.12,
        "ch-ccu sleep power_w",
    );
    assert_approx(
        ch_ccu["modes"]["standby"]["current_a"].as_f64().unwrap(),
        0.5,
        "ch-ccu standby current_a",
    );
    assert_approx(
        ch_ccu["modes"]["normal"]["current_a"].as_f64().unwrap(),
        4.0,
        "ch-ccu normal current_a",
    );
    assert_approx(
        ch_ccu["modes"]["normal"]["utilization_pct"].as_f64().unwrap(),
        20.0,
        "ch-ccu normal util",
    );
    assert_approx(
        ch_ccu["modes"]["peak"]["current_a"].as_f64().unwrap(),
        6.0,
        "ch-ccu peak current_a",
    );

    // ch-sensor: standby omitted -> 0W; normal 1.5A = 18W (36% of 50W); peak 2A = 24W (48% of 50W)
    let ch_sensor = &power["channels"]["ch-sensor"];
    assert_approx(
        ch_sensor["modes"]["standby"]["power_w"].as_f64().unwrap(),
        0.0,
        "ch-sensor standby power_w",
    );
    assert_approx(
        ch_sensor["modes"]["normal"]["power_w"].as_f64().unwrap(),
        18.0,
        "ch-sensor normal power_w",
    );
    assert_approx(
        ch_sensor["modes"]["normal"]["utilization_pct"].as_f64().unwrap(),
        36.0,
        "ch-sensor normal util",
    );

    // rail-12v totals: sleep 0.015A (0.18W), standby 0.5A (6W), normal 5.5A (66W), peak 8.0A (96W)
    let rail = &power["rails"]["rail-12v"];
    assert_approx(
        rail["modes"]["sleep"]["current_a"].as_f64().unwrap(),
        0.015,
        "rail sleep current_a",
    );
    assert_approx(
        rail["modes"]["normal"]["power_w"].as_f64().unwrap(),
        66.0,
        "rail normal power_w",
    );
    assert_approx(
        rail["modes"]["peak"]["current_a"].as_f64().unwrap(),
        8.0,
        "rail peak current_a",
    );
    assert_approx(
        rail["modes"]["peak"]["utilization_pct"].as_f64().unwrap(),
        8.0,
        "rail peak util",
    );

    // 2. Project-customized PowerModes + validation of unknown mode & dual power_w/current_a
    let custom_dir = TempDir::new().expect("create custom tempdir");
    let croot = custom_dir.path();
    write_file(
        croot,
        "arction.yaml",
        r#"
schema_version: 1
power_modes:
  - sleep
  - sentry
  - drive
"#,
    );
    write_file(
        croot,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        croot,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-cam
    name: Sentry Camera
    kind: sensor
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.002
      sentry:
        power_w: 6.0
      drive:
        power_w: 12.0
"#,
    );
    write_file(
        croot,
        "physical/power/power.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    max_current_a: 20.0
    domain: domain-power
power_channels:
  - id: ch-cam
    name: Camera Feed
    source: rail-12v
    targets:
      - node-cam
    max_current_a: 5.0
    domain: domain-power
"#,
    );

    let custom_out = run_arction_cli(&["check", croot.to_str().unwrap(), "--format", "json"]);
    assert!(
        custom_out.status.success(),
        "expected exit 0 for custom modes, stdout: {}",
        String::from_utf8_lossy(&custom_out.stdout)
    );
    let custom_report: Value = serde_json::from_slice(&custom_out.stdout).expect("valid JSON");
    let custom_modes: Vec<&str> = custom_report["budgets"]["power"]["power_modes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(custom_modes, vec!["sleep", "sentry", "drive"]);
    assert_approx(
        custom_report["budgets"]["power"]["rails"]["rail-12v"]["modes"]["sentry"]["current_a"]
            .as_f64()
            .unwrap(),
        0.5,
        "custom sentry mode current_a",
    );

    // 3. Unknown mode, empty draw entry, and ambiguous both-units draw emit blocking errors
    write_file(
        croot,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-cam
    name: Sentry Camera
    kind: sensor
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      undeclared_mode:
        power_w: 5.0
      sentry: {}
      drive:
        power_w: 12.0
        current_a: 1.0
"#,
    );
    let bad_out = run_arction_cli(&["check", croot.to_str().unwrap(), "--format", "json"]);
    assert!(!bad_out.status.success(), "expected non-zero exit");
    let bad_report: Value = serde_json::from_slice(&bad_out.stdout).expect("valid JSON");
    let problems = bad_report["problems"].as_array().unwrap();
    assert!(
        problems
            .iter()
            .any(|d| d["code"] == "unknown_power_mode" && d["entity_id"] == "node-cam"),
        "expected unknown_power_mode error, got: {problems:?}"
    );
    let invalid_draws: Vec<&Value> = problems
        .iter()
        .filter(|d| d["code"] == "invalid_power_draw" && d["entity_id"] == "node-cam")
        .collect();
    assert_eq!(
        invalid_draws.len(),
        2,
        "expected invalid_power_draw errors for both empty entry and dual-unit entry, got: {problems:?}"
    );
}

#[test]
fn multilevel_cascading_rollup_with_dcdc_conversion_efficiency() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root,
        "physical/nodes/tree.yaml",
        r#"
nodes:
  - id: node-pdu
    name: Main 48V PDU
    kind: pdu
    domain: domain-power
    voltage_v: 48.0
    power_draw:
      sleep:
        power_w: 0.48
      normal:
        power_w: 12.0
  - id: node-zone
    name: Front Zone Controller
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.01
      normal:
        power_w: 36.0
  - id: node-sensor
    name: Lidar Sensor
    kind: sensor
    domain: domain-power
    voltage_v: 5.0
    power_draw:
      sleep:
        current_a: 0.004
      normal:
        power_w: 10.0
  - id: node-actuator
    name: Smart Valve Actuator
    kind: actuator
    domain: domain-power
    power_draw:
      sleep:
        power_w: 0.06
      normal:
        current_a: 2.0
"#,
    );
    write_file(
        root,
        "physical/power/tree.yaml",
        r#"
power_rails:
  - id: rail-48v
    name: 48V Backbone Rail
    voltage_v: 48.0
    max_power_w: 1000.0
    max_current_a: 25.0
    domain: domain-power
power_channels:
  - id: ch-pdu
    name: Rail to PDU
    source: rail-48v
    targets:
      - node-pdu
    max_current_a: 20.0
    domain: domain-power
  - id: ch-dcdc-12v
    name: PDU 48V-to-12V DC-DC
    source: node-pdu
    targets:
      - node-zone
    voltage_v: 12.0
    efficiency: 0.9
    max_current_a: 20.0
    domain: domain-power
  - id: ch-sensor-5v
    name: Zone 12V-to-5V Sensor Feed
    source: node-zone
    targets:
      - node-sensor
      - node-actuator
    voltage_v: 5.0
    efficiency: 0.8
    max_current_a: 10.0
    domain: domain-power
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out.status.success(),
        "expected exit 0, stdout: {}, stderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "ok");
    let power = &report["budgets"]["power"];

    // Leaf channel: ch-sensor-5v (normal: 10W + 2A*5V = 20W out -> 25W in @ 0.8 eff, 4A @ 5V = 40%)
    let ch_sens_norm = &power["channels"]["ch-sensor-5v"]["modes"]["normal"];
    assert_approx(ch_sens_norm["power_w"].as_f64().unwrap(), 20.0, "ch-sensor-5v normal out");
    assert_approx(ch_sens_norm["input_power_w"].as_f64().unwrap(), 25.0, "ch-sensor-5v normal in");
    assert_approx(ch_sens_norm["current_a"].as_f64().unwrap(), 4.0, "ch-sensor-5v normal A");
    assert_approx(ch_sens_norm["utilization_pct"].as_f64().unwrap(), 40.0, "ch-sensor-5v normal util");

    // Middle channel: ch-dcdc-12v (normal: 36W own + 25W downstream = 61W out -> 61/0.9 W in)
    let ch_dcdc_norm = &power["channels"]["ch-dcdc-12v"]["modes"]["normal"];
    assert_approx(ch_dcdc_norm["power_w"].as_f64().unwrap(), 61.0, "ch-dcdc-12v normal out");
    assert_approx(
        ch_dcdc_norm["input_power_w"].as_f64().unwrap(),
        61.0 / 0.9,
        "ch-dcdc-12v normal in",
    );
    assert_approx(
        ch_dcdc_norm["current_a"].as_f64().unwrap(),
        61.0 / 12.0,
        "ch-dcdc-12v normal A",
    );

    // Top channel & rail: normal = 12W own + 61/0.9 W downstream
    let expected_normal = 12.0 + (61.0 / 0.9);
    let ch_pdu_norm = &power["channels"]["ch-pdu"]["modes"]["normal"];
    assert_approx(ch_pdu_norm["power_w"].as_f64().unwrap(), expected_normal, "ch-pdu normal W");
    assert_approx(
        ch_pdu_norm["current_a"].as_f64().unwrap(),
        expected_normal / 48.0,
        "ch-pdu normal A",
    );

    let rail_norm = &power["rails"]["rail-48v"]["modes"]["normal"];
    assert_approx(rail_norm["power_w"].as_f64().unwrap(), expected_normal, "rail-48v normal W");
    assert_approx(
        rail_norm["current_a"].as_f64().unwrap(),
        expected_normal / 48.0,
        "rail-48v normal A",
    );

    // Sleep mode independent cascading rollup:
    // sensor (0.02W) + actuator (0.06W) = 0.08W out -> 0.10W in
    // zone (0.12W + 0.10W = 0.22W) -> 0.22/0.9 W in
    // pdu (0.48W + 0.22/0.9 W) -> rail-48v
    let expected_sleep = 0.48 + (0.22 / 0.9);
    let rail_sleep = &power["rails"]["rail-48v"]["modes"]["sleep"];
    assert_approx(rail_sleep["power_w"].as_f64().unwrap(), expected_sleep, "rail-48v sleep W");
    assert_approx(
        rail_sleep["current_a"].as_f64().unwrap(),
        expected_sleep / 48.0,
        "rail-48v sleep A",
    );
}

#[test]
fn n1_redundant_worst_case_100pct_vs_explicit_share_ratio() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root,
        "physical/nodes/redundant.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Safety CCU
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.02
      normal:
        power_w: 60.0
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.005
      normal:
        power_w: 12.0
  - id: node-hvac
    name: Load-Shared HVAC
    kind: actuator
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 100.0
  - id: node-aux
    name: Single-Fed Aux
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 20.0
  - id: node-steer
    name: Asymmetric Dual-Fed Steer
    kind: actuator
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 50.0
"#,
    );
    write_file(
        root,
        "physical/power/redundant.yaml",
        r#"
power_rails:
  - id: rail-12v-pri
    name: Primary 12V Rail
    voltage_v: 12.0
    max_power_w: 500.0
    domain: domain-power
  - id: rail-12v-sec
    name: Secondary 12V Rail
    voltage_v: 12.0
    max_power_w: 500.0
    domain: domain-power
power_channels:
  - id: ch-ccu-radar
    name: CCU to Radar
    source: node-ccu
    targets:
      - node-radar
    max_power_w: 50.0
    domain: domain-power
  - id: ch-pri-ccu
    name: Primary CCU Feed (N-1 default)
    source: rail-12v-pri
    targets:
      - node-ccu
    max_power_w: 200.0
    domain: domain-power
  - id: ch-sec-ccu
    name: Secondary CCU Feed (N-1 default)
    source: rail-12v-sec
    targets:
      - node-ccu
    max_power_w: 200.0
    domain: domain-power
  - id: ch-pri-hvac
    name: Primary HVAC Feed (60% share + single-fed aux)
    source: rail-12v-pri
    targets:
      - node-hvac
      - node-aux
    share_ratio: 0.6
    max_power_w: 200.0
    domain: domain-power
  - id: ch-sec-hvac
    name: Secondary HVAC Feed (40% share)
    source: rail-12v-sec
    targets:
      - node-hvac
    share_ratio: 0.4
    max_power_w: 200.0
    domain: domain-power
  - id: ch-pri-steer
    name: Primary Steer Feed (50% explicit)
    source: rail-12v-pri
    targets:
      - node-steer
    share_ratio: 0.5
    max_power_w: 200.0
    domain: domain-power
  - id: ch-sec-steer
    name: Secondary Steer Feed (100% N-1 default)
    source: rail-12v-sec
    targets:
      - node-steer
    max_power_w: 200.0
    domain: domain-power
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out.status.success(),
        "expected exit 0, stdout: {}, stderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "ok");
    let power = &report["budgets"]["power"];

    // N-1 default on dual-fed node-ccu (60W own + 12W radar = 72W normal; 0.025A = 0.3W sleep)
    for ch_id in ["ch-pri-ccu", "ch-sec-ccu"] {
        assert_approx(
            power["channels"][ch_id]["modes"]["normal"]["power_w"]
                .as_f64()
                .unwrap(),
            72.0,
            ch_id,
        );
        assert_approx(
            power["channels"][ch_id]["modes"]["sleep"]["current_a"]
                .as_f64()
                .unwrap(),
            0.025,
            ch_id,
        );
    }

    // Explicit share_ratio on multi-fed node-hvac (60/40) + 100% on single-fed node-aux (20W)
    assert_approx(
        power["channels"]["ch-pri-hvac"]["modes"]["normal"]["power_w"]
            .as_f64()
            .unwrap(),
        80.0,
        "ch-pri-hvac normal",
    );
    assert_approx(
        power["channels"]["ch-sec-hvac"]["modes"]["normal"]["power_w"]
            .as_f64()
            .unwrap(),
        40.0,
        "ch-sec-hvac normal",
    );

    // Asymmetric share_ratio on node-steer: 0.5 explicit vs 1.0 default
    assert_approx(
        power["channels"]["ch-pri-steer"]["modes"]["normal"]["power_w"]
            .as_f64()
            .unwrap(),
        25.0,
        "ch-pri-steer normal",
    );
    assert_approx(
        power["channels"]["ch-sec-steer"]["modes"]["normal"]["power_w"]
            .as_f64()
            .unwrap(),
        50.0,
        "ch-sec-steer normal",
    );

    // Rail totals:
    // rail-12v-pri: 72 + 80 + 25 = 177 W
    // rail-12v-sec: 72 + 40 + 50 = 162 W
    assert_approx(
        power["rails"]["rail-12v-pri"]["modes"]["normal"]["power_w"]
            .as_f64()
            .unwrap(),
        177.0,
        "rail-12v-pri normal",
    );
    assert_approx(
        power["rails"]["rail-12v-sec"]["modes"]["normal"]["power_w"]
            .as_f64()
            .unwrap(),
        162.0,
        "rail-12v-sec normal",
    );
}

#[test]
fn power_topology_cycles_emit_blocking_errors_without_breaking_acyclic_branches() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root,
        "physical/nodes/cycles.yaml",
        r#"
nodes:
  - id: node-self
    name: Self Loop Node
    kind: pdu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
  - id: node-a
    name: Cycle Node A
    kind: pdu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 10.0
  - id: node-b
    name: Cycle Node B
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 15.0
  - id: node-c
    name: Cycle Node C
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 20.0
  - id: node-healthy
    name: Healthy Sibling Node
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 24.0
"#,
    );
    write_file(
        root,
        "physical/power/cycles.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    max_power_w: 500.0
    domain: domain-power
power_channels:
  - id: ch-self
    name: Self Loop Channel
    source: node-self
    targets:
      - node-self
    domain: domain-power
  - id: ch-rail-a
    name: Rail to A
    source: rail-12v
    targets:
      - node-a
    domain: domain-power
  - id: ch-ab
    name: A to B
    source: node-a
    targets:
      - node-b
    domain: domain-power
  - id: ch-bc
    name: B to C
    source: node-b
    targets:
      - node-c
    domain: domain-power
  - id: ch-ca
    name: C back to A
    source: node-c
    targets:
      - node-a
    domain: domain-power
  - id: ch-healthy
    name: Healthy Branch
    source: rail-12v
    targets:
      - node-healthy
    max_power_w: 100.0
    domain: domain-power
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success(), "expected non-zero exit for cycles");

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();

    let cycle_problems: Vec<&Value> = problems
        .iter()
        .filter(|d| d["code"] == "power_topology_cycle" && d["severity"] == "error")
        .collect();
    assert!(
        cycle_problems.len() >= 2,
        "expected cycle problems for both self-loop and 3-node cycle, got: {cycle_problems:?}"
    );
    assert!(
        cycle_problems.iter().any(|d| {
            d["message"].as_str().unwrap_or("").contains("node-self")
        }),
        "expected self-loop problem, got: {cycle_problems:?}"
    );
    assert!(
        cycle_problems.iter().any(|d| {
            let msg = d["message"].as_str().unwrap_or("");
            msg.contains("node-a") && msg.contains("node-b") && msg.contains("node-c")
        }),
        "expected 3-node cycle problem, got: {cycle_problems:?}"
    );

    // Acyclic sibling branch still calculates cleanly
    assert_approx(
        report["budgets"]["power"]["channels"]["ch-healthy"]["modes"]["normal"]["power_w"]
            .as_f64()
            .unwrap(),
        24.0,
        "healthy sibling branch normal power",
    );
}

#[test]
fn voltage_domain_mismatches_and_missing_voltage_emit_blocking_errors() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root,
        "physical/nodes/voltage.yaml",
        r#"
nodes:
  - id: node-12v-from-48v
    name: 12V ECU on 48V Channel
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 12.0
  - id: node-12v-no-eff
    name: 12V ECU on Non-Converting Channel
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
  - id: node-5v-on-12v-dcdc
    name: 5V Sensor on 12V DC-DC
    kind: sensor
    domain: domain-power
    voltage_v: 5.0
  - id: node-conflicting-feeds
    name: Undeclared Voltage Node with Conflicting Feeds
    kind: ecu
    domain: domain-power
    power_draw:
      normal:
        power_w: 12.0
  - id: node-orphan-current
    name: Orphan Node With Current Draw Only
    kind: sensor
    domain: domain-power
    power_draw:
      normal:
        current_a: 1.5
"#,
    );
    write_file(
        root,
        "physical/power/voltage.yaml",
        r#"
power_rails:
  - id: rail-48v
    name: 48V Rail
    voltage_v: 48.0
    max_power_w: 1000.0
    domain: domain-power
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    max_power_w: 500.0
    domain: domain-power
power_channels:
  - id: ch-48v-direct
    name: 48V Direct Feed to 12V Node
    source: rail-48v
    targets:
      - node-12v-from-48v
    domain: domain-power
  - id: ch-no-eff-stepdown
    name: Channel Claiming 12V on 48V Rail Without Efficiency
    source: rail-48v
    voltage_v: 12.0
    targets:
      - node-12v-no-eff
    domain: domain-power
  - id: ch-dcdc-12v-to-5v
    name: 12V DC-DC Wired to 5V Sensor
    source: rail-48v
    voltage_v: 12.0
    efficiency: 0.9
    targets:
      - node-5v-on-12v-dcdc
    domain: domain-power
  - id: ch-conflict-12v
    name: 12V Feed to Conflict Node
    source: rail-12v
    targets:
      - node-conflicting-feeds
    domain: domain-power
  - id: ch-conflict-48v
    name: 48V Feed to Conflict Node
    source: rail-48v
    targets:
      - node-conflicting-feeds
    domain: domain-power
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !out.status.success(),
        "expected non-zero exit for voltage mismatches"
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();

    let has_mismatch = |entity: &str| {
        problems.iter().any(|d| {
            d["code"] == "voltage_domain_mismatch"
                && d["severity"] == "error"
                && d["entity_id"] == entity
        })
    };

    assert!(
        has_mismatch("ch-48v-direct"),
        "expected mismatch for ch-48v-direct (48V -> 12V node), got: {problems:?}"
    );
    assert!(
        has_mismatch("ch-no-eff-stepdown"),
        "expected mismatch for ch-no-eff-stepdown (48V rail -> 12V channel without efficiency), got: {problems:?}"
    );
    assert!(
        has_mismatch("ch-dcdc-12v-to-5v"),
        "expected mismatch for ch-dcdc-12v-to-5v (12V DC-DC -> 5V node), got: {problems:?}"
    );
    assert!(
        has_mismatch("node-conflicting-feeds"),
        "expected mismatch for node-conflicting-feeds (12V vs 48V feeds), got: {problems:?}"
    );
    assert!(
        problems.iter().any(|d| {
            d["code"] == "missing_power_voltage"
                && d["severity"] == "error"
                && d["entity_id"] == "node-orphan-current"
        }),
        "expected missing_power_voltage for node-orphan-current, got: {problems:?}"
    );
}

#[test]
fn dark_current_and_per_mode_thresholds_enforce_warnings_errors_rules_and_human_output() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    // 1. Dark-current warning (exit 0) in sleep mode while normal mode is healthy
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
budgets:
  power:
    warning_pct: 80.0
    error_pct: 95.0
    modes:
      sleep:
        warning_pct: 75.0
        error_pct: 100.0
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root,
        "physical/nodes/dark.yaml",
        r#"
nodes:
  - id: node-bcm
    name: Body Control Module
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.042
      normal:
        current_a: 10.0
      peak:
        current_a: 15.0
"#,
    );
    write_file(
        root,
        "physical/power/dark.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: 12V Battery Rail
    voltage_v: 12.0
    max_current_a: 150.0
    mode_limits:
      sleep:
        max_current_a: 0.05
    domain: domain-power
power_channels:
  - id: ch-bcm
    name: BCM Feed
    source: rail-12v
    targets:
      - node-bcm
    max_current_a: 20.0
    mode_limits:
      sleep:
        max_current_a: 0.05
    domain: domain-power
"#,
    );

    // 0.042 / 0.05 = 84% > 75% sleep warning, <= 100% sleep error -> warnings only, exit 0
    let warn_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        warn_out.status.success(),
        "sleep warning only should exit 0, stdout: {}",
        String::from_utf8_lossy(&warn_out.stdout)
    );
    let warn_report: Value = serde_json::from_slice(&warn_out.stdout).expect("valid JSON");
    assert_eq!(warn_report["status"], "warning");
    assert_eq!(warn_report["summary"]["errors"], 0);
    assert_eq!(warn_report["summary"]["warnings"], 2);
    assert_eq!(
        warn_report["budgets"]["power"]["rails"]["rail-12v"]["modes"]["sleep"]["status"],
        "warning"
    );
    assert_eq!(
        warn_report["budgets"]["power"]["rails"]["rail-12v"]["modes"]["normal"]["status"],
        "ok"
    );
    assert_eq!(
        warn_report["budgets"]["power"]["rails"]["rail-12v"]["status"],
        "warning"
    );
    assert_eq!(
        warn_report["budgets"]["power"]["channels"]["ch-bcm"]["modes"]["sleep"]["status"],
        "warning"
    );
    let warn_problems = warn_report["problems"].as_array().unwrap();
    assert!(warn_problems.iter().any(|d| {
        d["code"] == "power_rail_budget_warning"
            && d["severity"] == "warning"
            && d["entity_id"] == "rail-12v"
            && d["message"].as_str().unwrap_or("").contains("sleep")
    }));
    assert!(warn_problems.iter().any(|d| {
        d["code"] == "power_channel_budget_warning"
            && d["severity"] == "warning"
            && d["entity_id"] == "ch-bcm"
            && d["message"].as_str().unwrap_or("").contains("sleep")
    }));

    // Human output includes Power Budget section with rail, channel, and sleep mode
    let human_out = run_arction_cli(&["check", root.to_str().unwrap()]);
    assert!(human_out.status.success());
    let human_stdout = String::from_utf8_lossy(&human_out.stdout);
    assert!(
        human_stdout.contains("Power Budget"),
        "expected Power Budget section in human output:\n{human_stdout}"
    );
    assert!(
        human_stdout.contains("rail-12v")
            && human_stdout.contains("ch-bcm")
            && human_stdout.contains("sleep")
            && human_stdout.contains("sleep: warn > 75.0%, error > 100.0%"),
        "expected rail-12v, ch-bcm, sleep mode, and sleep threshold override in human output:\n{human_stdout}"
    );

    // 2. Dark-current error breach (0.06A > 0.05A = 120% > 100%) + peak channel warning (17A / 20A = 85% > 80%)
    write_file(
        root,
        "physical/nodes/dark.yaml",
        r#"
nodes:
  - id: node-bcm
    name: Body Control Module
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.06
      normal:
        current_a: 10.0
      peak:
        current_a: 17.0
"#,
    );

    let err_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !err_out.status.success(),
        "sleep dark-current breach must fail with non-zero exit"
    );
    let err_report: Value = serde_json::from_slice(&err_out.stdout).expect("valid JSON");
    assert_eq!(err_report["status"], "error");
    assert_eq!(
        err_report["budgets"]["power"]["rails"]["rail-12v"]["modes"]["sleep"]["status"],
        "error"
    );
    assert_eq!(
        err_report["budgets"]["power"]["channels"]["ch-bcm"]["modes"]["sleep"]["status"],
        "error"
    );
    assert_eq!(
        err_report["budgets"]["power"]["channels"]["ch-bcm"]["modes"]["peak"]["status"],
        "warning"
    );
    let err_problems = err_report["problems"].as_array().unwrap();
    assert!(err_problems.iter().any(|d| {
        d["code"] == "power_rail_budget_exceeded"
            && d["severity"] == "error"
            && d["entity_id"] == "rail-12v"
    }));
    assert!(err_problems.iter().any(|d| {
        d["code"] == "power_channel_budget_exceeded"
            && d["severity"] == "error"
            && d["entity_id"] == "ch-bcm"
    }));
    assert!(err_problems.iter().any(|d| {
        d["code"] == "power_channel_budget_warning"
            && d["severity"] == "warning"
            && d["entity_id"] == "ch-bcm"
            && d["message"].as_str().unwrap_or("").contains("peak")
    }));

    // 3. Rule severity overrides: downgrade exceeded to warning, turn channel warning off -> exit 0
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
budgets:
  power:
    warning_pct: 80.0
    error_pct: 95.0
    modes:
      sleep:
        warning_pct: 75.0
        error_pct: 100.0
rules:
  power_rail_budget_exceeded: warning
  power_channel_budget_exceeded: warning
  power_channel_budget_warning: off
"#,
    );
    let override_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        override_out.status.success(),
        "downgraded power budget rules should exit 0, stdout: {}",
        String::from_utf8_lossy(&override_out.stdout)
    );
    let override_report: Value = serde_json::from_slice(&override_out.stdout).expect("valid JSON");
    assert_eq!(override_report["status"], "warning");
    assert_eq!(override_report["summary"]["errors"], 0);
    assert_eq!(override_report["summary"]["warnings"], 2);
}

#[test]
fn manifest_power_modes_validation_zero_capacity_and_cascading_voltage_mismatch() {
    // 1. Invalid manifest power_modes, mode thresholds, and mode_limits
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
power_modes:
  - sleep
  - sleep
  - Bad Mode
budgets:
  power:
    modes:
      sleep:
        warning_pct: 90.0
        error_pct: 80.0
      ghost_mode:
        warning_pct: 70.0
        error_pct: 90.0
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root,
        "physical/power/bad.yaml",
        r#"
power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 0.0
    mode_limits:
      ghost_mode:
        max_current_a: 1.0
    domain: domain-power
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success());
    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    let problems = report["problems"].as_array().unwrap();

    assert!(problems
        .iter()
        .any(|d| d["code"] == "invalid_power_modes" && d["file"] == "arction.yaml"));
    assert!(problems
        .iter()
        .any(|d| d["code"] == "invalid_slug_id" && d["entity_id"] == "Bad Mode"));
    assert!(problems
        .iter()
        .any(|d| d["code"] == "invalid_budget_threshold" && d["entity_id"] == "sleep"));
    assert!(problems
        .iter()
        .any(|d| d["code"] == "unknown_power_mode" && d["entity_id"] == "ghost_mode"));
    assert!(problems
        .iter()
        .any(|d| d["code"] == "unknown_power_mode" && d["entity_id"] == "rail-12v"));
    assert!(problems
        .iter()
        .any(|d| d["code"] == "invalid_numeric_value" && d["entity_id"] == "rail-12v"));

    // 2. Zero-capacity mode limit breach + cascading voltage mismatch through intermediate PDU
    let dir2 = TempDir::new().expect("create tempdir 2");
    let root2 = dir2.path();
    write_file(root2, "arction.yaml", "schema_version: 1\n");
    write_file(
        root2,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root2,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-pdu
    name: 48V PDU (inherits 48V)
    kind: pdu
    domain: domain-power
  - id: node-ecu-12v
    name: 12V ECU
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.005
      normal:
        power_w: 12.0
"#,
    );
    write_file(
        root2,
        "physical/power/power.yaml",
        r#"
power_rails:
  - id: rail-48v
    name: 48V Rail
    voltage_v: 48.0
    max_power_w: 500.0
    mode_limits:
      sleep:
        max_current_a: 0.0
    domain: domain-power
power_channels:
  - id: ch-rail-pdu
    name: Rail to PDU
    source: rail-48v
    targets:
      - node-pdu
    domain: domain-power
  - id: ch-pdu-ecu
    name: PDU 48V Passthrough to 12V ECU
    source: node-pdu
    targets:
      - node-ecu-12v
    domain: domain-power
"#,
    );

    let out2 = run_arction_cli(&["check", root2.to_str().unwrap(), "--format", "json"]);
    assert!(!out2.status.success());
    let report2: Value = serde_json::from_slice(&out2.stdout).expect("valid JSON");
    let problems2 = report2["problems"].as_array().unwrap();

    // Cascading inherited 48V from rail-48v -> node-pdu -> ch-pdu-ecu mismatches 12V node-ecu-12v
    assert!(
        problems2.iter().any(|d| {
            d["code"] == "voltage_domain_mismatch" && d["entity_id"] == "ch-pdu-ecu"
        }),
        "expected cascading voltage_domain_mismatch on ch-pdu-ecu, got: {problems2:?}"
    );
    // Zero-capacity dark-current limit in sleep mode breaches when draw > 0
    assert!(
        problems2.iter().any(|d| {
            d["code"] == "power_rail_budget_exceeded"
                && d["entity_id"] == "rail-48v"
                && d["message"].as_str().unwrap_or("").contains("sleep")
        }),
        "expected zero-capacity power_rail_budget_exceeded in sleep mode, got: {problems2:?}"
    );

    // Human output must NOT label a 0.0 A capped rail breach as (unbounded)
    let human_out2 = run_arction_cli(&["check", root2.to_str().unwrap()]);
    assert!(!human_out2.status.success());
    let human_stdout2 = String::from_utf8_lossy(&human_out2.stdout);
    let sleep_line = human_stdout2
        .lines()
        .find(|line| line.contains("sleep:") && line.contains("0.000 A"))
        .expect("expected sleep line with 0.000 A cap in human output");
    assert!(
        !sleep_line.contains("(unbounded)"),
        "zero-capacity breach must not be labeled (unbounded): {sleep_line}"
    );
}

#[test]
fn multi_fed_share_ratio_summing_below_one_emits_blocking_error() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-power
    name: Power Team
domains:
  - id: domain-power
    name: Power
    default_owner: team-power
"#,
    );
    write_file(
        root,
        "physical/nodes/under.yaml",
        r#"
nodes:
  - id: node-under
    name: Under-Allocated Redundant Node
    kind: ecu
    domain: domain-power
    voltage_v: 12.0
    power_draw:
      normal:
        power_w: 100.0
"#,
    );
    write_file(
        root,
        "physical/power/under.yaml",
        r#"
power_rails:
  - id: rail-12v-a
    name: 12V Rail A
    voltage_v: 12.0
    max_power_w: 200.0
    domain: domain-power
  - id: rail-12v-b
    name: 12V Rail B
    voltage_v: 12.0
    max_power_w: 200.0
    domain: domain-power
power_channels:
  - id: ch-a
    name: Feed A (30%)
    source: rail-12v-a
    targets:
      - node-under
    share_ratio: 0.3
    domain: domain-power
  - id: ch-b
    name: Feed B (30%)
    source: rail-12v-b
    targets:
      - node-under
    share_ratio: 0.3
    domain: domain-power
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !out.status.success(),
        "share_ratio sum < 1.0 must fail with non-zero exit"
    );
    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();
    assert!(
        problems.iter().any(|d| {
            d["code"] == "power_share_ratio_under_allocated"
                && d["severity"] == "error"
                && d["entity_id"] == "node-under"
                && d["file"] == "physical/nodes/under.yaml"
        }),
        "expected power_share_ratio_under_allocated error on node-under, got: {problems:?}"
    );
}






