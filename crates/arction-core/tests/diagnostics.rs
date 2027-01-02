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
            && p.entity_id.as_deref() == Some("node-tester")
            && p.message.contains("'sensor'")
            && !p.message.contains("'Sensor'")),
        "expected non-ecu tester error with canonical lowercase 'sensor', got {:?}",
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
    let path = dir.path().join("allocations/alloc.yaml");
    let legacy = fs::read_to_string(&path).unwrap().replace("    tester:", "    domain: domain-platform\n    tester:");
    fs::write(&path, &legacy).unwrap();
    let report = check_project(dir.path());
    assert_eq!(report.resolved_owners["droute-target"], "team-adas");
    assert!(report.problems.iter().any(|p| p.code == "ignored_ownership_domain"));
    let bundle = build_pages_bundle(dir.path()).unwrap();
    assert_eq!(bundle.model.diagnostic_routes[0].item.domain.as_deref(), Some("domain-adas"));
    fs::write(path, legacy.replace("    tester:", "    owner: team-diag\n    tester:")).unwrap();
    assert_eq!(check_project(dir.path()).resolved_owners["droute-target"], "team-diag");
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
    assert!(diag_def["properties"].get("reprogramming").is_some());
    // Out-of-scope ECU-internal catalogs must NOT be present.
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
        reprogramming: None,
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

#[test]
fn p2p_link_without_network_or_port_technology_through_l2_switch_is_not_a_translation_error() {
    let dir = tempdir().unwrap();
    let nodes = r#"nodes:
  - id: node-tester
    name: OBD-II Tester
    kind: ecu
    domain: domain-diag
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-l2-switch
    name: L2 Switch
    kind: switch
    domain: domain-platform
  - id: node-target
    name: DoIP Target ECU
    kind: ecu
    domain: domain-adas
    ports: [{id: eth0, technology: ethernet, max_bandwidth_mbps: 1000}]
    diagnostics:
      role: node
      doip: {logical_address: 0x0300}
"#;
    let networks = r#"networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000
    domain: domain-platform
links:
  - {id: link-tester-sw, name: Unspecified P2P Link, from_node: node-tester, to_node: node-l2-switch, domain: domain-diag}
  - {id: link-sw-target, name: Switch to Target, from_node: node-l2-switch, to_node: node-target, to_port: eth0, network: net-eth, max_bandwidth_mbps: 1000, domain: domain-platform}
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
    assert_eq!(
        report.status,
        CheckStatus::Ok,
        "unspecified p2p Link through L2 switch must not emit invalid_diagnostic_translation_hop, got {:?}",
        report.problems
    );
}

#[test]
fn flexray_to_ethernet_translation_requires_gateway_or_edge_role() {
    let dir = tempdir().unwrap();
    let make_nodes = |bridge_role: &str| {
        format!(
            r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    ports: [{{id: eth0, technology: ethernet, max_bandwidth_mbps: 100}}]
    diagnostics:
      role: tester
      doip: {{logical_address: 0x0E00}}
  - id: node-bridge
    name: Bridge ECU
    kind: ecu
    domain: domain-platform
    ports:
      - {{id: eth0, technology: ethernet, max_bandwidth_mbps: 100}}
      - {{id: fr0, technology: flexray, max_bandwidth_mbps: 10}}
    diagnostics:
      role: {bridge_role}
      doip: {{logical_address: 0x0200}}
  - id: node-fr-target
    name: FlexRay Target
    kind: ecu
    domain: domain-adas
    ports: [{{id: fr0, technology: flexray, max_bandwidth_mbps: 10}}]
    diagnostics:
      role: node
      uds: {{services: ["0x10", "0x22"]}}
"#
        )
    };
    let networks = r#"networks:
  - id: net-eth
    name: Eth
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000
    domain: domain-platform
  - id: net-fr
    name: FlexRay Bus
    technology: flexray
    topology: bus
    max_bandwidth_mbps: 10
    domain: domain-platform
links:
  - {id: link-t-b, name: T to B, from_node: node-tester, from_port: eth0, to_node: node-bridge, to_port: eth0, network: net-eth, max_bandwidth_mbps: 100, domain: domain-platform}
  - {id: link-b-fr, name: B FR, from_node: node-bridge, from_port: fr0, network: net-fr, domain: domain-platform}
  - {id: link-tgt-fr, name: Target FR, from_node: node-fr-target, from_port: fr0, network: net-fr, domain: domain-adas}
"#;
    write_base_project(
        dir.path(),
        2,
        &make_nodes("node"),
        networks,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );
    let bad = check_project(dir.path());
    assert_eq!(bad.status, CheckStatus::Error);
    assert!(
        bad.problems.iter().any(|p| p.code == "invalid_diagnostic_translation_hop"
            && p.entity_id.as_deref() == Some("node-bridge")),
        "expected invalid_diagnostic_translation_hop for FlexRay->Ethernet on role=node, got {:?}",
        bad.problems
    );

    // Changing bridge to role: gateway must pass cleanly.
    write_base_project(
        dir.path(),
        2,
        &make_nodes("gateway"),
        networks,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );
    let ok = check_project(dir.path());
    assert_eq!(
        ok.status,
        CheckStatus::Ok,
        "expected FlexRay->Ethernet through gateway to pass, got {:?}",
        ok.problems
    );

    // Distinct non-Eth/CAN/LIN protocols (e.g., FlexRay -> MOST) must also trigger translation error on role=node.
    let distinct_other_nodes = r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    ports: [{id: fr0, technology: flexray, max_bandwidth_mbps: 10}]
    diagnostics:
      role: tester
  - id: node-bridge
    name: Bridge ECU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: fr0, technology: flexray, max_bandwidth_mbps: 10}
      - {id: m0, technology: most, max_bandwidth_mbps: 150}
    diagnostics:
      role: node
  - id: node-most-target
    name: MOST Target
    kind: ecu
    domain: domain-adas
    ports: [{id: m0, technology: most, max_bandwidth_mbps: 150}]
    diagnostics:
      role: node
      uds: {services: ["0x10"]}
