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
fn signal_and_service_bandwidth_and_intra_node_zero_load() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: bw-test
  name: Bandwidth Test
"#,
    );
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
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-adas
  - id: fn-b
    name: Function B
    domain: domain-adas
  - id: fn-c
    name: Function C
    domain: domain-adas
interfaces:
  - id: if-intra
    name: Intra-Node Service
    kind: service
    domain: domain-adas
    producer: fn-a
    consumers:
      - fn-b
    avg_mbps: 50.0
    peak_mbps: 80.0
  - id: if-sig-periodic
    name: Periodic Signal
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers:
      - fn-c
    payload_bytes: 1000
    rate_hz: 1000.0
    overhead_factor: 1.25
  - id: if-sig-explicit
    name: Explicit Signal
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers:
      - fn-c
    bandwidth_mbps: 5.0
  - id: if-svc
    name: Cross-Node Service
    kind: service
    domain: domain-adas
    producer: fn-a
    consumers:
      - fn-c
    avg_mbps: 15.0
    peak_mbps: 35.0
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
    domain: domain-adas
  - id: node-fz
    name: Front Zone
    kind: ecu
    domain: domain-adas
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
    domain: domain-adas
links:
  - id: link-ccu-eth
    name: CCU Eth Link
    from_node: node-ccu
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-adas
  - id: link-fz-eth
    name: FZ Eth Link
    from_node: node-fz
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-adas
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-a
    function: fn-a
    node: node-ccu
    domain: domain-adas
  - id: alloc-b
    function: fn-b
    node: node-ccu
    domain: domain-adas
  - id: alloc-c
    function: fn-c
    node: node-fz
    domain: domain-adas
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
    assert_eq!(report["summary"]["errors"], 0);
    assert_eq!(report["summary"]["warnings"], 0);

    // Intra-node interface incurs zero external load
    let intra = &report["budgets"]["network"]["routes"]["if-intra"];
    assert_eq!(intra["kind"], "intra_node");
    assert_eq!(intra["traversed_networks"].as_array().unwrap().len(), 0);
    assert_eq!(intra["traversed_links"].as_array().unwrap().len(), 0);

    // Cross-node load: 10.0 + 5.0 + 15.0 = 30.0 avg, 10.0 + 5.0 + 35.0 = 50.0 peak
    let net = &report["budgets"]["network"]["networks"]["net-eth"];
    assert_approx(net["avg_mbps"].as_f64().unwrap(), 30.0, "net-eth avg_mbps");
    assert_approx(net["peak_mbps"].as_f64().unwrap(), 50.0, "net-eth peak_mbps");
    assert_approx(
        net["avg_utilization_pct"].as_f64().unwrap(),
        30.0,
        "net-eth avg_utilization_pct",
    );
    assert_approx(
        net["peak_utilization_pct"].as_f64().unwrap(),
        50.0,
        "net-eth peak_utilization_pct",
    );
    assert_eq!(net["status"], "ok");
    let net_ifaces: Vec<&str> = net["interfaces"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(net_ifaces, vec!["if-sig-explicit", "if-sig-periodic", "if-svc"]);

    for link_id in ["link-ccu-eth", "link-fz-eth"] {
        let link = &report["budgets"]["network"]["links"][link_id];
        assert_approx(link["avg_mbps"].as_f64().unwrap(), 30.0, link_id);
        assert_approx(link["peak_mbps"].as_f64().unwrap(), 50.0, link_id);
        assert_eq!(link["status"], "ok");
    }
}

#[test]
fn invalid_signal_and_service_bandwidth_fields_emit_errors() {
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
        "logical/bad_bw.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-adas
  - id: fn-b
    name: Function B
    domain: domain-adas
interfaces:
  - id: if-sig-incomplete
    name: Incomplete Signal
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers:
      - fn-b
    payload_bytes: 64
  - id: if-sig-bad-overhead
    name: Bad Overhead Signal
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers:
      - fn-b
    payload_bytes: 64
    rate_hz: 100.0
    overhead_factor: 0.5
  - id: if-svc-inverted
    name: Inverted Peak Service
    kind: service
    domain: domain-adas
    producer: fn-a
    consumers:
      - fn-b
    avg_mbps: 30.0
    peak_mbps: 20.0
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success(), "expected non-zero exit");

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();

    assert!(problems.iter().any(|d| {
        d["code"] == "invalid_interface_bandwidth"
            && d["entity_id"] == "if-sig-incomplete"
            && d["severity"] == "error"
    }));
    assert!(problems.iter().any(|d| {
        d["code"] == "invalid_interface_bandwidth"
            && d["entity_id"] == "if-sig-bad-overhead"
            && d["severity"] == "error"
    }));
    assert!(problems.iter().any(|d| {
        d["code"] == "invalid_interface_bandwidth"
            && d["entity_id"] == "if-svc-inverted"
            && d["severity"] == "error"
    }));
}

