use arction_core::model::ReprogrammingBudgetConfig;
use arction_core::{
    build_pages_bundle, check_project, diff_directories, generate_schemas, patch_entity,
    patch_manifest_reprogramming_budget, render_diff_markdown, BudgetStateChange, CheckStatus,
    FieldPatch, ReprogrammingBottleneckKind, Severity,
};
use std::fs;
use tempfile::tempdir;

fn write_project(
    root: &std::path::Path,
    manifest_yaml: &str,
    nodes_yaml: &str,
    networks_yaml: &str,
    alloc_yaml: &str,
) {
    fs::write(root.join("arction.yaml"), manifest_yaml).unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"teams:
  - {id: team-platform, name: Platform}
  - {id: team-diag, name: Diagnostics}
  - {id: team-powertrain, name: Powertrain}
domains:
  - {id: domain-platform, name: Platform, default_owner: team-platform}
  - {id: domain-diag, name: Diagnostics, default_owner: team-diag}
  - {id: domain-powertrain, name: Powertrain, default_owner: team-powertrain}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/empty.yaml"),
        "functions: []\ninterfaces: []\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(root.join("physical/nodes/nodes.yaml"), nodes_yaml).unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(root.join("physical/networks/networks.yaml"), networks_yaml).unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::write(root.join("communication/comm.yaml"), "pdus: []\n").unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(root.join("allocations/alloc.yaml"), alloc_yaml).unwrap();
}

const BASE_NETWORKS: &str = r#"networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 10000
    domain: domain-platform
  - id: net-canfd
    name: Front CAN-FD Bus
    technology: can_fd
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}
    topology: bus
    max_bandwidth_mbps: 5
    domain: domain-platform
links:
  - {id: link-tester-sw, name: Tester Link, from_node: node-tester, from_port: eth0, to_node: node-sw, to_port: p0, network: net-eth, max_bandwidth_mbps: 100, domain: domain-diag}
  - {id: link-ccu-sw, name: CCU Link, from_node: node-ccu, from_port: eth0, to_node: node-sw, to_port: p1, network: net-eth, max_bandwidth_mbps: 10000, domain: domain-platform}
  - {id: link-zcu-sw, name: ZCU Link, from_node: node-zcu, from_port: eth0, to_node: node-sw, to_port: p2, network: net-eth, max_bandwidth_mbps: 2500, domain: domain-platform}
  - {id: link-zcu-can, name: ZCU CAN Tap, from_node: node-zcu, from_port: can0, network: net-canfd, domain: domain-platform}
  - {id: link-inv-can, name: Inverter CAN Tap, from_node: node-inverter, from_port: can0, network: net-canfd, domain: domain-powertrain}
"#;

const BASE_NODES: &str = r#"nodes:
  - id: node-tester
    name: OBD-II Tester
    kind: ecu
    domain: domain-diag
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 100}
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-sw
    name: Central Switch
    kind: switch
    domain: domain-platform
    ports:
      - {id: p0, technology: ethernet, max_bandwidth_mbps: 100}
      - {id: p1, technology: ethernet, max_bandwidth_mbps: 10000}
      - {id: p2, technology: ethernet, max_bandwidth_mbps: 2500}
  - id: node-ccu
    name: Central Compute Unit
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 10000}
    diagnostics:
      role: gateway
      doip: {logical_address: 0x0100}
      reprogramming:
        image_mb: 1500.0
        max_time_min: 10.0
  - id: node-zcu
    name: Front ZCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 2500}
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: edge
      doip: {logical_address: 0x0200}
  - id: node-inverter
    name: Traction Inverter
    kind: ecu
    domain: domain-powertrain
    ports:
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: node
      cantp:
        physical_request_id: 0x720
        functional_request_id: 0x7DF
        response_id: 0x728
      reprogramming:
        image_mb: 15.0
        max_time_min: 2.0
"#;

#[test]
fn v2_accepts_reprogramming_config_and_exports_strict_schemas() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        r#"schema_version: 2
budgets:
  reprogramming:
    efficiency: 0.6
    warning_pct: 75.0
    error_pct: 95.0
