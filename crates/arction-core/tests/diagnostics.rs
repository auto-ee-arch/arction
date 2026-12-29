use arction_core::{
    build_pages_bundle, check_project, create_entity, delete_entity, diff_directories,
    generate_schemas, patch_entity, update_entity, CheckStatus, DiagnosticRouteKind, EntityKind,
    EntityRecord, FieldPatch, Severity,
};
use arction_core::model::{CanTpConfig, DiagnosticRole, DiagnosticRoute, NodeDiagnostics, UdsConfig};
use std::fs;
use tempfile::tempdir;

fn write_base_project(
    root: &std::path::Path,
    schema_version: u32,
    nodes_yaml: &str,
    networks_yaml: &str,
    comm_yaml: &str,
    alloc_yaml: &str,
) {
    fs::write(
        root.join("arction.yaml"),
        format!("schema_version: {schema_version}\n"),
    )
    .unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"teams:
  - {id: team-platform, name: Platform}
  - {id: team-diag, name: Diagnostics}
  - {id: team-adas, name: ADAS}
  - {id: team-powertrain, name: Powertrain}
domains:
  - {id: domain-platform, name: Platform, default_owner: team-platform}
  - {id: domain-diag, name: Diagnostics, default_owner: team-diag}
  - {id: domain-adas, name: ADAS, default_owner: team-adas}
  - {id: domain-powertrain, name: Powertrain, default_owner: team-powertrain}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(root.join("logical/empty.yaml"), "functions: []\ninterfaces: []\n").unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(root.join("physical/nodes/nodes.yaml"), nodes_yaml).unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(root.join("physical/networks/networks.yaml"), networks_yaml).unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::write(root.join("communication/comm.yaml"), comm_yaml).unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(root.join("allocations/alloc.yaml"), alloc_yaml).unwrap();
}

const VALID_NODES: &str = r#"nodes:
  - id: node-tester
    name: OBD-II / DoIP Tester
    kind: ecu
    domain: domain-diag
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 100}
    diagnostics:
      role: tester
      doip:
        logical_address: 0x0E00
        routing_activation: [default, central_security]
      uds:
        services: ["0x10", "0x11", "0x22", "0x27", "0x3E"]
        sessions: [default, extended, programming]
        security_levels: [level_1, programming]
  - id: node-sw
    name: Central Ethernet Switch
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
      doip:
        logical_address: 0x0100
        routing_activation: [default, central_security]
      uds:
        services: ["0x10", "0x11", "0x22", "0x27", "0x34", "0x36", "0x37", "0x3E"]
        sessions: [default, extended, programming]
        security_levels: [level_1, programming]
  - id: node-zcu-front
    name: Front Zone Controller
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 2500}
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: edge
      doip:
        logical_address: 0x0200
        routing_activation: [default]
      uds:
        services: ["0x10", "0x22", "0x3E"]
        sessions: [default, extended]
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
    ports:
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: node
      cantp:
        physical_request_id: 0x710
        functional_request_id: 0x7DF
        response_id: 0x718
      uds:
        services: ["0x10", "0x22", "0x2E", "0x3E"]
        sessions: [default, extended]
        security_levels: [level_1]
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
      uds:
        services: ["0x10", "0x22", "0x27", "0x3E"]
        sessions: [default, extended, programming]
        security_levels: [level_1, programming]
"#;

const VALID_NETWORKS: &str = r#"networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 10000
    domain: domain-platform
  - id: net-canfd-front
    name: Front CAN-FD Bus
    technology: can_fd
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}
    topology: bus
    max_bandwidth_mbps: 5
    domain: domain-platform
links:
  - {id: link-tester-sw, name: Tester Link, from_node: node-tester, from_port: eth0, to_node: node-sw, to_port: p0, network: net-eth, max_bandwidth_mbps: 100, domain: domain-diag}
  - {id: link-ccu-sw, name: CCU Link, from_node: node-ccu, from_port: eth0, to_node: node-sw, to_port: p1, network: net-eth, max_bandwidth_mbps: 10000, domain: domain-platform}
  - {id: link-zcu-sw, name: ZCU Link, from_node: node-zcu-front, from_port: eth0, to_node: node-sw, to_port: p2, network: net-eth, max_bandwidth_mbps: 2500, domain: domain-platform}
  - {id: link-zcu-can, name: ZCU CAN Tap, from_node: node-zcu-front, from_port: can0, network: net-canfd-front, domain: domain-platform}
  - {id: link-radar-can, name: Radar CAN Tap, from_node: node-radar, from_port: can0, network: net-canfd-front, domain: domain-adas}
  - {id: link-inv-can, name: Inverter CAN Tap, from_node: node-inverter, from_port: can0, network: net-canfd-front, domain: domain-powertrain}