#[test]
fn multihop_zonal_gateway_infers_unique_shortest_path_and_charges_every_hop() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
    );
    write_file(
        root,
        "logical/zonal.yaml",
        r#"
functions:
  - id: fn-radar
    name: Radar Sensing
    domain: domain-arch
  - id: fn-fusion
    name: Sensor Fusion
    domain: domain-arch
  - id: fn-zone-mgr
    name: Front Zone Manager
    domain: domain-arch
  - id: fn-rear-mgr
    name: Rear Zone Manager
    domain: domain-arch
interfaces:
  - id: if-radar-track
    name: Radar Track Signal
    kind: signal
    domain: domain-arch
    producer: fn-radar
    consumers:
      - fn-fusion
    payload_bytes: 64
    rate_hz: 1000.0
    overhead_factor: 1.25
  - id: if-zone-diag
    name: Zone Diagnostics Service
    kind: service
    domain: domain-arch
    producer: fn-fusion
    consumers:
      - fn-zone-mgr
      - fn-rear-mgr
    avg_mbps: 10.0
    peak_mbps: 20.0
"#,
    );
    write_file(
        root,
        "physical/nodes/zonal.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-arch
  - id: node-front-zone
    name: Front Zone Controller
    kind: ecu
    domain: domain-arch
  - id: node-rear-zone
    name: Rear Zone Controller
    kind: ecu
    domain: domain-arch
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "physical/networks/zonal.yaml",
        r#"
networks:
  - id: net-eth-backbone
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: net-can-front
    name: Front CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-arch
links:
  - id: link-ccu-eth
    name: CCU Ethernet
    from_node: node-ccu
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-fz-eth
    name: Front Zone Ethernet
    from_node: node-front-zone
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-rz-eth
    name: Rear Zone Ethernet
    from_node: node-rear-zone
    network: net-eth-backbone
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-fz-can
    name: Front Zone CAN-FD
    from_node: node-front-zone
    network: net-can-front
    max_bandwidth_mbps: 5.0
    domain: domain-arch
  - id: link-radar-can
    name: Radar CAN-FD
    from_node: node-radar
    network: net-can-front
    max_bandwidth_mbps: 5.0
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "allocations/zonal.yaml",
        r#"
function_allocations:
  - id: alloc-radar
    function: fn-radar
    node: node-radar
    domain: domain-arch
  - id: alloc-fusion
    function: fn-fusion
    node: node-ccu
    domain: domain-arch
  - id: alloc-fz
    function: fn-zone-mgr
    node: node-front-zone
    domain: domain-arch
  - id: alloc-rz
    function: fn-rear-mgr
    node: node-rear-zone
    domain: domain-arch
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

    let radar_route = &report["budgets"]["network"]["routes"]["if-radar-track"];
    assert_eq!(radar_route["kind"], "inferred");
    let radar_nets: Vec<&str> = radar_route["traversed_networks"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(radar_nets, vec!["net-can-front", "net-eth-backbone"]);
    let radar_links: Vec<&str> = radar_route["traversed_links"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(
        radar_links,
        vec![
            "link-ccu-eth",
            "link-fz-can",
            "link-fz-eth",
            "link-radar-can"
        ]
    );

    // CAN side carries only if-radar-track (0.64 Mbps)
    let can = &report["budgets"]["network"]["networks"]["net-can-front"];
    assert_approx(can["avg_mbps"].as_f64().unwrap(), 0.64, "net-can-front avg");
    assert_approx(
        can["peak_mbps"].as_f64().unwrap(),
        0.64,
        "net-can-front peak",
    );
    assert_approx(
        can["peak_utilization_pct"].as_f64().unwrap(),
        12.8,
        "net-can-front util",
    );

    // Backbone + CCU + FZ links carry if-radar-track (0.64) + if-zone-diag (10 avg / 20 peak, charged once!)
    for (kind, id) in [
        ("networks", "net-eth-backbone"),
        ("links", "link-ccu-eth"),
        ("links", "link-fz-eth"),
    ] {
        let entry = &report["budgets"]["network"][kind][id];
        assert_approx(entry["avg_mbps"].as_f64().unwrap(), 10.64, id);
        assert_approx(entry["peak_mbps"].as_f64().unwrap(), 20.64, id);
    }

    // Rear zone link carries only if-zone-diag (10 avg / 20 peak)
    let rz_link = &report["budgets"]["network"]["links"]["link-rz-eth"];
    assert_approx(rz_link["avg_mbps"].as_f64().unwrap(), 10.0, "link-rz-eth avg");
    assert_approx(
        rz_link["peak_mbps"].as_f64().unwrap(),
        20.0,
        "link-rz-eth peak",
    );
}

#[test]
fn ambiguous_redundant_ring_and_unreachable_topology_emit_blocking_errors() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
    );
    write_file(
        root,
        "logical/ring.yaml",
        r#"
functions:
  - id: fn-ccu
    name: CCU Function
    domain: domain-arch
  - id: fn-rz
    name: Rear Zone Function
    domain: domain-arch
  - id: fn-island
    name: Island Function
    domain: domain-arch
interfaces:
  - id: if-ring
    name: Ring Traffic
    kind: service
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-rz
    avg_mbps: 10.0
    peak_mbps: 20.0
  - id: if-isolated
    name: Isolated Traffic
    kind: signal
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-island
    bandwidth_mbps: 1.0
"#,
    );
    write_file(
        root,
        "physical/nodes/ring.yaml",
        r#"
nodes:
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-arch
  - id: node-fz
    name: Front Zone
    kind: ecu
    domain: domain-arch
  - id: node-sz
    name: Side Zone
    kind: ecu
    domain: domain-arch
  - id: node-rz
    name: Rear Zone
    kind: ecu
    domain: domain-arch
  - id: node-island
    name: Disconnected ECU
    kind: ecu
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "physical/networks/ring.yaml",
        r#"
links:
  - id: link-ccu-fz
    name: CCU to FZ
    from_node: node-ccu
    to_node: node-fz
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-fz-rz
    name: FZ to RZ
    from_node: node-fz
    to_node: node-rz
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-ccu-sz
    name: CCU to SZ
    from_node: node-ccu
    to_node: node-sz
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-sz-rz
    name: SZ to RZ
    from_node: node-sz
    to_node: node-rz
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "allocations/ring.yaml",
        r#"
function_allocations:
  - id: alloc-ccu
    function: fn-ccu
    node: node-ccu
    domain: domain-arch
  - id: alloc-rz
    function: fn-rz
    node: node-rz
    domain: domain-arch
  - id: alloc-island
    function: fn-island
    node: node-island
    domain: domain-arch
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success(), "expected non-zero exit");

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();

    let amb = problems
        .iter()
        .find(|d| d["code"] == "ambiguous_network_path" && d["entity_id"] == "if-ring")
        .expect("expected ambiguous_network_path problem for if-ring");
    assert_eq!(amb["severity"], "error");
    assert!(
        amb["message"].as_str().unwrap().contains("explicit"),
        "expected message to mention requiring an explicit path, got: {}",
        amb["message"]
    );

    let unreach = problems
        .iter()
        .find(|d| d["code"] == "unreachable_network_path" && d["entity_id"] == "if-isolated")
        .expect("expected unreachable_network_path problem for if-isolated");
    assert_eq!(unreach["severity"], "error");
}