"#,
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Ok, "problems: {:?}", report.problems);
    assert_eq!(report.budgets.reprogramming.efficiency, 0.6);
    assert_eq!(report.budgets.reprogramming.warning_pct, 75.0);
    assert_eq!(report.budgets.reprogramming.error_pct, 95.0);

    let schemas = generate_schemas();
    let manifest_schema = &schemas
        .iter()
        .find(|s| s.filename == "arction.schema.json")
        .unwrap()
        .schema;
    assert!(
        manifest_schema["properties"]["budgets"]["properties"]["reprogramming"].is_object(),
        "arction.schema.json must define budgets.reprogramming"
    );
    assert!(
        manifest_schema["properties"]["rules"]["properties"]["reprogramming_budget_warning"]
            .is_object(),
        "arction.schema.json must define reprogramming_budget_warning rule"
    );
    assert!(
        manifest_schema["properties"]["rules"]["properties"]["reprogramming_budget_exceeded"]
            .is_object(),
        "arction.schema.json must define reprogramming_budget_exceeded rule"
    );

    let nodes_schema = &schemas
        .iter()
        .find(|s| s.filename == "nodes.schema.json")
        .unwrap()
        .schema;
    assert!(
        nodes_schema["definitions"]["NodeDiagnostics"]["properties"]["reprogramming"].is_object(),
        "nodes.schema.json must define NodeDiagnostics.reprogramming"
    );
}

#[test]
fn v1_rejects_manifest_reprogramming_budget_config() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        r#"schema_version: 1
budgets:
  reprogramming:
    efficiency: 0.5
"#,
        "nodes: []\n",
        "networks: []\nlinks: []\n",
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    assert!(
        report
            .problems
            .iter()
            .any(|p| p.severity == Severity::Error && p.code == "requires_schema_v2"),
        "expected requires_schema_v2 error, got: {:?}",
        report.problems
    );
}

#[test]
fn invalid_reprogramming_fields_and_tester_reprogramming_are_rejected() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        r#"schema_version: 2
budgets:
  reprogramming:
    efficiency: 1.5
    warning_pct: 90.0
    error_pct: 80.0
"#,
        r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    diagnostics:
      role: tester
      reprogramming:
        image_mb: 10.0
        max_time_min: 2.0
  - id: node-bad
    name: Bad Target
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      reprogramming:
        image_mb: 0.0
        max_time_min: -1.0
"#,
        "networks: []\nlinks: []\n",
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    let codes: Vec<&str> = report.problems.iter().map(|p| p.code.as_str()).collect();
    assert!(
        codes.contains(&"invalid_numeric_value"),
        "expected invalid_numeric_value for efficiency/image_mb/max_time_min, got: {:?}",
        report.problems
    );
    assert!(
        codes.contains(&"invalid_budget_threshold"),
        "expected invalid_budget_threshold for warning_pct > error_pct, got: {:?}",
        report.problems
    );
    assert!(
        codes.contains(&"invalid_diagnostics_config"),
        "expected invalid_diagnostics_config for tester declaring reprogramming, got: {:?}",
        report.problems
    );
}

#[test]
fn computes_exact_reprogramming_budget_with_default_efficiency_and_bottleneck() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        "schema_version: 2\n",
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Ok, "problems: {:?}", report.problems);
    let reprog = &report.budgets.reprogramming;
    assert_eq!(reprog.efficiency, 0.5);
    assert_eq!(reprog.warning_pct, 80.0);
    assert_eq!(reprog.error_pct, 100.0);
    assert_eq!(reprog.nodes.len(), 2);

    // node-ccu: 1500 MB * 8 / (100 Mbps * 0.5) = 240 s = 4.0 min; max 10.0 min -> 40%
    let ccu = &reprog.nodes["node-ccu"];
    assert_eq!(ccu.tester_id.as_deref(), Some("node-tester"));
    assert_eq!(ccu.bottleneck_kind, Some(ReprogrammingBottleneckKind::Link));
    assert_eq!(ccu.bottleneck_id.as_deref(), Some("link-tester-sw"));
    assert_eq!(ccu.bottleneck_mbps, Some(100.0));
    assert!((ccu.estimated_time_min.unwrap() - 4.0).abs() < 1e-6);
    assert!((ccu.margin_min.unwrap() - 6.0).abs() < 1e-6);
    assert!((ccu.utilization_pct.unwrap() - 40.0).abs() < 1e-6);
    assert_eq!(ccu.status, CheckStatus::Ok);

    // node-inverter: 15 MB * 8 / (5 Mbps * 0.5) = 48 s = 0.8 min; max 2.0 min -> 40%
    let inv = &reprog.nodes["node-inverter"];
    assert_eq!(inv.tester_id.as_deref(), Some("node-tester"));
    assert_eq!(inv.bottleneck_kind, Some(ReprogrammingBottleneckKind::Network));
    assert_eq!(inv.bottleneck_id.as_deref(), Some("net-canfd"));
    assert_eq!(inv.bottleneck_mbps, Some(5.0));
    assert!((inv.estimated_time_min.unwrap() - 0.8).abs() < 1e-6);
    assert!((inv.margin_min.unwrap() - 1.2).abs() < 1e-6);
    assert!((inv.utilization_pct.unwrap() - 40.0).abs() < 1e-6);
    assert_eq!(inv.status, CheckStatus::Ok);
}