"#;

#[test]
fn valid_diagnostics_model_infers_routes_derives_cantp_rows_and_does_not_charge_bandwidth() {
    let dir = tempdir().unwrap();
    write_base_project(
        dir.path(),
        2,
        VALID_NODES,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(
        report.status,
        CheckStatus::Ok,
        "expected clean diagnostics check, got problems: {:?}",
        report.problems
    );

    // Diagnostic traffic must NOT be charged to network or link bandwidth budgets.
    for net in report.budgets.network.networks.values() {
        assert_eq!(net.avg_mbps, 0.0, "network {} should have 0 diagnostic load", net.id);
        assert_eq!(net.peak_mbps, 0.0, "network {} should have 0 diagnostic load", net.id);
    }
    for link in report.budgets.network.links.values() {
        assert_eq!(link.avg_mbps, 0.0, "link {} should have 0 diagnostic load", link.id);
        assert_eq!(link.peak_mbps, 0.0, "link {} should have 0 diagnostic load", link.id);
    }

    let bundle = build_pages_bundle(dir.path()).unwrap();
    assert_eq!(bundle.resolved_diagnostic_routes.len(), 4);

    let radar_route = bundle
        .resolved_diagnostic_routes
        .iter()
        .find(|r| r.tester == "node-tester" && r.target == "node-radar")
        .expect("resolved route to node-radar");
    assert_eq!(
        radar_route.traversed_nodes,
        vec!["node-tester", "node-sw", "node-zcu-front", "node-radar"]
    );
    assert_eq!(radar_route.translation_nodes, vec!["node-zcu-front"]);
    assert!(radar_route.traversed_networks.contains(&"net-canfd-front".to_string()));

    // Shared functional_request_id 0x7DF across node-radar and node-inverter is valid and derived.
    assert_eq!(bundle.derived_diagnostic_can_rows.len(), 6);
    assert!(bundle.derived_diagnostic_can_rows.iter().any(|r| {
        r.node_id == "node-radar" && r.network_id == "net-canfd-front" && r.can_id == 0x710
    }));
    assert!(bundle.derived_diagnostic_can_rows.iter().any(|r| {
        r.node_id == "node-inverter" && r.network_id == "net-canfd-front" && r.can_id == 0x7DF
    }));
}

#[test]
fn schema_v1_rejects_node_diagnostics_and_diagnostic_routes() {
    let dir = tempdir().unwrap();
    write_base_project(
        dir.path(),
        1,
        VALID_NODES,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        r#"function_allocations: []
interface_routes: []
diagnostic_routes:
  - id: droute-radar
    tester: node-tester
    target: node-radar
    path: [link-tester-sw, link-zcu-sw, link-zcu-can, link-radar-can]
"#,
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report.problems.iter().any(|p| p.code == "requires_schema_v2"
            && p.severity == Severity::Error
            && p.entity_id.as_deref() == Some("node-tester")),
        "expected requires_schema_v2 on node-tester, got {:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| p.code == "requires_schema_v2"
            && p.severity == Severity::Error
            && p.entity_id.as_deref() == Some("droute-radar")),
        "expected requires_schema_v2 on droute-radar, got {:?}",
        report.problems
    );
}