#[test]
fn explicit_multihop_path_disambiguates_ring_and_charges_every_hop() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
    );
    write_file(
        root,
        "logical/ring_override.yaml",
        r#"
functions:
  - id: fn-ccu
    name: CCU Controller
    domain: domain-arch
  - id: fn-act
    name: Rear Actuator
    domain: domain-arch
interfaces:
  - id: if-act-cmd
    name: Actuator Command
    kind: service
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-act
    avg_mbps: 1.5
    peak_mbps: 2.5
"#,
    );
    write_file(
        root,
        "physical/nodes/ring.yaml",
        r#"
nodes:
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-arch
  - id: node-fz
    name: Front Zone
    kind: ecu
    domain: domain-arch
  - id: node-sz
    name: Side Zone
    kind: ecu
    domain: domain-arch
  - id: node-rz
    name: Rear Zone
    kind: ecu
    domain: domain-arch
  - id: node-actuator
    name: Rear Actuator
    kind: actuator
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "physical/networks/ring.yaml",
        r#"
networks:
  - id: net-eth-ring
    name: Redundant Ethernet Ring
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: net-can-rear
    name: Rear CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-arch
links:
  - id: link-ccu-fz
    name: CCU to FZ
    from_node: node-ccu
    to_node: node-fz
    network: net-eth-ring
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-fz-rz
    name: FZ to RZ
    from_node: node-fz
    to_node: node-rz
    network: net-eth-ring
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-ccu-sz
    name: CCU to SZ
    from_node: node-ccu
    to_node: node-sz
    network: net-eth-ring
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-sz-rz
    name: SZ to RZ
    from_node: node-sz
    to_node: node-rz
    network: net-eth-ring
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-rz-can
    name: RZ to Rear CAN
    from_node: node-rz
    network: net-can-rear
    max_bandwidth_mbps: 5.0
    domain: domain-arch
  - id: link-act-can
    name: Actuator to Rear CAN
    from_node: node-actuator
    network: net-can-rear
    max_bandwidth_mbps: 5.0
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "allocations/routes.yaml",
        r#"
function_allocations:
  - id: alloc-ccu
    function: fn-ccu
    node: node-ccu
    domain: domain-arch
  - id: alloc-act
    function: fn-act
    node: node-actuator
    domain: domain-arch
interface_routes:
  - id: route-act-cmd
    interface: if-act-cmd
    path:
      - link-ccu-sz
      - link-sz-rz
      - link-rz-can
      - net-can-rear
      - link-act-can
    domain: domain-arch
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

    let route = &report["budgets"]["network"]["routes"]["if-act-cmd"];
    assert_eq!(route["kind"], "explicit");
    let nets: Vec<&str> = route["traversed_networks"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(nets, vec!["net-can-rear", "net-eth-ring"]);
    let links: Vec<&str> = route["traversed_links"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(
        links,
        vec!["link-act-can", "link-ccu-sz", "link-rz-can", "link-sz-rz"]
    );

    for (kind, id) in [
        ("networks", "net-eth-ring"),
        ("networks", "net-can-rear"),
        ("links", "link-ccu-sz"),
        ("links", "link-sz-rz"),
        ("links", "link-rz-can"),
        ("links", "link-act-can"),
    ] {
        let entry = &report["budgets"]["network"][kind][id];
        assert_approx(entry["avg_mbps"].as_f64().unwrap(), 1.5, id);
        assert_approx(entry["peak_mbps"].as_f64().unwrap(), 2.5, id);
    }

    // Unchosen branch must have zero load
    for id in ["link-ccu-fz", "link-fz-rz"] {
        let entry = &report["budgets"]["network"]["links"][id];
        assert_approx(entry["avg_mbps"].as_f64().unwrap(), 0.0, id);
        assert_approx(entry["peak_mbps"].as_f64().unwrap(), 0.0, id);
    }
}

#[test]
fn explicit_non_shortest_override_replaces_inferred_shortest_path() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
    );
    write_file(
        root,
        "logical/tri.yaml",
        r#"
functions:
  - id: fn-a
    name: Fn A
    domain: domain-arch
  - id: fn-c
    name: Fn C
    domain: domain-arch
interfaces:
  - id: if-detour
    name: Detour Service
    kind: service
    domain: domain-arch
    producer: fn-a
    consumers:
      - fn-c
    avg_mbps: 10.0
    peak_mbps: 15.0
"#,
    );
    write_file(
        root,
        "physical/nodes/tri.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-arch
  - id: node-b
    name: Node B
    kind: ecu
    domain: domain-arch
  - id: node-c
    name: Node C
    kind: ecu
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "physical/networks/tri.yaml",
        r#"
links:
  - id: link-ac
    name: Direct A-C
    from_node: node-a
    to_node: node-c
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-ab
    name: Hop A-B
    from_node: node-a
    to_node: node-b
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-bc
    name: Hop B-C
    from_node: node-b
    to_node: node-c
    max_bandwidth_mbps: 100.0
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "allocations/tri.yaml",
        r#"
function_allocations:
  - id: alloc-a
    function: fn-a
    node: node-a
    domain: domain-arch
  - id: alloc-c
    function: fn-c
    node: node-c
    domain: domain-arch
interface_routes:
  - id: route-detour
    interface: if-detour
    path:
      - link-ab
      - link-bc
    domain: domain-arch
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(out.status.success());
    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "ok");

    assert_approx(
        report["budgets"]["network"]["links"]["link-ac"]["avg_mbps"]
            .as_f64()
            .unwrap(),
        0.0,
        "link-ac unused",
    );
    for id in ["link-ab", "link-bc"] {
        assert_approx(
            report["budgets"]["network"]["links"][id]["avg_mbps"]
                .as_f64()
                .unwrap(),
            10.0,
            id,
        );
        assert_approx(
            report["budgets"]["network"]["links"][id]["peak_mbps"]
                .as_f64()
                .unwrap(),
            15.0,
            id,
        );
    }
}