"#;
    let distinct_other_nets = r#"networks:
  - {id: net-fr, name: FlexRay, technology: flexray, topology: bus, max_bandwidth_mbps: 10, domain: domain-platform}
  - {id: net-most, name: MOST, technology: most, topology: bus, max_bandwidth_mbps: 150, domain: domain-platform}
links:
  - {id: link-t-fr, name: T FR, from_node: node-tester, from_port: fr0, network: net-fr, domain: domain-diag}
  - {id: link-b-fr, name: B FR, from_node: node-bridge, from_port: fr0, network: net-fr, domain: domain-platform}
  - {id: link-b-most, name: B MOST, from_node: node-bridge, from_port: m0, network: net-most, domain: domain-platform}
  - {id: link-tgt-most, name: Tgt MOST, from_node: node-most-target, from_port: m0, network: net-most, domain: domain-adas}
"#;
    write_base_project(
        dir.path(),
        2,
        distinct_other_nodes,
        distinct_other_nets,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );
    let distinct_bad = check_project(dir.path());
    assert_eq!(distinct_bad.status, CheckStatus::Error);
    assert!(
        distinct_bad.problems.iter().any(|p| p.code == "invalid_diagnostic_translation_hop"
            && p.entity_id.as_deref() == Some("node-bridge")
            && p.message.contains("flexray")
            && p.message.contains("most")),
        "expected distinct flexray->most translation error, got {:?}",
        distinct_bad.problems
    );
}

#[test]
fn cyclic_explicit_diagnostic_route_revisiting_node_is_rejected() {
    let dir = tempdir().unwrap();
    let nodes = r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-a
    name: Switch A
    kind: switch
    domain: domain-platform
  - id: node-b
    name: Switch B
    kind: switch
    domain: domain-platform
  - id: node-target
    name: Target ECU
    kind: ecu
    domain: domain-adas
    diagnostics:
      role: node
      doip: {logical_address: 0x0300}
"#;
    let networks = r#"networks:
  - {id: net-eth, name: Eth, technology: ethernet, topology: switched, max_bandwidth_mbps: 1000, domain: domain-platform}
links:
  - {id: link-t-a, name: T to A, from_node: node-tester, to_node: node-a, network: net-eth, max_bandwidth_mbps: 1000, domain: domain-diag}
  - {id: link-a-b-1, name: A to B 1, from_node: node-a, to_node: node-b, network: net-eth, max_bandwidth_mbps: 1000, domain: domain-platform}
  - {id: link-b-a-2, name: B to A 2, from_node: node-b, to_node: node-a, network: net-eth, max_bandwidth_mbps: 1000, domain: domain-platform}
  - {id: link-a-tgt, name: A to Target, from_node: node-a, to_node: node-target, network: net-eth, max_bandwidth_mbps: 1000, domain: domain-adas}
"#;
    let alloc = r#"function_allocations: []
interface_routes: []
diagnostic_routes:
  - id: droute-cyclic
    tester: node-tester
    target: node-target
    path: [link-t-a, link-a-b-1, link-b-a-2, link-a-tgt]
"#;
    write_base_project(dir.path(), 2, nodes, networks, "pdus: []\nframes: []\n", alloc);

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report.problems.iter().any(|p| p.code == "invalid_diagnostic_route"
            && p.entity_id.as_deref() == Some("droute-cyclic")),
        "expected invalid_diagnostic_route on cyclic explicit route, got {:?}",
        report.problems
    );

    let bundle = build_pages_bundle(dir.path()).unwrap();
    let resolved = bundle
        .resolved_diagnostic_routes
        .iter()
        .find(|r| r.route_id.as_deref() == Some("droute-cyclic"))
        .expect("resolved cyclic route entry");
    assert_eq!(resolved.kind, DiagnosticRouteKind::Unrouted);
}