#[test]
fn custom_efficiency_emits_warning_and_error_problems_against_thresholds() {
    let dir = tempdir().unwrap();
    let nodes = BASE_NODES
        .replace(
            "image_mb: 1500.0\n        max_time_min: 10.0",
            "image_mb: 3000.0\n        max_time_min: 5.0",
        )
        .replace(
            "image_mb: 15.0\n        max_time_min: 2.0",
            "image_mb: 36.0\n        max_time_min: 1.5",
        );
    write_project(
        dir.path(),
        r#"schema_version: 2
budgets:
  reprogramming:
    efficiency: 0.8
    warning_pct: 75.0
    error_pct: 95.0
"#,
        &nodes,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);

    // node-inverter: 36 * 8 / (5 * 0.8) = 72 s = 1.2 min / 1.5 min = 80.0% (> 75% warn, <= 95% err)
    let inv = &report.budgets.reprogramming.nodes["node-inverter"];
    assert!((inv.estimated_time_min.unwrap() - 1.2).abs() < 1e-6);
    assert!((inv.utilization_pct.unwrap() - 80.0).abs() < 1e-6);
    assert_eq!(inv.status, CheckStatus::Warning);

    // node-ccu: 3000 * 8 / (100 * 0.8) = 300 s = 5.0 min / 5.0 min = 100.0% (> 95% err)
    let ccu = &report.budgets.reprogramming.nodes["node-ccu"];
    assert!((ccu.estimated_time_min.unwrap() - 5.0).abs() < 1e-6);
    assert!((ccu.utilization_pct.unwrap() - 100.0).abs() < 1e-6);
    assert_eq!(ccu.status, CheckStatus::Error);

    assert!(
        report.problems.iter().any(|p| {
            p.code == "reprogramming_budget_warning"
                && p.severity == Severity::Warning
                && p.entity_id.as_deref() == Some("node-inverter")
        }),
        "expected reprogramming_budget_warning for node-inverter, got: {:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| {
            p.code == "reprogramming_budget_exceeded"
                && p.severity == Severity::Error
                && p.entity_id.as_deref() == Some("node-ccu")
        }),
        "expected reprogramming_budget_exceeded for node-ccu, got: {:?}",
        report.problems
    );
}

#[test]
fn uses_nominal_capacity_without_subtracting_driving_load_and_zero_network_budget_leakage() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        r#"schema_version: 2
rules:
  unpacked_interface: off
"#,
        BASE_NODES,
        BASE_NETWORKS,
        r#"function_allocations:
  - {id: alloc-f1, function: fn-zcu, node: node-zcu}
  - {id: alloc-f2, function: fn-inv, node: node-inverter}
diagnostic_routes: []
"#,
    );
    fs::write(
        dir.path().join("logical/driving.yaml"),
        r#"functions:
  - {id: fn-zcu, name: ZCU Controller, domain: domain-platform}
  - {id: fn-inv, name: Inverter App, domain: domain-powertrain}
interfaces:
  - id: if-heavy-drive
    name: Heavy Driving Stream
    kind: signal
    producer: fn-zcu
    consumers: [fn-inv]
    bandwidth_mbps: 4.5
    domain: domain-powertrain
"#,
    )
    .unwrap();

    let report = check_project(dir.path());
    // Driving-state load on net-canfd is 4.5 Mbps (90% of 5 Mbps), leaving only 0.5 Mbps residual.
    let can_util = &report.budgets.network.networks["net-canfd"];
    assert!((can_util.peak_mbps - 4.5).abs() < 1e-6);
    // Tester link carries ZERO driving-state bandwidth despite reprogramming targets routed through it.
    let tester_link_util = &report.budgets.network.links["link-tester-sw"];
    assert_eq!(tester_link_util.peak_mbps, 0.0);
    assert_eq!(tester_link_util.avg_mbps, 0.0);

    // Reprogramming Budget MUST still use nominal 5.0 Mbps (0.8 min), never residual 0.5 Mbps (8.0 min)!
    let inv = &report.budgets.reprogramming.nodes["node-inverter"];
    assert_eq!(inv.bottleneck_mbps, Some(5.0));
    assert!((inv.estimated_time_min.unwrap() - 0.8).abs() < 1e-6);
    assert_eq!(inv.status, CheckStatus::Ok);
}