#[test]
fn disconnected_incomplete_and_empty_explicit_paths_emit_errors() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
    );
    write_file(
        root,
        "logical/bad_routes.yaml",
        r#"
functions:
  - id: fn-ccu
    name: CCU
    domain: domain-arch
  - id: fn-act
    name: Actuator
    domain: domain-arch
interfaces:
  - id: if-empty
    name: Empty Path
    kind: signal
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-act
    bandwidth_mbps: 1.0
  - id: if-gap
    name: Gap Path
    kind: signal
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-act
    bandwidth_mbps: 1.0
  - id: if-short
    name: Short Path
    kind: signal
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-act
    bandwidth_mbps: 1.0
  - id: if-wrong-start
    name: Wrong Start Path
    kind: signal
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-act
    bandwidth_mbps: 1.0
"#,
    );
    write_file(
        root,
        "physical/nodes/topo.yaml",
        r#"
nodes:
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-arch
  - id: node-fz
    name: Front Zone
    kind: ecu
    domain: domain-arch
  - id: node-act
    name: Actuator
    kind: actuator
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "physical/networks/topo.yaml",
        r#"
networks:
  - id: net-eth
    name: Ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: net-can
    name: CAN-FD
    max_bandwidth_mbps: 5.0
    domain: domain-arch
links:
  - id: link-ccu-eth
    name: CCU Eth
    from_node: node-ccu
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-fz-eth
    name: FZ Eth
    from_node: node-fz
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-arch
  - id: link-fz-can
    name: FZ CAN
    from_node: node-fz
    network: net-can
    max_bandwidth_mbps: 5.0
    domain: domain-arch
  - id: link-act-can
    name: Act CAN
    from_node: node-act
    network: net-can
    max_bandwidth_mbps: 5.0
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "allocations/bad_routes.yaml",
        r#"
function_allocations:
  - id: alloc-ccu
    function: fn-ccu
    node: node-ccu
    domain: domain-arch
  - id: alloc-act
    function: fn-act
    node: node-act
    domain: domain-arch
interface_routes:
  - id: route-empty
    interface: if-empty
    path: []
    domain: domain-arch
  - id: route-gap
    interface: if-gap
    path:
      - link-ccu-eth
      - net-eth
      - link-fz-can
      - net-can
      - link-act-can
    domain: domain-arch
  - id: route-short
    interface: if-short
    path:
      - link-ccu-eth
      - net-eth
    domain: domain-arch
  - id: route-wrong-start
    interface: if-wrong-start
    path:
      - link-fz-can
      - net-can
      - link-act-can
    domain: domain-arch
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success(), "expected non-zero exit");

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();

    for route_id in [
        "route-empty",
        "route-gap",
        "route-short",
        "route-wrong-start",
    ] {
        assert!(
            problems.iter().any(|d| {
                d["code"] == "invalid_interface_route"
                    && d["entity_id"] == route_id
                    && d["severity"] == "error"
                    && d["file"] == "allocations/bad_routes.yaml"
            }),
            "expected invalid_interface_route for {route_id}, got: {problems:#?}"
        );
    }
}