#[test]
fn can_attached_tester_with_cantp_ids_derives_rows_and_detects_collisions() {
    let dir = tempdir().unwrap();
    let nodes = r#"nodes:
  - id: node-can-tester
    name: OBD-II CAN Tester
    kind: ecu
    domain: domain-diag
    ports: [{id: can0, technology: can_fd, max_bandwidth_mbps: 5}]
    diagnostics:
      role: tester
      cantp:
        physical_request_id: 0x100
        functional_request_id: 0x7DF
  - id: node-ecu
    name: Powertrain ECU
    kind: ecu
    domain: domain-powertrain
    ports: [{id: can0, technology: can_fd, max_bandwidth_mbps: 5}]
    diagnostics:
      role: node
      cantp:
        physical_request_id: 0x710
        functional_request_id: 0x7DF
        response_id: 0x718
"#;
    let networks = r#"networks:
  - id: net-can
    name: CAN Bus
    technology: can_fd
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}
    topology: bus
    max_bandwidth_mbps: 5
    domain: domain-platform
links:
  - {id: link-tester-can, name: Tester CAN, from_node: node-can-tester, from_port: can0, network: net-can, domain: domain-diag}
  - {id: link-ecu-can, name: ECU CAN, from_node: node-ecu, from_port: can0, network: net-can, domain: domain-powertrain}
"#;
    let comm = r#"pdus:
  - id: pdu-pt
    name: PT PDU
    domain: domain-powertrain
    length_kind: fixed
    length_bytes: 8
    mappings: []
frames:
  - id: frame-pt-100
    name: PT Status
    network: net-can
    pdu: pdu-pt
    length_bytes: 8
    can_id: 0x100
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-ecu
"#;
    write_base_project(
        dir.path(),
        2,
        nodes,
        networks,
        comm,
        "function_allocations: []\ninterface_routes: []\n",
    );

    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report.problems.iter().any(|p| {
            p.code == "diagnostic_can_id_collision"
                && p.entity_id.as_deref() == Some("node-can-tester")
                && p.message.contains("0x100")
                && p.message.contains("frame-pt-100")
        }),
        "expected diagnostic_can_id_collision for CAN-attached tester, got {:?}",
        report.problems
    );

    let bundle = build_pages_bundle(dir.path()).unwrap();
    assert!(
        bundle.derived_diagnostic_can_rows.iter().any(|r| {
            r.node_id == "node-can-tester"
                && r.network_id == "net-can"
                && r.can_id == 0x100
        }),
        "expected derived CAN-TP row for node-can-tester, got {:?}",
        bundle.derived_diagnostic_can_rows
    );
}