#[test]
fn handles_unreachable_missing_capacity_and_zero_capacity_edge_cases() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        "schema_version: 2\n",
        r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    diagnostics: {role: tester}
  - id: node-isolated
    name: Isolated ECU
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      reprogramming: {image_mb: 10.0, max_time_min: 2.0}
  - id: node-nocap
    name: NoCap ECU
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      reprogramming: {image_mb: 10.0, max_time_min: 2.0}
  - id: node-zerocap
    name: ZeroCap ECU
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      reprogramming: {image_mb: 10.0, max_time_min: 2.0}
"#,
        r#"networks: []
links:
  - {id: link-nocap, name: Unbounded Link, from_node: node-tester, to_node: node-nocap, domain: domain-platform}
  - {id: link-zerocap, name: Zero Link, from_node: node-tester, to_node: node-zerocap, max_bandwidth_mbps: 0.0, domain: domain-platform}
"#,
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    let nodes = &report.budgets.reprogramming.nodes;

    assert_eq!(nodes["node-isolated"].estimated_time_min, None);
    assert_eq!(nodes["node-isolated"].status, CheckStatus::Error);

    assert_eq!(nodes["node-nocap"].estimated_time_min, None);
    assert_eq!(nodes["node-nocap"].status, CheckStatus::Warning);
    assert!(
        report.problems.iter().any(|p| {
            p.code == "reprogramming_capacity_unknown"
                && p.severity == Severity::Warning
                && p.entity_id.as_deref() == Some("node-nocap")
        }),
        "expected reprogramming_capacity_unknown warning, got: {:?}",
        report.problems
    );

    assert_eq!(nodes["node-zerocap"].estimated_time_min, None);
    assert_eq!(nodes["node-zerocap"].bottleneck_mbps, Some(0.0));
    assert_eq!(nodes["node-zerocap"].status, CheckStatus::Error);
    assert!(
        report.problems.iter().any(|p| {
            p.code == "reprogramming_budget_exceeded"
                && p.severity == Severity::Error
                && p.entity_id.as_deref() == Some("node-zerocap")
        }),
        "expected reprogramming_budget_exceeded for zero capacity, got: {:?}",
        report.problems
    );
}