#[test]
fn threshold_boundaries_emit_warning_and_error_problems_and_human_output() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    let setup_with_peak = |root: &Path, peak_mbps: f64, link_b_cap: f64, rules_yaml: &str| {
        write_file(
            root,
            "arction.yaml",
            &format!(
                r#"
schema_version: 1
budgets:
  network:
    warning_pct: 60.0
    error_pct: 80.0
{rules_yaml}
"#
            ),
        );
        write_file(
            root,
            "teams.yaml",
            r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
        );
        write_file(
            root,
            "logical/load.yaml",
            &format!(
                r#"
functions:
  - id: fn-a
    name: Producer
    domain: domain-arch
  - id: fn-b
    name: Consumer
    domain: domain-arch
interfaces:
  - id: if-stream
    name: Video Stream
    kind: service
    domain: domain-arch
    producer: fn-a
    consumers:
      - fn-b
    avg_mbps: 40.0
    peak_mbps: {peak_mbps}
"#
            ),
        );
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-arch
  - id: node-b
    name: Node B
    kind: ecu
    domain: domain-arch
"#,
        );
        write_file(
            root,
            "physical/networks/net.yaml",
            &format!(
                r#"
networks:
  - id: net-backbone
    name: Backbone
    max_bandwidth_mbps: 100.0
    domain: domain-arch
links:
  - id: link-a
    name: Link A
    from_node: node-a
    network: net-backbone
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-b
    name: Link B
    from_node: node-b
    network: net-backbone
    max_bandwidth_mbps: {link_b_cap}
    domain: domain-arch
"#
            ),
        );
        write_file(
            root,
            "allocations/alloc.yaml",
            r#"
function_allocations:
  - id: alloc-a
    function: fn-a
    node: node-a
    domain: domain-arch
  - id: alloc-b
    function: fn-b
    node: node-b
    domain: domain-arch
"#,
        );
    };

    // 1. Exact warning boundary (60.0% <= 60.0%): OK
    setup_with_peak(root, 60.0, 100.0, "");
    let out_ok = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(out_ok.status.success());
    let rep_ok: Value = serde_json::from_slice(&out_ok.stdout).expect("valid JSON");
    assert_eq!(rep_ok["status"], "ok");
    assert_eq!(rep_ok["summary"]["warnings"], 0);
    assert_eq!(rep_ok["summary"]["errors"], 0);
    assert_eq!(
        rep_ok["budgets"]["network"]["networks"]["net-backbone"]["status"],
        "ok"
    );

    // 2. Above warning, at exact error boundary (80.0% > 60.0% and <= 80.0%): Warning, exit 0
    setup_with_peak(root, 80.0, 200.0, "");
    let out_warn = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out_warn.status.success(),
        "warning must exit 0, stdout: {}",
        String::from_utf8_lossy(&out_warn.stdout)
    );
    let rep_warn: Value = serde_json::from_slice(&out_warn.stdout).expect("valid JSON");
    assert_eq!(rep_warn["status"], "warning");
    assert_eq!(rep_warn["summary"]["errors"], 0);
    assert_eq!(rep_warn["summary"]["warnings"], 2); // net-backbone + link-a (link-b is 40% OK)
    assert_eq!(
        rep_warn["budgets"]["network"]["networks"]["net-backbone"]["status"],
        "warning"
    );
    assert_eq!(
        rep_warn["budgets"]["network"]["links"]["link-a"]["status"],
        "warning"
    );
    assert_eq!(
        rep_warn["budgets"]["network"]["links"]["link-b"]["status"],
        "ok"
    );
    let warn_problems = rep_warn["problems"].as_array().unwrap();
    assert!(warn_problems.iter().any(|d| {
        d["code"] == "network_budget_warning"
            && d["severity"] == "warning"
            && d["entity_id"] == "net-backbone"
    }));
    assert!(warn_problems.iter().any(|d| {
        d["code"] == "link_budget_warning"
            && d["severity"] == "warning"
            && d["entity_id"] == "link-a"
    }));

    // Verify human-readable output displays per-Network and per-Link avg & peak utilization
    let out_human = run_arction_cli(&["check", root.to_str().unwrap()]);
    assert!(out_human.status.success());
    let human_stdout = String::from_utf8_lossy(&out_human.stdout);
    assert!(
        human_stdout.contains("net-backbone")
            && human_stdout.contains("link-a")
            && human_stdout.contains("link-b")
            && human_stdout.contains("40.0%")
            && human_stdout.contains("80.0%"),
        "expected human output to include network/link avg & peak utilization, got:\n{human_stdout}"
    );

    // 3. Above error boundary (80.1% > 80.0%): Error, non-zero exit
    setup_with_peak(root, 80.1, 200.0, "");
    let out_err = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out_err.status.success(), "error must exit non-zero");
    let rep_err: Value = serde_json::from_slice(&out_err.stdout).expect("valid JSON");
    assert_eq!(rep_err["status"], "error");
    assert_eq!(rep_err["summary"]["errors"], 2);
    assert_eq!(rep_err["summary"]["warnings"], 0);
    assert_eq!(
        rep_err["budgets"]["network"]["networks"]["net-backbone"]["status"],
        "error"
    );
    assert_eq!(
        rep_err["budgets"]["network"]["links"]["link-a"]["status"],
        "error"
    );
    assert_eq!(
        rep_err["budgets"]["network"]["links"]["link-b"]["status"],
        "ok"
    );
    let err_problems = rep_err["problems"].as_array().unwrap();
    assert!(err_problems.iter().any(|d| {
        d["code"] == "network_budget_exceeded"
            && d["severity"] == "error"
            && d["entity_id"] == "net-backbone"
    }));
    assert!(err_problems.iter().any(|d| {
        d["code"] == "link_budget_exceeded"
            && d["severity"] == "error"
            && d["entity_id"] == "link-a"
    }));

    // 4. Rule severity override on network/link warnings
    setup_with_peak(
        root,
        75.0,
        200.0,
        "rules:\n  network_budget_warning: error\n  link_budget_warning: off\n",
    );
    let out_rule = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out_rule.status.success());
    let rep_rule: Value = serde_json::from_slice(&out_rule.stdout).expect("valid JSON");
    assert_eq!(rep_rule["status"], "error");
    assert_eq!(rep_rule["summary"]["errors"], 1);
    assert_eq!(rep_rule["summary"]["warnings"], 0);

    // 5. Disabling network_budget_exceeded via rules: off must still emit network_budget_warning
    setup_with_peak(
        root,
        90.0,
        200.0,
        "rules:\n  network_budget_exceeded: off\n  link_budget_exceeded: off\n",
    );
    let out_fallthrough = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(out_fallthrough.status.success());
    let rep_fallthrough: Value =
        serde_json::from_slice(&out_fallthrough.stdout).expect("valid JSON");
    assert_eq!(rep_fallthrough["status"], "warning");
    assert_eq!(rep_fallthrough["summary"]["errors"], 0);
    assert_eq!(rep_fallthrough["summary"]["warnings"], 2);
    assert_eq!(
        rep_fallthrough["budgets"]["network"]["networks"]["net-backbone"]["status"],
        "warning"
    );
}