#[test]
fn reports_duplicate_doip_logical_address_and_non_ecu_tester() {
    let dir = tempdir().unwrap();
    let nodes = r#"nodes:
  - id: node-tester
    name: Bad Sensor Tester
    kind: sensor
    domain: domain-diag
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-ecu-a
    name: ECU A
    kind: ecu
    domain: domain-platform
    diagnostics:
      role: gateway
      doip: {logical_address: 0x0100}
  - id: node-ecu-b
    name: ECU B
    kind: ecu
    domain: domain-platform
    diagnostics:
      role: edge
      doip: {logical_address: 0x0100}
"#;
    write_base_project(
        dir.path(),
        2,
        nodes,
        "networks: []\nlinks: []\n",
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report.problems.iter().any(|p| p.code == "invalid_diagnostics_config"
            && p.entity_id.as_deref() == Some("node-tester")),
        "expected non-ecu tester error, got {:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| p.code == "duplicate_doip_logical_address"
            && p.entity_id.as_deref() == Some("node-ecu-b")),
        "expected duplicate_doip_logical_address on node-ecu-b, got {:?}",
        report.problems
    );
}

#[test]
fn reports_derived_cantp_collision_with_authored_frame_and_peer_cantp() {
    let dir = tempdir().unwrap();
    let nodes = VALID_NODES.replace("physical_request_id: 0x720", "physical_request_id: 0x710");
    let comm = r#"pdus:
  - id: pdu-radar
    name: Radar PDU
    domain: domain-adas
    length_kind: fixed
    length_bytes: 8
    mappings: []
frames:
  - id: frame-radar-colliding
    name: Colliding Radar Frame
    network: net-canfd-front
    pdu: pdu-radar
    length_bytes: 8
    can_id: 0x718
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-radar
"#;
    write_base_project(
        dir.path(),
        2,
        &nodes,
        VALID_NETWORKS,
        comm,
        "function_allocations: []\ninterface_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report.problems.iter().any(|p| {
            p.code == "diagnostic_can_id_collision"
                && p.entity_id.as_deref() == Some("node-radar")
                && p.message.contains("frame-radar-colliding")
                && p.message.contains("0x718")
        }),
        "expected authored frame collision on 0x718, got {:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| {
            p.code == "diagnostic_can_id_collision"
                && p.entity_id.as_deref() == Some("node-inverter")
                && p.message.contains("0x710")
        }),
        "expected cross-node CAN-TP physical_request_id collision on 0x710, got {:?}",
        report.problems
    );
}

#[test]
fn reports_unreachable_target_and_invalid_translation_hop() {
    let dir = tempdir().unwrap();
    let nodes = r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    ports: [{id: eth0, technology: ethernet, max_bandwidth_mbps: 100}]
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-bad-bridge
    name: Ordinary Bridge ECU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 100}
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: node
      doip: {logical_address: 0x0200}
  - id: node-can-target
    name: CAN Target
    kind: ecu
    domain: domain-adas
    ports: [{id: can0, technology: can_fd, max_bandwidth_mbps: 5}]
    diagnostics:
      role: node
      cantp: {physical_request_id: 0x730, response_id: 0x738}
  - id: node-isolated
    name: Isolated ECU
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      doip: {logical_address: 0x0300}
"#;
    let networks = r#"networks:
  - id: net-eth
    name: Eth
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000
    domain: domain-platform
  - id: net-can
    name: CAN
    technology: can_fd
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}
    topology: bus
    max_bandwidth_mbps: 5
    domain: domain-platform
links:
  - {id: link-t-b, name: T to B, from_node: node-tester, from_port: eth0, to_node: node-bad-bridge, to_port: eth0, network: net-eth, max_bandwidth_mbps: 100, domain: domain-platform}
  - {id: link-b-can, name: B CAN, from_node: node-bad-bridge, from_port: can0, network: net-can, domain: domain-platform}
  - {id: link-c-can, name: C CAN, from_node: node-can-target, from_port: can0, network: net-can, domain: domain-adas}
"#;
    write_base_project(
        dir.path(),
        2,
        nodes,
        networks,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report.problems.iter().any(|p| p.code == "diagnostic_target_unreachable"
            && p.severity == Severity::Error
            && p.entity_id.as_deref() == Some("node-isolated")),
        "expected diagnostic_target_unreachable on node-isolated, got {:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| p.code == "invalid_diagnostic_translation_hop"
            && p.severity == Severity::Error
            && p.entity_id.as_deref() == Some("node-bad-bridge")),
        "expected invalid_diagnostic_translation_hop on node-bad-bridge, got {:?}",
        report.problems
    );
}