#[test]
fn impact_propagates_link_and_network_changes_and_route_intermediate_gateways() {
    let base_dir = tempdir().unwrap();
    let head_dir = tempdir().unwrap();

    let alloc_with_route = r#"function_allocations: []
interface_routes: []
diagnostic_routes:
  - id: droute-radar
    tester: node-tester
    target: node-radar
    owner: team-diag
    path: [link-tester-sw, link-zcu-sw, link-zcu-can, link-radar-can]
"#;

    // 1) Modifying a diagnostics-only Link (link-tester-sw, owned by team-diag) must impact target ECU teams
    //    (team-adas, team-powertrain, team-platform) and deleting it must also impact them.
    write_base_project(
        base_dir.path(),
        2,
        VALID_NODES,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        alloc_with_route,
    );
    let modified_link_nets = VALID_NETWORKS.replace(
        "link-tester-sw, name: Tester Link, from_node: node-tester, from_port: eth0, to_node: node-sw, to_port: p0, network: net-eth, max_bandwidth_mbps: 100",
        "link-tester-sw, name: Tester Link, from_node: node-tester, from_port: eth0, to_node: node-sw, to_port: p0, network: net-eth, max_bandwidth_mbps: 1000",
    );
    write_base_project(
        head_dir.path(),
        2,
        VALID_NODES,
        &modified_link_nets,
        "pdus: []\nframes: []\n",
        alloc_with_route,
    );
    let link_mod_diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    assert!(
        link_mod_diff
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-adas"),
        "expected team-adas (node-radar) impacted by modifying link-tester-sw, got {:?}",
        link_mod_diff.impacted_teams
    );
    assert!(
        link_mod_diff
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-powertrain"),
        "expected team-powertrain (node-inverter) impacted by modifying link-tester-sw, got {:?}",
        link_mod_diff.impacted_teams
    );

    // Deleting link-tester-sw must also impact target teams and explicit route owner
    let deleted_link_nets: String = VALID_NETWORKS
        .lines()
        .filter(|line| !line.contains("link-tester-sw"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    write_base_project(
        head_dir.path(),
        2,
        VALID_NODES,
        &deleted_link_nets,
        "pdus: []\nframes: []\n",
        alloc_with_route,
    );
    let link_del_diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    assert!(
        link_del_diff
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-adas"),
        "expected team-adas impacted by deleting link-tester-sw, got {:?}",
        link_del_diff.impacted_teams
    );

    // 2) Modifying a Network traversed by diagnostic paths (net-canfd-front, owned by team-platform)
    //    must surface diagnostic target teams (team-adas, team-powertrain) and tester team (team-diag).
    let modified_net = VALID_NETWORKS.replace(
        "id: net-canfd-front\n    name: Front CAN-FD Bus",
        "id: net-canfd-front\n    name: Front CAN-FD Bus Rev2",
    );
    write_base_project(
        head_dir.path(),
        2,
        VALID_NODES,
        &modified_net,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );
    write_base_project(
        base_dir.path(),
        2,
        VALID_NODES,
        VALID_NETWORKS,
        "pdus: []\nframes: []\n",
        "function_allocations: []\ninterface_routes: []\n",
    );
    let net_diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    assert!(
        net_diff
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-adas"),
        "expected team-adas impacted by modifying net-canfd-front, got {:?}",
        net_diff.impacted_teams
    );
    assert!(
        net_diff
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-diag"),
        "expected team-diag impacted by modifying net-canfd-front, got {:?}",
        net_diff.impacted_teams
    );

    // 3) Modifying an explicit DiagnosticRoute must notify an intermediate gateway Node's owning team
    //    even when the gateway Node is owned by a different team than the traversed links.
    let gw_owned_nodes = r#"nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-diag
    ports: [{id: eth0, technology: ethernet, max_bandwidth_mbps: 100}]
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-gw
    name: Powertrain-Owned Gateway
    kind: ecu
    domain: domain-powertrain
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 100}
      - {id: can0, technology: can_fd, max_bandwidth_mbps: 5}
    diagnostics:
      role: gateway
      doip: {logical_address: 0x0100}
  - id: node-radar
    name: Radar
    kind: sensor
    domain: domain-adas
    ports: [{id: can0, technology: can_fd, max_bandwidth_mbps: 5}]
    diagnostics:
      role: node
      cantp: {physical_request_id: 0x710, response_id: 0x718}
"#;
    let gw_owned_nets = r#"networks:
  - {id: net-eth, name: Eth, technology: ethernet, topology: switched, max_bandwidth_mbps: 1000, domain: domain-platform}
  - {id: net-can, name: CAN, technology: can_fd, can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}, topology: bus, max_bandwidth_mbps: 5, domain: domain-platform}
links:
  - {id: link-t-gw, name: T GW, from_node: node-tester, from_port: eth0, to_node: node-gw, to_port: eth0, network: net-eth, max_bandwidth_mbps: 100, domain: domain-platform}
  - {id: link-gw-can, name: GW CAN, from_node: node-gw, from_port: can0, network: net-can, domain: domain-platform}
  - {id: link-r-can, name: Radar CAN, from_node: node-radar, from_port: can0, network: net-can, domain: domain-adas}
"#;
    write_base_project(
        base_dir.path(),
        2,
        gw_owned_nodes,
        gw_owned_nets,
        "pdus: []\nframes: []\n",
        r#"function_allocations: []
interface_routes: []
diagnostic_routes:
  - id: droute-radar
    tester: node-tester
    target: node-radar
    path: [link-t-gw, link-gw-can, link-r-can]
"#,
    );
    write_base_project(
        head_dir.path(),
        2,
        gw_owned_nodes,
        gw_owned_nets,
        "pdus: []\nframes: []\n",
        r#"function_allocations: []
interface_routes: []
diagnostic_routes:
  - id: droute-radar
    tester: node-tester
    target: node-radar
    path: [link-t-gw, net-can]
"#,
    );
    let route_diff = diff_directories(base_dir.path(), head_dir.path()).unwrap();
    assert!(
        route_diff
            .impacted_teams
            .iter()
            .any(|t| t.team.team_id == "team-powertrain"),
        "expected intermediate gateway owner team-powertrain to be impacted by DiagnosticRoute change, got {:?}",
        route_diff.impacted_teams
    );
}