#[test]
fn weighted_hop_inference_compares_shared_networks_and_p2p_links_fairly() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
    );
    write_file(
        root,
        "logical/mixed.yaml",
        r#"
functions:
  - id: fn-a
    name: Fn A
    domain: domain-arch
  - id: fn-b
    name: Fn B
    domain: domain-arch
  - id: fn-c
    name: Fn C
    domain: domain-arch
  - id: fn-d
    name: Fn D
    domain: domain-arch
interfaces:
  - id: if-bus-vs-detour
    name: Bus Beats Two-Hop Detour
    kind: signal
    domain: domain-arch
    producer: fn-a
    consumers:
      - fn-b
    bandwidth_mbps: 2.0
  - id: if-bus-vs-direct-p2p
    name: Parallel Bus And Direct P2P
    kind: signal
    domain: domain-arch
    producer: fn-c
    consumers:
      - fn-d
    bandwidth_mbps: 2.0
"#,
    );
    write_file(
        root,
        "physical/nodes/mixed.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-arch
  - id: node-g
    name: Gateway G
    kind: ecu
    domain: domain-arch
  - id: node-b
    name: Node B
    kind: ecu
    domain: domain-arch
  - id: node-c
    name: Node C
    kind: ecu
    domain: domain-arch
  - id: node-d
    name: Node D
    kind: ecu
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "physical/networks/mixed.yaml",
        r#"
networks:
  - id: net-ab
    name: Direct Bus AB
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: net-cd
    name: Direct Bus CD
    max_bandwidth_mbps: 100.0
    domain: domain-arch
links:
  - id: link-a-bus
    name: A to Bus
    from_node: node-a
    network: net-ab
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-b-bus
    name: B to Bus
    from_node: node-b
    network: net-ab
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-ag
    name: A to G
    from_node: node-a
    to_node: node-g
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-gb
    name: G to B
    from_node: node-g
    to_node: node-b
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-c-bus
    name: C to Bus
    from_node: node-c
    network: net-cd
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-d-bus
    name: D to Bus
    from_node: node-d
    network: net-cd
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-cd-direct
    name: Direct C-D P2P
    from_node: node-c
    to_node: node-d
    max_bandwidth_mbps: 100.0
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "allocations/mixed.yaml",
        r#"
function_allocations:
  - id: alloc-a
    function: fn-a
    node: node-a
    domain: domain-arch
  - id: alloc-b
    function: fn-b
    node: node-b
    domain: domain-arch
  - id: alloc-c
    function: fn-c
    node: node-c
    domain: domain-arch
  - id: alloc-d
    function: fn-d
    node: node-d
    domain: domain-arch
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success());
    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");

    // 1-hop shared bus uniquely beats 2-hop p2p detour
    let ab_route = &report["budgets"]["network"]["routes"]["if-bus-vs-detour"];
    assert_eq!(ab_route["kind"], "inferred");
    assert_eq!(ab_route["traversed_networks"], serde_json::json!(["net-ab"]));
    assert_approx(
        report["budgets"]["network"]["networks"]["net-ab"]["avg_mbps"]
            .as_f64()
            .unwrap(),
        2.0,
        "net-ab load",
    );
    assert_approx(
        report["budgets"]["network"]["links"]["link-ag"]["avg_mbps"]
            .as_f64()
            .unwrap(),
        0.0,
        "link-ag unused",
    );

    // Parallel 1-hop shared bus vs 1-hop direct p2p link is ambiguous
    let problems = report["problems"].as_array().unwrap();
    assert!(problems.iter().any(|d| {
        d["code"] == "ambiguous_network_path" && d["entity_id"] == "if-bus-vs-direct-p2p"
    }));
}