#[test]
fn semantic_diff_computes_reprogramming_budget_deltas_markdown_and_impact() {
    let base_dir = tempdir().unwrap();
    let head_dir = tempdir().unwrap();

    write_project(
        base_dir.path(),
        "schema_version: 2\n",
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    // Increase node-inverter image from 15 MB (0.8 min, 40% Ok) to 33.75 MB (1.8 min, 90% Warning),
    // and drop link-tester-sw from 100 Mbps to 30 Mbps so node-ccu rises from 4.0 min (40% Ok) to 13.33 min (133.3% Error).
    let head_nodes = BASE_NODES.replace(
        "image_mb: 15.0\n        max_time_min: 2.0",
        "image_mb: 33.75\n        max_time_min: 2.0",
    );
    let head_networks = BASE_NETWORKS.replace(
        "id: link-tester-sw, name: Tester Link, from_node: node-tester, from_port: eth0, to_node: node-sw, to_port: p0, network: net-eth, max_bandwidth_mbps: 100",
        "id: link-tester-sw, name: Tester Link, from_node: node-tester, from_port: eth0, to_node: node-sw, to_port: p0, network: net-eth, max_bandwidth_mbps: 30",
    );
    write_project(
        head_dir.path(),
        "schema_version: 2\n",
        &head_nodes,
        &head_networks,
        "diagnostic_routes: []\n",
    );

    let diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    assert_eq!(diff.budgets.reprogramming.len(), 2);

    let ccu_delta = diff
        .budgets
        .reprogramming
        .iter()
        .find(|d| d.node_id == "node-ccu")
        .unwrap();
    assert!((ccu_delta.before_estimated_time_min.unwrap() - 4.0).abs() < 1e-6);
    assert!((ccu_delta.after_estimated_time_min.unwrap() - (40.0 / 3.0)).abs() < 1e-6);
    assert_eq!(ccu_delta.before_status, Some(CheckStatus::Ok));
    assert_eq!(ccu_delta.after_status, Some(CheckStatus::Error));
    assert_eq!(ccu_delta.state_change, BudgetStateChange::IntroducedError);

    let inv_delta = diff
        .budgets
        .reprogramming
        .iter()
        .find(|d| d.node_id == "node-inverter")
        .unwrap();
    assert!((inv_delta.before_estimated_time_min.unwrap() - 0.8).abs() < 1e-6);
    assert!((inv_delta.after_estimated_time_min.unwrap() - 1.8).abs() < 1e-6);
    assert!((inv_delta.delta_estimated_time_min.unwrap() - 1.0).abs() < 1e-6);
    assert_eq!(inv_delta.state_change, BudgetStateChange::IntroducedWarning);

    assert_eq!(diff.summary.introduced_errors, 1);
    assert_eq!(diff.summary.introduced_warnings, 1);

    let md = render_diff_markdown(&diff);
    assert!(
        md.contains("#### Reprogramming Budgets"),
        "expected Reprogramming Budgets section in markdown:\n{md}"
    );
    assert!(md.contains("`node-ccu`") && md.contains("**New Error**"));
    assert!(md.contains("`node-inverter`") && md.contains("**New Warning**"));

    let bundle = build_pages_bundle(head_dir.path()).unwrap();
    assert_eq!(bundle.budgets.reprogramming.nodes.len(), 2);
    assert_eq!(
        bundle.budgets.reprogramming.nodes["node-inverter"].status,
        CheckStatus::Warning
    );
}

#[test]
fn manifest_and_node_reprogramming_mutations_preserve_comments() {
    let dir = tempdir().unwrap();
    let manifest_with_comments = r#"# Project manifest header comment
schema_version: 2
project:
  id: demo-diag
  name: Demo Diagnostics
# Power modes comment
power_modes:
  - normal
  - peak
budgets:
  # Network budget comment
  network:
    warning_pct: 70.0
    error_pct: 85.0
"#;
    let nodes_with_comments = format!("# Nodes header comment\n{BASE_NODES}");
    write_project(
        dir.path(),
        manifest_with_comments,
        &nodes_with_comments,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    // 1. Add budgets.reprogramming while preserving comments and untouched network section.
    patch_manifest_reprogramming_budget(
        dir.path(),
        &ReprogrammingBudgetConfig {
            efficiency: Some(0.65),
            warning_pct: Some(75.0),
            error_pct: Some(95.0),
        },
    )
    .unwrap();

    let updated_manifest = fs::read_to_string(dir.path().join("arction.yaml")).unwrap();
    assert!(updated_manifest.contains("# Project manifest header comment"));
    assert!(updated_manifest.contains("# Power modes comment"));
    assert!(updated_manifest.contains("# Network budget comment"));
    let report = check_project(dir.path());
    assert_eq!(report.budgets.reprogramming.efficiency, 0.65);
    assert_eq!(report.budgets.reprogramming.warning_pct, 75.0);
    assert_eq!(report.budgets.reprogramming.error_pct, 95.0);

    // 2. Update efficiency in place without losing comments or siblings.
    patch_manifest_reprogramming_budget(
        dir.path(),
        &ReprogrammingBudgetConfig {
            efficiency: Some(0.7),
            warning_pct: Some(75.0),
            error_pct: Some(95.0),
        },
    )
    .unwrap();
    let updated_manifest_2 = fs::read_to_string(dir.path().join("arction.yaml")).unwrap();
    assert!(updated_manifest_2.contains("# Network budget comment"));
    assert_eq!(check_project(dir.path()).budgets.reprogramming.efficiency, 0.7);

    // 3. Invalid efficiency is rejected without corrupting arction.yaml on disk.
    let err = patch_manifest_reprogramming_budget(
        dir.path(),
        &ReprogrammingBudgetConfig {
            efficiency: Some(0.0),
            warning_pct: Some(80.0),
            error_pct: Some(100.0),
        },
    );
    assert!(err.is_err());
    assert_eq!(
        fs::read_to_string(dir.path().join("arction.yaml")).unwrap(),
        updated_manifest_2
    );

    // 4. Patch Node.diagnostics.reprogramming while preserving node file comments.
    let patch = FieldPatch::set(
        ["diagnostics", "reprogramming"],
        serde_json::json!({ "image_mb": 20.0, "max_time_min": 3.0 }),
    )
    .unwrap();
    patch_entity(dir.path(), "node-inverter", &[patch]).unwrap();

    let updated_nodes = fs::read_to_string(dir.path().join("physical/nodes/nodes.yaml")).unwrap();
    assert!(updated_nodes.contains("# Nodes header comment"));
    let final_report = check_project(dir.path());
    assert_eq!(
        final_report.budgets.reprogramming.nodes["node-inverter"].image_mb,
        20.0
    );
    assert_eq!(
        final_report.budgets.reprogramming.nodes["node-inverter"].max_time_min,
        3.0
    );
}

#[test]
fn no_tester_reprogramming_target_emits_warning_problem() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        "schema_version: 2\n",
        r#"nodes:
  - id: node-inverter
    name: Traction Inverter
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      cantp: {physical_request_id: 0x720, response_id: 0x728}
      reprogramming:
        image_mb: 15.0
        max_time_min: 2.0
"#,
        "networks: []\nlinks: []\n",
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Warning);
    assert_eq!(report.summary.warnings, 1);
    assert_eq!(report.summary.errors, 0);
    assert_eq!(
        report.budgets.reprogramming.nodes["node-inverter"].status,
        CheckStatus::Warning
    );
    assert!(
        report.problems.iter().any(|p| {
            p.code == "reprogramming_route_unavailable"
                && p.severity == Severity::Warning
                && p.entity_id.as_deref() == Some("node-inverter")
        }),
        "expected reprogramming_route_unavailable warning, got: {:?}",
        report.problems
    );
}