#[test]
fn ambiguous_diagnostic_path_requires_explicit_route_and_inherits_target_domain_owner() {
    let dir = tempdir().unwrap();
    let nodes = r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 100}
      - {id: eth1, technology: ethernet, max_bandwidth_mbps: 100}
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-gw-a
    name: Gateway A
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 100}
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: gateway
      doip: {logical_address: 0x0101}
  - id: node-gw-b
    name: Gateway B
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 100}
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: gateway
      doip: {logical_address: 0x0102}
  - id: node-target
    name: Target ECU
    kind: ecu
    domain: domain-adas
    ports:
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: node
      cantp: {physical_request_id: 0x740, response_id: 0x748}
"#;
    let networks = r#"networks:
  - id: net-eth
    name: Eth
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000
    domain: domain-platform
  - id: net-can
    name: CAN
    technology: can_fd
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}
    topology: bus
    max_bandwidth_mbps: 5
    domain: domain-platform
links:
  - {id: link-t-gwa, name: T to GWA, from_node: node-tester, from_port: eth0, to_node: node-gw-a, to_port: eth0, network: net-eth, max_bandwidth_mbps: 100, domain: domain-platform}
  - {id: link-t-gwb, name: T to GWB, from_node: node-tester, from_port: eth1, to_node: node-gw-b, to_port: eth0, network: net-eth, max_bandwidth_mbps: 100, domain: domain-platform}
  - {id: link-gwa-can, name: GWA CAN, from_node: node-gw-a, from_port: can0, network: net-can, domain: domain-platform}
  - {id: link-gwb-can, name: GWB CAN, from_node: node-gw-b, from_port: can0, network: net-can, domain: domain-platform}
  - {id: link-tgt-can, name: Target CAN, from_node: node-target, from_port: can0, network: net-can, domain: domain-adas}
"#;
    write_base_project(
        dir.path(),
        2,
        nodes,
        networks,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );

    let ambiguous = check_project(dir.path());
    assert_eq!(ambiguous.status, CheckStatus::Error);
    assert!(
        ambiguous.problems.iter().any(|p| p.code == "ambiguous_diagnostic_route"
            && p.entity_id.as_deref() == Some("node-target")),
        "expected ambiguous_diagnostic_route, got {:?}",
        ambiguous.problems
    );

    // Add explicit DiagnosticRoute omitting owner & domain -> must inherit owner from target Node's Domain (team-adas).
    fs::write(
        dir.path().join("allocations/alloc.yaml"),
        r#"function_allocations: []
interface_routes: []
diagnostic_routes:
  - id: droute-target
    tester: node-tester
    target: node-target
    path: [link-t-gwa, link-gwa-can, link-tgt-can]
"#,
    )
    .unwrap();

    let resolved = check_project(dir.path());
    assert_eq!(
        resolved.status,
        CheckStatus::Ok,
        "expected explicit DiagnosticRoute to clear ambiguity, got {:?}",
        resolved.problems
    );
    assert_eq!(
        resolved.resolved_owners.get("droute-target").map(String::as_str),
        Some("team-adas")
    );

    let bundle = build_pages_bundle(dir.path()).unwrap();
    let target_route = bundle
        .resolved_diagnostic_routes
        .iter()
        .find(|r| r.target == "node-target")
        .expect("resolved explicit route");
    assert_eq!(target_route.kind, DiagnosticRouteKind::Explicit);
    assert_eq!(target_route.route_id.as_deref(), Some("droute-target"));
    assert_eq!(
        target_route.traversed_nodes,
        vec!["node-tester", "node-gw-a", "node-target"]
    );
    assert_eq!(target_route.translation_nodes, vec!["node-gw-a"]);

    // Verify ADR 0016 traceability entry for DiagnosticRoute is undirected (related only).
    let trace = bundle
        .traceability
        .get("droute-target")
        .expect("DiagnosticRoute traceability entry");
    assert!(trace.upstream.is_empty());
    assert!(trace.downstream.is_empty());
    assert!(trace.related.contains(&"node-tester".to_string()));
    assert!(trace.related.contains(&"node-target".to_string()));
    assert!(trace.related.contains(&"link-t-gwa".to_string()));
}