#[test]
fn explicit_p2p_network_hop_multiconsumer_shorthand_unallocated_producer_and_self_loop() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-arch
    name: Architecture Team
domains:
  - id: domain-arch
    name: Architecture
    default_owner: team-arch
"#,
    );
    write_file(
        root,
        "logical/edge.yaml",
        r#"
functions:
  - id: fn-ccu
    name: CCU
    domain: domain-arch
  - id: fn-fz
    name: FZ
    domain: domain-arch
  - id: fn-rz
    name: RZ
    domain: domain-arch
  - id: fn-unalloc
    name: Unallocated Producer
    domain: domain-arch
interfaces:
  - id: if-p2p-named-net
    name: P2P With Named Net
    kind: signal
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-rz
    bandwidth_mbps: 4.0
  - id: if-multicast-shorthand
    name: Multicast Shorthand
    kind: signal
    domain: domain-arch
    producer: fn-ccu
    consumers:
      - fn-fz
      - fn-rz
    bandwidth_mbps: 3.0
  - id: if-unalloc
    name: Unallocated Producer Interface
    kind: signal
    domain: domain-arch
    producer: fn-unalloc
    consumers:
      - fn-rz
    bandwidth_mbps: 1.0
"#,
    );
    write_file(
        root,
        "physical/nodes/edge.yaml",
        r#"
nodes:
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-arch
  - id: node-fz
    name: FZ
    kind: ecu
    domain: domain-arch
  - id: node-rz
    name: RZ
    kind: ecu
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "physical/networks/edge.yaml",
        r#"
networks:
  - id: net-ring
    name: Ring Net
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: net-primary
    name: Primary Bus
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: net-backup
    name: Backup Bus
    max_bandwidth_mbps: 100.0
    domain: domain-arch
links:
  - id: link-ccu-fz
    name: CCU-FZ P2P
    from_node: node-ccu
    to_node: node-fz
    network: net-ring
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-fz-rz
    name: FZ-RZ P2P
    from_node: node-fz
    to_node: node-rz
    network: net-ring
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-ccu-p
    name: CCU Primary
    from_node: node-ccu
    network: net-primary
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-fz-p
    name: FZ Primary
    from_node: node-fz
    network: net-primary
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-rz-p
    name: RZ Primary
    from_node: node-rz
    network: net-primary
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-ccu-b
    name: CCU Backup
    from_node: node-ccu
    network: net-backup
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-fz-b
    name: FZ Backup
    from_node: node-fz
    network: net-backup
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-rz-b
    name: RZ Backup
    from_node: node-rz
    network: net-backup
    max_bandwidth_mbps: 100.0
    domain: domain-arch
  - id: link-self
    name: Invalid Self Loop
    from_node: node-ccu
    to_node: node-ccu
    max_bandwidth_mbps: 100.0
    domain: domain-arch
"#,
    );
    write_file(
        root,
        "allocations/edge.yaml",
        r#"
function_allocations:
  - id: alloc-ccu
    function: fn-ccu
    node: node-ccu
    domain: domain-arch
  - id: alloc-fz
    function: fn-fz
    node: node-fz
    domain: domain-arch
  - id: alloc-rz
    function: fn-rz
    node: node-rz
    domain: domain-arch
interface_routes:
  - id: route-p2p-named-net
    interface: if-p2p-named-net
    path:
      - link-ccu-fz
      - net-ring
      - link-fz-rz
    domain: domain-arch
  - id: route-multicast-shorthand
    interface: if-multicast-shorthand
    path:
      - net-primary
    domain: domain-arch
  - id: route-unalloc
    interface: if-unalloc
    path:
      - net-primary
    domain: domain-arch
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success());
    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    let problems = report["problems"].as_array().unwrap();

    // Valid routes succeeded and charged properly
    assert_eq!(
        report["budgets"]["network"]["routes"]["if-p2p-named-net"]["kind"],
        "explicit"
    );
    assert_approx(
        report["budgets"]["network"]["networks"]["net-ring"]["avg_mbps"]
            .as_f64()
            .unwrap(),
        4.0,
        "net-ring",
    );
    assert_eq!(
        report["budgets"]["network"]["routes"]["if-multicast-shorthand"]["kind"],
        "explicit"
    );
    for id in ["link-ccu-p", "link-fz-p", "link-rz-p"] {
        assert_approx(
            report["budgets"]["network"]["links"][id]["avg_mbps"]
                .as_f64()
                .unwrap(),
            3.0,
            id,
        );
    }
    assert_approx(
        report["budgets"]["network"]["networks"]["net-backup"]["avg_mbps"]
            .as_f64()
            .unwrap(),
        0.0,
        "net-backup unused",
    );

    // Self-loop and unallocated-producer route emitted errors; fn-unalloc also emits unallocated_function warning
    let error_problems: Vec<&Value> = problems
        .iter()
        .filter(|d| d["severity"] == "error")
        .collect();
    assert!(error_problems
        .iter()
        .any(|d| d["code"] == "invalid_link_endpoints" && d["entity_id"] == "link-self"));
    assert!(error_problems
        .iter()
        .any(|d| d["code"] == "invalid_interface_route" && d["entity_id"] == "route-unalloc"));
    assert_eq!(
        error_problems.len(),
        2,
        "expected only the 2 intentional errors: {problems:#?}"
    );
    assert!(problems.iter().any(|d| {
        d["code"] == "unallocated_function"
            && d["severity"] == "warning"
            && d["entity_id"] == "fn-unalloc"
    }));
}