#[test]
fn reprogramming_impact_reason_uses_human_readable_status() {
    let base_dir = tempdir().unwrap();
    let head_dir = tempdir().unwrap();

    write_project(
        base_dir.path(),
        "schema_version: 2\n",
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );
    // Change budgets.reprogramming.efficiency so node-inverter crosses warning without editing node-inverter directly,
    // ensuring team-powertrain is reported as an ImpactedTeam.
    write_project(
        head_dir.path(),
        r#"schema_version: 2
budgets:
  reprogramming:
    efficiency: 0.22
"#,
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    let diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    let powertrain_impact = diff
        .impacted_teams
        .iter()
        .find(|t| t.team.team_id == "team-powertrain")
        .expect("expected team-powertrain to be impacted by efficiency change");
    let reprog_reason = powertrain_impact
        .reasons
        .iter()
        .find(|r| r.affected_entity_id == "node-inverter" && r.reason.contains("Reprogramming Budget"))
        .expect("expected Reprogramming Budget impact reason for node-inverter");
    assert!(
        reprog_reason.reason.contains("status ok → warning"),
        "expected human-readable status label in impact reason, got: {}",
        reprog_reason.reason
    );
    assert!(
        !reprog_reason.reason.contains("Some(") && !reprog_reason.reason.contains("None"),
        "must not leak Rust Debug formatting into impact reason: {}",
        reprog_reason.reason
    );
}

#[test]
fn reprogramming_problem_message_formats_bandwidth_with_capacity_unit() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        "schema_version: 2\n",
        r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    diagnostics: {role: tester}
  - id: node-lin-ecu
    name: Tailgate LIN ECU
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      reprogramming:
        image_mb: 1.0
        max_time_min: 1.0
"#,
        r#"networks:
  - id: net-lin
    name: Tailgate LIN Bus
    technology: lin
    topology: bus
    max_bandwidth_mbps: 0.0192
    domain: domain-platform
links:
  - {id: link-tester-lin, name: Tester LIN Tap, from_node: node-tester, network: net-lin, domain: domain-diag}
  - {id: link-ecu-lin, name: ECU LIN Tap, from_node: node-lin-ecu, network: net-lin, domain: domain-powertrain}
"#,
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    let prob = report
        .problems
        .iter()
        .find(|p| p.code == "reprogramming_budget_exceeded" && p.entity_id.as_deref() == Some("node-lin-ecu"))
        .expect("expected reprogramming_budget_exceeded for node-lin-ecu");
    assert!(
        prob.message.contains("19.2 kbps"),
        "expected capacity-scaled unit '19.2 kbps' per ADR 0008, got: {}",
        prob.message
    );
    assert!(
        !prob.message.contains("0.02 Mbps"),
        "must not hardcode Mbps for sub-1 Mbps bus: {}",
        prob.message
    );
}