#[test]
fn exported_schemas_cover_node_diagnostics_and_diagnostic_routes_within_issue_09_scope() {
    let schemas = generate_schemas();
    let nodes_schema = schemas
        .iter()
        .find(|s| s.filename == "nodes.schema.json")
        .expect("nodes.schema.json");
    let node_props = &nodes_schema.schema["definitions"]["Node"]["properties"];
    assert!(
        node_props.get("diagnostics").is_some(),
        "nodes.schema.json must expose Node.diagnostics"
    );
    // NodeKind stays strictly 5 hardware device kinds.
    let node_kinds = node_props["kind"]["enum"].as_array().unwrap();
    assert_eq!(node_kinds.len(), 5);
    let diag_def = &nodes_schema.schema["definitions"]["NodeDiagnostics"];
    assert!(diag_def["properties"].get("role").is_some());
    assert!(diag_def["properties"].get("doip").is_some());
    assert!(diag_def["properties"].get("cantp").is_some());
    assert!(diag_def["properties"].get("uds").is_some());
    // Out-of-scope Issue 10 reprogramming & ECU-internal catalogs must NOT be present.
    assert!(diag_def["properties"].get("reprogramming").is_none());
    let uds_props = &nodes_schema.schema["definitions"]["UdsConfig"]["properties"];
    assert!(uds_props.get("services").is_some());
    assert!(uds_props.get("sessions").is_some());
    assert!(uds_props.get("security_levels").is_some());
    assert!(uds_props.get("dids").is_none());
    assert!(uds_props.get("dtcs").is_none());

    let alloc_schema = schemas
        .iter()
        .find(|s| s.filename == "allocations.schema.json")
        .expect("allocations.schema.json");
    assert!(
        alloc_schema.schema["properties"]
            .get("diagnostic_routes")
            .is_some(),
        "allocations.schema.json must expose diagnostic_routes"
    );
    let droute_def = &alloc_schema.schema["definitions"]["DiagnosticRoute"];
    assert!(droute_def["properties"].get("tester").is_some());
    assert!(droute_def["properties"].get("target").is_some());
    assert!(droute_def["properties"].get("path").is_some());
}

#[test]
fn semantic_diff_and_impacted_teams_cover_node_diagnostics_and_diagnostic_routes() {
    let base_dir = tempdir().unwrap();
    let head_dir = tempdir().unwrap();

    write_base_project(
        base_dir.path(),
        2,
        VALID_NODES,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );

    // 1) Modify CAN-TP address and UDS services on node-radar (owned by team-adas).
    let mutated_nodes = VALID_NODES
        .replace("physical_request_id: 0x710", "physical_request_id: 0x712")
        .replace(
            r#"services: ["0x10", "0x22", "0x2E", "0x3E"]"#,
            r#"services: ["0x10", "0x22", "0x27", "0x2E", "0x3E"]"#,
        );
    write_base_project(
        head_dir.path(),
        2,
        &mutated_nodes,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );

    let diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    let node_diff = diff
        .entities
        .iter()
        .find(|e| e.kind == EntityKind::Node && e.id == "node-radar")
        .expect("node-radar diff");
    assert!(
        node_diff
            .field_changes
            .iter()
            .any(|fc| fc.field == "diagnostics.cantp.physical_request_id"),
        "expected diagnostics.cantp.physical_request_id field change, got {:?}",
        node_diff.field_changes
    );
    assert!(
        node_diff
            .field_changes
            .iter()
            .any(|fc| fc.field == "diagnostics.uds.services"),
        "expected diagnostics.uds.services field change, got {:?}",
        node_diff.field_changes
    );
    assert!(
        diff.impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-diag"),
        "expected team-diag (Tester owner) to be impacted, got {:?}",
        diff.impacted_teams
    );
    assert!(
        diff.impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-platform"),
        "expected team-platform (CAN-FD bus owner) to be impacted, got {:?}",
        diff.impacted_teams
    );

    // 2) Modify intermediate edge node-zcu-front DoIP address (owned by team-platform)
    //    and add an explicit DiagnosticRoute for node-radar (owned by team-adas via target Domain).
    let edge_nodes = VALID_NODES.replace("logical_address: 0x0200", "logical_address: 0x0205");
    write_base_project(
        head_dir.path(),
        2,
        &edge_nodes,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        r#"function_allocations: []
interface_routes: []
diagnostic_routes:
  - id: droute-radar-explicit
    tester: node-tester
    target: node-radar
    path: [link-tester-sw, link-zcu-sw, link-zcu-can, link-radar-can]
"#,
    );

    let diff2 = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    assert!(
        diff2
            .entities
            .iter()
            .any(|e| e.kind == EntityKind::DiagnosticRoute && e.id == "droute-radar-explicit"),
        "expected DiagnosticRoute in entity diff, got {:?}",
        diff2.entities
    );
    assert!(
        diff2
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-powertrain"),
        "expected downstream diagnostic target owner team-powertrain to be impacted by edge gateway change, got {:?}",
        diff2.impacted_teams
    );
    assert!(
        diff2
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-diag"),
        "expected team-diag (Tester owner) to be impacted by edge/DiagnosticRoute change, got {:?}",
        diff2.impacted_teams
    );
}