#[test]
fn mixed_or_conflicting_signal_and_service_bandwidth_fields_emit_errors() {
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
        "logical/mixed_bw.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-adas
  - id: fn-b
    name: Function B
    domain: domain-adas
interfaces:
  - id: if-sig-bw-and-payload
    name: Signal BW + Payload
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    bandwidth_mbps: 5.0
    payload_bytes: 64
    rate_hz: 100.0
  - id: if-sig-bw-and-avg
    name: Signal BW + Avg
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    bandwidth_mbps: 5.0
    avg_mbps: 2.0
  - id: if-sig-avg-only
    name: Signal Avg Only
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    avg_mbps: 2.0
    peak_mbps: 4.0
  - id: if-sig-overhead-without-payload
    name: Signal Overhead Alone
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    overhead_factor: 1.2
  - id: if-svc-avg-and-payload
    name: Service Avg + Payload
    kind: service
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    avg_mbps: 10.0
    peak_mbps: 20.0
    payload_bytes: 64
    rate_hz: 100.0
  - id: if-svc-avg-and-bw
    name: Service Avg + BW
    kind: service
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    avg_mbps: 10.0
    bandwidth_mbps: 12.0
  - id: if-svc-overhead
    name: Service Overhead
    kind: service
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    avg_mbps: 10.0
    overhead_factor: 1.2
  - id: if-sig-valid-explicit
    name: Valid Explicit Signal
    kind: signal
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    bandwidth_mbps: 1.5
  - id: if-svc-valid-explicit
    name: Valid Explicit Service
    kind: service
    domain: domain-adas
    producer: fn-a
    consumers: [fn-b]
    bandwidth_mbps: 3.0
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(!out.status.success(), "expected non-zero exit");

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();

    for invalid_id in [
        "if-sig-bw-and-payload",
        "if-sig-bw-and-avg",
        "if-sig-avg-only",
        "if-sig-overhead-without-payload",
        "if-svc-avg-and-payload",
        "if-svc-avg-and-bw",
        "if-svc-overhead",
    ] {
        assert!(
            problems.iter().any(|d| {
                d["code"] == "invalid_interface_bandwidth"
                    && d["entity_id"] == invalid_id
                    && d["severity"] == "error"
            }),
            "expected invalid_interface_bandwidth error on '{invalid_id}', got: {problems:#?}"
        );
    }

    for valid_id in ["if-sig-valid-explicit", "if-svc-valid-explicit"] {
        assert!(
            !problems.iter().any(|d| d["entity_id"] == valid_id),
            "did not expect error on valid interface '{valid_id}', got: {problems:#?}"
        );
    }
}

#[test]
fn human_check_scales_load_and_capacity_together_for_lin_and_gigabit() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "physical/nodes/a.yaml",
        "nodes: [{id: a, kind: ecu, name: A}, {id: b, kind: ecu, name: B}]",
    );
    write_file(
        root,
        "logical/a.yaml",
        r#"
functions: [{id: f, name: F}, {id: g, name: G}]
interfaces: [{id: sig, name: Sig, kind: signal, producer: f, consumers: [g], bandwidth_mbps: 0.00192}]
"#,
    );
    write_file(
        root,
        "allocations/a.yaml",
        "function_allocations: [{id: x, function: f, node: a}, {id: y, function: g, node: b}]",
    );
    for (cap, expected) in [
        (0.0192, "1.92 / 19.2 kbps (10.0%)"),
        (1000.0, "1.92 kbps / 1 Gbps"),
    ] {
        write_file(root, "physical/networks/a.yaml", &format!("links: [{{id: cable, name: Cable, from_node: a, to_node: b, max_bandwidth_mbps: {cap}}}]"));
        let out = run_arction_cli(&["check", root.to_str().unwrap()]);
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(
            text.contains(expected) && (cap < 1.0 || text.contains("Gbps")),
            "{text}"
        );
    }
}