#[test]
fn semantic_diff_markdown_includes_efficiency_column_and_delta() {
    let base_dir = tempdir().unwrap();
    let head_dir = tempdir().unwrap();

    write_project(
        base_dir.path(),
        r#"schema_version: 2
budgets:
  reprogramming:
    efficiency: 0.5
"#,
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );
    write_project(
        head_dir.path(),
        r#"schema_version: 2
budgets:
  reprogramming:
    efficiency: 0.4
"#,
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    let diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    let md = render_diff_markdown(&diff);
    assert!(
        md.contains("| Efficiency |"),
        "expected Efficiency column in Reprogramming Budgets markdown table:\n{md}"
    );
    assert!(
        md.contains("0.50 → 0.40"),
        "expected efficiency delta '0.50 → 0.40' in markdown:\n{md}"
    );
}

#[test]
fn v1_rejects_empty_budgets_reprogramming_block() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        r#"schema_version: 1
budgets:
  reprogramming: {}
"#,
        "nodes: []\n",
        "networks: []\nlinks: []\n",
        "diagnostic_routes: []\n",
    );

    let report = check_project(dir.path());
    assert!(
        report
            .problems
            .iter()
            .any(|p| p.severity == Severity::Error && p.code == "requires_schema_v2"),
        "expected requires_schema_v2 error for empty budgets.reprogramming on v1, got: {:?}",
        report.problems
    );
}

#[test]
fn patch_reprogramming_budget_only_writes_specified_changed_fields_and_preserves_external_edits() {
    let dir = tempdir().unwrap();
    write_project(
        dir.path(),
        r#"schema_version: 2
budgets:
  reprogramming:
    efficiency: 0.5 # keep efficiency comment
    warning_pct: 84.0 # external edit
"#,
        BASE_NODES,
        BASE_NETWORKS,
        "diagnostic_routes: []\n",
    );

    // Patching only `efficiency` must NOT remove `warning_pct: 84.0` and must NOT materialize
    // omitted default `error_pct`.
    patch_manifest_reprogramming_budget(
        dir.path(),
        &ReprogrammingBudgetConfig {
            efficiency: Some(0.65),
            warning_pct: None,
            error_pct: None,
        },
    )
    .expect("patch only efficiency");

    let raw = fs::read_to_string(dir.path().join("arction.yaml")).unwrap();
    assert!(
        raw.contains("efficiency: 0.65 # keep efficiency comment"),
        "efficiency should update in place:\n{raw}"
    );
    assert!(
        raw.contains("warning_pct: 84.0 # external edit"),
        "untouched warning_pct must be preserved:\n{raw}"
    );
    assert!(
        !raw.contains("error_pct"),
        "omitted default error_pct must not be materialized:\n{raw}"
    );

    // Partial patch that violates merged thresholds (warning_pct > default error_pct 100.0) fails.
    let err = patch_manifest_reprogramming_budget(
        dir.path(),
        &ReprogrammingBudgetConfig {
            efficiency: None,
            warning_pct: Some(120.0),
            error_pct: None,
        },
    );
    assert!(err.is_err(), "warning_pct=120 > default error_pct=100 must fail");

    // Re-patching with the same value is a no-op (file unchanged).
    let before = fs::read_to_string(dir.path().join("arction.yaml")).unwrap();
    patch_manifest_reprogramming_budget(
        dir.path(),
        &ReprogrammingBudgetConfig {
            efficiency: Some(0.65),
            warning_pct: None,
            error_pct: None,
        },
    )
    .expect("noop patch");
    assert_eq!(fs::read_to_string(dir.path().join("arction.yaml")).unwrap(), before);
}