#[test]
fn comment_preserving_mutations_support_node_diagnostics_and_diagnostic_routes() {
    let dir = tempdir().unwrap();
    let commented_nodes = format!("# Physical nodes comment\n{VALID_NODES}");
    let commented_alloc = "# Allocations comment\nfunction_allocations: []\ninterface_routes: []\n";
    write_base_project(
        dir.path(),
        2,
        &commented_nodes,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        commented_alloc,
    );

    // Patch node-radar diagnostics via FieldPatch
    let updated_diag = NodeDiagnostics {
        role: DiagnosticRole::Node,
        doip: None,
        cantp: Some(CanTpConfig {
            physical_request_id: Some(0x714),
            functional_request_id: Some(0x7DF),
            response_id: Some(0x71C),
        }),
        uds: Some(UdsConfig {
            services: vec!["0x10".into(), "0x22".into(), "0x3E".into()],
            sessions: vec!["default".into(), "extended".into()],
            security_levels: vec!["level_1".into()],
        }),
    };
    patch_entity(
        dir.path(),
        "node-radar",
        &[FieldPatch::set(["diagnostics"], &updated_diag).unwrap()],
    )
    .unwrap();

    let nodes_after = fs::read_to_string(dir.path().join("physical/nodes/nodes.yaml")).unwrap();
    assert!(nodes_after.contains("# Physical nodes comment"));
    assert_eq!(check_project(dir.path()).status, CheckStatus::Ok);

    // Create, update, and delete DiagnosticRoute
    let route = DiagnosticRoute {
        id: "droute-radar".to_string(),
        tester: "node-tester".to_string(),
        target: "node-radar".to_string(),
        path: vec![
            "link-tester-sw".into(),
            "link-zcu-sw".into(),
            "link-zcu-can".into(),
            "link-radar-can".into(),
        ],
        domain: None,
        owner: None,
    };
    create_entity(
        dir.path(),
        "allocations/alloc.yaml",
        &EntityRecord::DiagnosticRoute(route.clone()),
    )
    .unwrap();
    let alloc_after_create = fs::read_to_string(dir.path().join("allocations/alloc.yaml")).unwrap();
    assert!(alloc_after_create.contains("# Allocations comment"));
    assert!(alloc_after_create.contains("droute-radar"));
    assert_eq!(check_project(dir.path()).status, CheckStatus::Ok);

    let mut updated_route = route;
    updated_route.owner = Some("team-diag".into());
    update_entity(dir.path(), &EntityRecord::DiagnosticRoute(updated_route)).unwrap();
    let check_updated = check_project(dir.path());
    assert_eq!(check_updated.status, CheckStatus::Ok);
    assert_eq!(
        check_updated.resolved_owners.get("droute-radar").map(String::as_str),
        Some("team-diag")
    );

    delete_entity(dir.path(), "droute-radar").unwrap();
    let alloc_after_delete = fs::read_to_string(dir.path().join("allocations/alloc.yaml")).unwrap();
    assert!(alloc_after_delete.contains("# Allocations comment"));
    assert!(!alloc_after_delete.contains("droute-radar"));
    assert_eq!(check_project(dir.path()).status, CheckStatus::Ok);
}
