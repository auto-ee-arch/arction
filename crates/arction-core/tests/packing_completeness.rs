use arction_core::{
    build_pages_bundle, check_project, diff_directories, generate_schemas, render_diff_markdown,
    ChangeKind, CheckStatus, EntityKind, EntityLayer, ImpactCategory, Severity,
};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

/// Build a multi-segment project with:
/// - `if-can-opaque`: cross-Node Signal (node-sensor -> node-zcu on net-canfd)
/// - `if-can-structured`: cross-Node Signal with 2 DataElements (node-sensor -> node-zcu on net-canfd)
/// - `if-gateway-signal`: cross-Node Signal crossing CAN-FD + Ethernet gateway (node-sensor -> node-zcu -> node-ccu)
/// - `if-eth-service`: cross-Node Service on Ethernet (node-zcu -> node-ccu)
/// - `if-intra-signal`: intra-Node Signal on node-ccu (must NEVER be flagged)
/// - `if-intra-service`: intra-Node Service on node-ccu (must NEVER be flagged)
fn write_packing_fixture(root: &Path, schema_version: u32, rules_yaml: &str, include_data_elements: bool) {
    let manifest = format!(
        "schema_version: {schema_version}\nproject:\n  id: packing-demo\n  name: Packing Demo\n{rules_yaml}"
    );
    write_file(root, "arction.yaml", &manifest);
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

    let data_elements_block = if include_data_elements {
        r#"
    data_elements:
      - id: de-speed
        name: Vehicle Speed
        type: uint
        length_bits: 16
      - id: de-valid
        name: Speed Valid
        type: bool
        length_bits: 1
"#
    } else {
        ""
    };

    write_file(
        root,
        "logical/core.yaml",
        &format!(
            r#"
functions:
  - id: fn-sensor
    name: Front Sensor
    domain: domain-adas
  - id: fn-zcu
    name: Front ZCU Gateway
    domain: domain-body
  - id: fn-ccu-a
    name: CCU Fusion
    domain: domain-platform
  - id: fn-ccu-b
    name: CCU Planner
    domain: domain-platform
interfaces:
  - id: if-can-opaque
    name: Raw Sensor Signal
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu]
    payload_bytes: 8
    rate_hz: 50
  - id: if-can-structured
    name: Structured Speed Signal
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu]
    payload_bytes: 8
    rate_hz: 50{data_elements_block}
  - id: if-gateway-signal
    name: Gateway Radar Track
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-ccu-a]
    payload_bytes: 8
    rate_hz: 100
    vlan_id: 10
  - id: if-eth-service
    name: Zonal Body Service
    kind: service
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-ccu-a]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
  - id: if-intra-signal
    name: Intra CCU Signal
    kind: signal
    domain: domain-platform
    producer: fn-ccu-a
    consumers: [fn-ccu-b]
    payload_bytes: 8
    rate_hz: 100
  - id: if-intra-service
    name: Intra CCU Service
    kind: service
    domain: domain-platform
    producer: fn-ccu-a
    consumers: [fn-ccu-b]
    avg_mbps: 5.0
    peak_mbps: 10.0
"#
        ),
    );

    let subnet_part = if schema_version >= 2 {
        ", subnet: 10.10.0.0/24"
    } else {
        ""
    };
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-sensor
    name: Front Sensor
    kind: sensor
    domain: domain-adas
  - id: node-zcu
    name: Front ZCU
    kind: ecu
    domain: domain-body
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet:
          vlan_network: net-eth
          tagged_vlans: [10]
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000
        ethernet:
          vlan_network: net-eth
          tagged_vlans: [10]
"#,
    );
    write_file(
        root,
        "physical/networks/nets.yaml",
        &format!(
            r#"
networks:
  - id: net-canfd
    name: Front CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {{id: 10, name: Main{subnet_part}}}
links:
  - id: link-sensor-can
    name: Sensor CAN
    from_node: node-sensor
    network: net-canfd
    domain: domain-platform
  - id: link-zcu-can
    name: ZCU CAN
    from_node: node-zcu
    network: net-canfd
    domain: domain-platform
  - id: link-zcu-ccu-eth
    name: ZCU to CCU Eth
    from_node: node-zcu
    from_port: eth0
    to_node: node-ccu
    to_port: eth0
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#
        ),
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-sensor
    function: fn-sensor
    node: node-sensor
    domain: domain-adas
  - id: alloc-zcu
    function: fn-zcu
    node: node-zcu
    domain: domain-body
  - id: alloc-ccu-a
    function: fn-ccu-a
    node: node-ccu
    domain: domain-platform
  - id: alloc-ccu-b
    function: fn-ccu-b
    node: node-ccu
    domain: domain-platform
"#,
    );
}

fn write_full_v2_packing(root: &Path) {
    write_file(
        root,
        "communication/packing.yaml",
        r#"
pdus:
  - id: pdu-can-opaque
    name: Raw Sensor PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - interface: if-can-opaque
        start_bit: 0
        byte_order: little_endian
  - id: pdu-can-structured
    name: Structured Speed PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - element: de-speed
        start_bit: 0
        byte_order: little_endian
      - element: de-valid
        start_bit: 16
        byte_order: little_endian
  - id: pdu-gateway
    name: Gateway Radar PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - interface: if-gateway-signal
        start_bit: 0
        byte_order: little_endian
frames:
  - id: frame-can-opaque
    name: Raw Sensor Frame
    network: net-canfd
    pdu: pdu-can-opaque
    length_bytes: 8
    can_id: 0x110
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-sensor
  - id: frame-can-structured
    name: Structured Speed Frame
    network: net-canfd
    pdu: pdu-can-structured
    length_bytes: 8
    can_id: 0x111
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-sensor
  - id: frame-gateway-can
    name: Gateway Radar Frame
    network: net-canfd
    pdu: pdu-gateway
    length_bytes: 8
    can_id: 0x112
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 10
    transmitter: node-sensor
socket_connections:
  - id: sock-gateway-eth
    name: Gateway Radar UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-gateway]
    provider:
      node: node-zcu
      ip: 10.10.0.20
      l4_port: dynamic
    consumers:
      - node: node-ccu
        ip: 10.10.0.10
        l4_port: 5000
service_bindings:
  - id: sb-eth-service
    name: Zonal Body SOME/IP
    interface: if-eth-service
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider:
      node: node-zcu
      ip: 10.10.0.20
      l4_port: 30500
      l4_protocol: udp
    consumers:
      - node: node-ccu
        ip: 10.10.0.10
        l4_port: dynamic
        l4_protocol: udp
        major_version: 1
    someip:
      service_id: 0x2001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
      methods:
        - id: 0x0001
          name: GetState
          kind: request_response
"#,
    );
}

#[test]
fn v2_unpacked_interface_defaults_to_error_excludes_intra_node_and_is_configurable() {
    let dir = TempDir::new().unwrap();
    write_packing_fixture(dir.path(), 2, "", true);

    // 1. Default v2: all 4 cross-Node Interfaces fail with unpacked_interface Error; intra-Node excluded
    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    let unpacked: Vec<_> = report
        .problems
        .iter()
        .filter(|p| p.code == "unpacked_interface")
        .collect();
    assert_eq!(
        unpacked.len(),
        4,
        "expected 4 unpacked cross-Node interfaces, got: {unpacked:#?}"
    );
    assert!(unpacked.iter().all(|p| p.severity == Severity::Error));
    let ids: Vec<_> = unpacked
        .iter()
        .filter_map(|p| p.entity_id.as_deref())
        .collect();
    assert!(ids.contains(&"if-can-opaque"));
    assert!(ids.contains(&"if-can-structured"));
    assert!(ids.contains(&"if-gateway-signal"));
    assert!(ids.contains(&"if-eth-service"));
    assert!(!ids.contains(&"if-intra-signal"));
    assert!(!ids.contains(&"if-intra-service"));

    // 2. Partial packing: PDU mapped and CAN-FD Frame present for gateway signal,
    //    but missing SocketConnection on Ethernet segment -> STILL unpacked_interface Error!
    write_file(
        dir.path(),
        "communication/packing.yaml",
        r#"
pdus:
  - id: pdu-gateway
    name: Gateway Radar PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - interface: if-gateway-signal
        start_bit: 0
        byte_order: little_endian
frames:
  - id: frame-gateway-can
    name: Gateway Radar Frame
    network: net-canfd
    pdu: pdu-gateway
    length_bytes: 8
    can_id: 0x112
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 10
    transmitter: node-sensor
"#,
    );
    let partial_report = check_project(dir.path());
    let gw_problem = partial_report
        .problems
        .iter()
        .find(|p| p.code == "unpacked_interface" && p.entity_id.as_deref() == Some("if-gateway-signal"))
        .expect("gateway signal missing SocketConnection must still trigger unpacked_interface");
    assert_eq!(gw_problem.severity, Severity::Error);
    assert!(
        gw_problem.message.contains("SocketConnection"),
        "expected SocketConnection reason in message: {}",
        gw_problem.message
    );

    // 3. Configurable severity: warning
    write_packing_fixture(dir.path(), 2, "rules:\n  unpacked_interface: warning\n", false);
    fs::remove_file(dir.path().join("communication/packing.yaml")).ok();
    let warn_report = check_project(dir.path());
    assert_eq!(warn_report.status, CheckStatus::Warning);
    assert_eq!(warn_report.summary.errors, 0);
    let warn_unpacked: Vec<_> = warn_report
        .problems
        .iter()
        .filter(|p| p.code == "unpacked_interface")
        .collect();
    assert_eq!(warn_unpacked.len(), 4);
    assert!(warn_unpacked.iter().all(|p| p.severity == Severity::Warning));

    // 4. Configurable severity: off — Problems clear, but bundle still tracks unpacked_interfaces for Setup Guide!
    write_packing_fixture(dir.path(), 2, "rules:\n  unpacked_interface: off\n", false);
    let off_report = check_project(dir.path());
    assert_eq!(off_report.status, CheckStatus::Ok, "problems: {:#?}", off_report.problems);
    assert!(!off_report.problems.iter().any(|p| p.code == "unpacked_interface"));
    let bundle = build_pages_bundle(dir.path()).expect("build bundle");
    let bundle_unpacked = bundle
        .unpacked_interfaces
        .as_ref()
        .expect("v2 bundle exposes unpacked_interfaces");
    assert_eq!(bundle_unpacked.len(), 4);

    // 5. Fully packed under default v2 (no rules override): 0 errors, 0 unpacked_interfaces!
    write_packing_fixture(dir.path(), 2, "", true);
    write_full_v2_packing(dir.path());
    let packed_report = check_project(dir.path());
    assert_eq!(
        packed_report.status,
        CheckStatus::Ok,
        "fully packed v2 project should have 0 problems: {:#?}",
        packed_report.problems
    );
    let packed_bundle = build_pages_bundle(dir.path()).expect("build packed bundle");
    assert_eq!(packed_bundle.unpacked_interfaces.as_deref(), Some(&[][..]));

    // 6. Exported arction.schema.json includes unpacked_interface under rules
    let schemas = generate_schemas();
    let arction_schema = schemas
        .iter()
        .find(|s| s.filename == "arction.schema.json")
        .expect("arction.schema.json");
    assert!(
        arction_schema.schema["properties"]["rules"]["properties"]["unpacked_interface"].is_object(),
        "arction.schema.json must include rules.unpacked_interface"
    );
}

#[test]
fn v1_projects_never_emit_unpacked_interface() {
    let dir = TempDir::new().unwrap();
    write_packing_fixture(dir.path(), 1, "", false);

    let report = check_project(dir.path());
    assert_eq!(
        report.status,
        CheckStatus::Ok,
        "v1 project must remain unaffected: {:#?}",
        report.problems
    );
    assert!(!report.problems.iter().any(|p| p.code == "unpacked_interface"));
    let bundle = build_pages_bundle(dir.path()).expect("build v1 bundle");
    assert!(
        bundle.unpacked_interfaces.is_none(),
        "v1 bundle must not include v2 unpacked_interfaces"
    );
}

fn write_lin_and_dds_additions(root: &Path, include_v2_comm: bool) {
    // Append LIN actuator + DDS service to logical/physical/allocations
    let logical_path = root.join("logical/core.yaml");
    let logical = fs::read_to_string(&logical_path).unwrap()
        .replace(
            "interfaces:\n",
            "  - id: fn-lin-slave\n    name: LIN Actuator\n    domain: domain-body\ninterfaces:\n",
        )
        + r#"  - id: if-lin-cmd
    name: LIN Actuator Command
    kind: signal
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-lin-slave]
    payload_bytes: 2
    rate_hz: 20
  - id: if-dds-telemetry
    name: Zonal Telemetry DDS
    kind: service
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-ccu-a]
    avg_mbps: 1.5
    peak_mbps: 3.0
    vlan_id: 10
"#;
    fs::write(&logical_path, logical).unwrap();

    let nodes_path = root.join("physical/nodes/nodes.yaml");
    let nodes = fs::read_to_string(&nodes_path).unwrap()
        + r#"  - id: node-lin-slave
    name: LIN Actuator Node
    kind: actuator
    domain: domain-body
"#;
    fs::write(&nodes_path, nodes).unwrap();

    let nets_path = root.join("physical/networks/nets.yaml");
    let nets = fs::read_to_string(&nets_path).unwrap()
        .replace(
            "links:\n",
            "  - id: net-lin\n    name: Body LIN Bus\n    technology: lin\n    max_bandwidth_mbps: 0.0192\n    domain: domain-body\nlinks:\n",
        )
        + r#"  - id: link-zcu-lin
    name: ZCU LIN Master
    from_node: node-zcu
    network: net-lin
    domain: domain-body
  - id: link-slave-lin
    name: Slave LIN
    from_node: node-lin-slave
    network: net-lin
    domain: domain-body
"#;
    fs::write(&nets_path, nets).unwrap();

    let alloc_path = root.join("allocations/alloc.yaml");
    let alloc = fs::read_to_string(&alloc_path).unwrap()
        + r#"  - id: alloc-lin-slave
    function: fn-lin-slave
    node: node-lin-slave
    domain: domain-body
"#;
    fs::write(&alloc_path, alloc).unwrap();

    if include_v2_comm {
        write_file(
            root,
            "communication/lin_and_dds.yaml",
            r#"
pdus:
  - id: pdu-lin-cmd
    name: LIN Command PDU
    length_kind: fixed
    length_bytes: 2
    mappings:
      - interface: if-lin-cmd
        start_bit: 0
        byte_order: little_endian
frames:
  - id: frame-lin-cmd
    name: LIN Command Frame
    network: net-lin
    pdu: pdu-lin-cmd
    frame_id: 16
    length_bytes: 2
    publisher: node-zcu
schedule_tables:
  - id: schedule-lin
    name: Body LIN Schedule
    network: net-lin
    slots:
      - frame: frame-lin-cmd
        delay_ms: 10
service_bindings:
  - id: sb-dds-telemetry
    name: Zonal Telemetry DDS Binding
    interface: if-dds-telemetry
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider:
      node: node-zcu
      ip: 10.10.0.20
      l4_port: 7400
      l4_protocol: udp
    consumers:
      - node: node-ccu
        ip: 10.10.0.10
        l4_port: dynamic
        l4_protocol: udp
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/ZonalTelemetry
          type_name: ZonalTelemetryMsg
          qos:
            reliability: reliable
            durability: transient_local
            history: keep_last
            depth: 10
            deadline_ms: 50
          readers:
            - node: node-ccu
              qos:
                reliability: reliable
                durability: volatile
                deadline_ms: 100
"#,
        );
    }
}

#[test]
fn v1_to_v2_cross_schema_diff_reports_new_communication_entities_as_additions_without_error() {
    let base_dir = TempDir::new().unwrap();
    let head_dir = TempDir::new().unwrap();

    write_packing_fixture(base_dir.path(), 1, "", false);
    write_lin_and_dds_additions(base_dir.path(), false);

    write_packing_fixture(head_dir.path(), 2, "", true);
    write_full_v2_packing(head_dir.path());
    write_lin_and_dds_additions(head_dir.path(), true);

    let report = diff_directories(base_dir.path(), head_dir.path())
        .expect("v1 -> v2 diff must succeed without error");
    assert_eq!(report.base_status, CheckStatus::Ok);
    assert_eq!(report.head_status, CheckStatus::Ok);

    let added_entities: Vec<(EntityKind, &str, Option<&str>)> = report
        .entities
        .iter()
        .filter(|e| e.change == ChangeKind::Added)
        .map(|e| (e.kind, e.id.as_str(), e.head_owner.as_deref()))
        .collect();

    assert!(
        added_entities.contains(&(EntityKind::Pdu, "pdu-can-structured", Some("team-adas"))),
        "missing added PDU with inherited owner: {added_entities:#?}"
    );
    assert!(
        added_entities.contains(&(EntityKind::Frame, "frame-can-opaque", Some("team-platform"))),
        "missing added CAN Frame with inherited Network owner: {added_entities:#?}"
    );
    assert!(
        added_entities.contains(&(EntityKind::Frame, "frame-lin-cmd", Some("team-body"))),
        "missing added LIN Frame: {added_entities:#?}"
    );
    assert!(
        added_entities.contains(&(EntityKind::ScheduleTable, "schedule-lin", Some("team-body"))),
        "missing added ScheduleTable: {added_entities:#?}"
    );
    assert!(
        added_entities.contains(&(
            EntityKind::SocketConnection,
            "sock-gateway-eth",
            Some("team-platform")
        )),
        "missing added SocketConnection: {added_entities:#?}"
    );
    assert!(
        added_entities.contains(&(EntityKind::ServiceBinding, "sb-eth-service", Some("team-body"))),
        "missing added SOME/IP ServiceBinding: {added_entities:#?}"
    );
    assert!(
        added_entities.contains(&(
            EntityKind::ServiceBinding,
            "sb-dds-telemetry",
            Some("team-body")
        )),
        "missing added DDS ServiceBinding: {added_entities:#?}"
    );

    // Every added communication entity belongs to EntityLayer::Communication
    for e in report.entities.iter().filter(|e| {
        matches!(
            e.kind,
            EntityKind::Pdu
                | EntityKind::Frame
                | EntityKind::ScheduleTable
                | EntityKind::SocketConnection
                | EntityKind::ServiceBinding
        )
    }) {
        assert_eq!(e.layer, EntityLayer::Communication);
    }

    // DataElements added on if-can-structured show up as structured field changes
    let iface_diff = report
        .entities
        .iter()
        .find(|e| e.kind == EntityKind::Interface && e.id == "if-can-structured")
        .expect("if-can-structured must report added DataElements");
    assert_eq!(iface_diff.change, ChangeKind::Modified);
    assert!(
        iface_diff
            .field_changes
            .iter()
            .any(|fc| fc.field == "data_elements[de-speed]" && fc.before.is_null()),
        "expected data_elements[de-speed] addition: {:#?}",
        iface_diff.field_changes
    );

    // Untouched v1 entities produce no spurious diff entries
    assert!(
        !report
            .entities
            .iter()
            .any(|e| matches!(e.id.as_str(), "fn-sensor" | "if-intra-signal" | "if-intra-service")),
        "untouched v1 entities must not appear in v1 -> v2 diff: {:#?}",
        report.entities
    );

    // Markdown output covers all new communication entity kinds
    let md = render_diff_markdown(&report);
    for expected in [
        "| Communication | PDU | `pdu-can-structured` | added |",
        "| Communication | Frame | `frame-can-opaque` | added |",
        "| Communication | ScheduleTable | `schedule-lin` | added |",
        "| Communication | SocketConnection | `sock-gateway-eth` | added |",
        "| Communication | ServiceBinding | `sb-eth-service` | added |",
    ] {
        assert!(md.contains(expected), "missing '{expected}' in markdown:\n{md}");
    }
}

#[test]
fn v2_semantic_diff_tracks_all_communication_entity_field_modifications() {
    let base_dir = TempDir::new().unwrap();
    let head_dir = TempDir::new().unwrap();

    for dir in [base_dir.path(), head_dir.path()] {
        write_packing_fixture(dir, 2, "", true);
        write_full_v2_packing(dir);
        write_lin_and_dds_additions(dir, true);
    }

    // 1. Modify DataElement length_bits on if-can-structured
    let logical_path = head_dir.path().join("logical/core.yaml");
    let logical = fs::read_to_string(&logical_path)
        .unwrap()
        .replace("length_bits: 16", "length_bits: 24");
    fs::write(&logical_path, logical).unwrap();

    // 2. Modify SignalMapping start_bit on pdu-can-structured, Frame CAN ID, SocketConnection consumer port, SOME/IP service_id & major_version
    let packing_path = head_dir.path().join("communication/packing.yaml");
    let packing = fs::read_to_string(&packing_path)
        .unwrap()
        .replace("      - element: de-valid\n        start_bit: 16", "      - element: de-valid\n        start_bit: 24")
        .replace("can_id: 0x110", "can_id: 0x120")
        .replace("l4_port: 5000", "l4_port: 5099")
        .replace("service_id: 0x2001", "service_id: 0x2002")
        .replace("major_version: 1", "major_version: 2");
    fs::write(&packing_path, packing).unwrap();

    // 3. Modify ScheduleTable slot delay and DDS QoS deadline
    let lin_dds_path = head_dir.path().join("communication/lin_and_dds.yaml");
    let lin_dds = fs::read_to_string(&lin_dds_path)
        .unwrap()
        .replace("delay_ms: 10", "delay_ms: 15")
        .replace("deadline_ms: 50", "deadline_ms: 80");
    fs::write(&lin_dds_path, lin_dds).unwrap();

    let report = diff_directories(base_dir.path(), head_dir.path()).expect("v2 diff succeeds");
    assert_eq!(report.base_status, CheckStatus::Ok);
    assert_eq!(report.head_status, CheckStatus::Ok);

    let find_fc = |kind: EntityKind, id: &str, field: &str| {
        report
            .entities
            .iter()
            .find(|e| e.kind == kind && e.id == id)
            .and_then(|e| e.field_changes.iter().find(|fc| fc.field == field))
            .cloned()
    };

    assert_eq!(
        find_fc(
            EntityKind::Interface,
            "if-can-structured",
            "data_elements[de-speed].length_bits"
        )
        .map(|fc| (fc.before, fc.after)),
        Some((serde_json::json!(16), serde_json::json!(24)))
    );
    assert_eq!(
        find_fc(
            EntityKind::Pdu,
            "pdu-can-structured",
            "mappings[de-valid].start_bit"
        )
        .map(|fc| (fc.before, fc.after)),
        Some((serde_json::json!(16), serde_json::json!(24)))
    );
    assert_eq!(
        find_fc(EntityKind::Frame, "frame-can-opaque", "can_id").map(|fc| (fc.before, fc.after)),
        Some((serde_json::json!(0x110), serde_json::json!(0x120)))
    );
    assert!(
        report
            .entities
            .iter()
            .any(|e| e.kind == EntityKind::ScheduleTable && e.id == "schedule-lin" && e.change == ChangeKind::Modified),
        "expected schedule-lin modification: {:#?}",
        report.entities
    );
    assert_eq!(
        find_fc(
            EntityKind::SocketConnection,
            "sock-gateway-eth",
            "consumers[node-ccu].l4_port"
        )
        .map(|fc| (fc.before, fc.after)),
        Some((serde_json::json!(5000), serde_json::json!(5099)))
    );
    assert_eq!(
        find_fc(
            EntityKind::ServiceBinding,
            "sb-eth-service",
            "someip.service_id"
        )
        .map(|fc| (fc.before, fc.after)),
        Some((serde_json::json!(0x2001), serde_json::json!(0x2002)))
    );
    assert_eq!(
        find_fc(
            EntityKind::ServiceBinding,
            "sb-dds-telemetry",
            "dds.topics[Vehicle/ZonalTelemetry].qos.deadline_ms"
        )
        .map(|fc| (fc.before, fc.after)),
        Some((serde_json::json!(50.0), serde_json::json!(80.0)))
    );
}

#[test]
fn impact_analysis_marks_consumer_teams_with_explicit_causal_reasons_for_communication_changes() {
    let make_pair = || {
        let base_dir = TempDir::new().unwrap();
        let head_dir = TempDir::new().unwrap();
        for dir in [base_dir.path(), head_dir.path()] {
            write_packing_fixture(dir, 2, "", true);
            write_full_v2_packing(dir);
            write_lin_and_dds_additions(dir, true);
        }
        (base_dir, head_dir)
    };

    // 1. Frame ID change (frame-can-opaque owned by team-platform -> impacts consumer fn-zcu owned by team-body)
    {
        let (base_dir, head_dir) = make_pair();
        let p = head_dir.path().join("communication/packing.yaml");
        fs::write(&p, fs::read_to_string(&p).unwrap().replace("can_id: 0x110", "can_id: 0x120")).unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let body = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-body")
            .expect("team-body must be an Impacted Team on Frame ID change");
        assert!(
            body.reasons.iter().any(|r| {
                r.category == ImpactCategory::Communication
                    && r.via_entity_id == "frame-can-opaque"
                    && r.affected_entity_id == "fn-zcu"
                    && r.reason.contains("Frame ID")
                    && r.reason.contains("if-can-opaque")
            }),
            "expected explicit Frame ID causal reason for team-body: {:#?}",
            body.reasons
        );
    }

    // 2. SignalMapping bit offset change (pdu-can-structured owned by team-adas -> impacts consumer fn-zcu owned by team-body)
    {
        let (base_dir, head_dir) = make_pair();
        let p = head_dir.path().join("communication/packing.yaml");
        fs::write(
            &p,
            fs::read_to_string(&p).unwrap().replace(
                "      - element: de-valid\n        start_bit: 16",
                "      - element: de-valid\n        start_bit: 24",
            ),
        )
        .unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let body = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-body")
            .expect("team-body must be an Impacted Team on SignalMapping bit offset change");
        assert!(
            body.reasons.iter().any(|r| {
                r.category == ImpactCategory::Communication
                    && r.via_entity_id == "pdu-can-structured"
                    && r.affected_entity_id == "fn-zcu"
                    && r.reason.contains("bit offset")
                    && r.reason.contains("de-valid")
                    && r.reason.contains("if-can-structured")
            }),
            "expected explicit SignalMapping bit offset causal reason for team-body: {:#?}",
            body.reasons
        );
    }

    // 3. SocketConnection endpoint and VLAN change (sock-gateway-eth owned by team-body override -> impacts consumer fn-ccu-a owned by team-platform)
    {
        let (base_dir, head_dir) = make_pair();
        for dir in [base_dir.path(), head_dir.path()] {
            let p = dir.join("communication/packing.yaml");
            fs::write(
                &p,
                fs::read_to_string(&p).unwrap().replace(
                    "  - id: sock-gateway-eth\n",
                    "  - id: sock-gateway-eth\n    owner: team-body\n",
                ),
            )
            .unwrap();
            // Add VLAN 20 to net-eth and ports so VLAN change validates cleanly
            let net_p = dir.join("physical/networks/nets.yaml");
            fs::write(
                &net_p,
                fs::read_to_string(&net_p).unwrap().replace(
                    "- {id: 10, name: Main, subnet: 10.10.0.0/24}",
                    "- {id: 10, name: Main, subnet: 10.10.0.0/24}\n        - {id: 20, name: Alt, subnet: 10.20.0.0/24}",
                ),
            )
            .unwrap();
            let node_p = dir.join("physical/nodes/nodes.yaml");
            fs::write(
                &node_p,
                fs::read_to_string(&node_p)
                    .unwrap()
                    .replace("tagged_vlans: [10]", "tagged_vlans: [10, 20]"),
            )
            .unwrap();
        }
        let p = head_dir.path().join("communication/packing.yaml");
        fs::write(
            &p,
            fs::read_to_string(&p)
                .unwrap()
                .replace("    vlan_id: 10\n    pdus: [pdu-gateway]", "    vlan_id: 20\n    pdus: [pdu-gateway]")
                .replace("      node: node-zcu\n      ip: 10.10.0.20\n      l4_port: dynamic", "      node: node-zcu\n      ip: 10.20.0.20\n      l4_port: dynamic")
                .replace("      - node: node-ccu\n        ip: 10.10.0.10\n        l4_port: 5000", "      - node: node-ccu\n        ip: 10.20.0.10\n        l4_port: 5099"),
        )
        .unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let platform = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-platform")
            .expect("team-platform must be an Impacted Team on SocketConnection endpoint/VLAN change");
        assert!(
            platform.reasons.iter().any(|r| {
                r.category == ImpactCategory::Communication
                    && r.via_entity_id == "sock-gateway-eth"
                    && r.affected_entity_id == "fn-ccu-a"
                    && r.reason.contains("VLAN")
                    && r.reason.contains("endpoint")
                    && r.reason.contains("if-gateway-signal")
            }),
            "expected explicit SocketConnection endpoint/VLAN causal reason: {:#?}",
            platform.reasons
        );
    }

    // 4. ServiceBinding SOME/IP ID & version change (sb-eth-service owned by team-body -> impacts consumer fn-ccu-a owned by team-platform)
    {
        let (base_dir, head_dir) = make_pair();
        let p = head_dir.path().join("communication/packing.yaml");
        fs::write(
            &p,
            fs::read_to_string(&p)
                .unwrap()
                .replace("service_id: 0x2001", "service_id: 0x2002")
                .replace("major_version: 1", "major_version: 2"),
        )
        .unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let platform = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-platform")
            .expect("team-platform must be an Impacted Team on SOME/IP ID/version change");
        assert!(
            platform.reasons.iter().any(|r| {
                r.category == ImpactCategory::Communication
                    && r.via_entity_id == "sb-eth-service"
                    && r.affected_entity_id == "fn-ccu-a"
                    && r.reason.contains("ID")
                    && r.reason.contains("version")
                    && r.reason.contains("if-eth-service")
            }),
            "expected explicit SOME/IP ID/version causal reason: {:#?}",
            platform.reasons
        );
    }

    // 5. ServiceBinding DDS QoS change (sb-dds-telemetry owned by team-body -> impacts consumer fn-ccu-a owned by team-platform)
    {
        let (base_dir, head_dir) = make_pair();
        let p = head_dir.path().join("communication/lin_and_dds.yaml");
        fs::write(
            &p,
            fs::read_to_string(&p)
                .unwrap()
                .replace("deadline_ms: 50", "deadline_ms: 80"),
        )
        .unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let platform = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-platform")
            .expect("team-platform must be an Impacted Team on DDS QoS change");
        assert!(
            platform.reasons.iter().any(|r| {
                r.category == ImpactCategory::Communication
                    && r.via_entity_id == "sb-dds-telemetry"
                    && r.affected_entity_id == "fn-ccu-a"
                    && r.reason.contains("QoS")
                    && r.reason.contains("if-dds-telemetry")
            }),
            "expected explicit DDS QoS causal reason: {:#?}",
            platform.reasons
        );
    }
}

#[test]
fn socket_connection_cannot_bridge_across_can_bus_between_ethernet_segments() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 2\nproject:\n  id: eth-can-eth\n  name: Eth Can Eth\n",
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - {id: team-a, name: Team A, github_team: "@org/a"}
domains:
  - {id: dom-a, name: Dom A, default_owner: team-a}
"#,
    );
    write_file(
        root,
        "logical/core.yaml",
        r#"
functions:
  - {id: fn-a, name: Fn A, domain: dom-a}
  - {id: fn-b, name: Fn B, domain: dom-a}
interfaces:
  - id: if-bridged
    name: Bridged Signal
    kind: signal
    domain: dom-a
    producer: fn-a
    consumers: [fn-b]
    payload_bytes: 8
    rate_hz: 50
    vlan_id: 10
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: dom-a
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-1, tagged_vlans: [10]}}
  - id: node-gw1
    name: GW 1
    kind: ecu
    domain: dom-a
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-1, tagged_vlans: [10]}}
  - id: node-gw2
    name: GW 2
    kind: ecu
    domain: dom-a
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-2, tagged_vlans: [10]}}
  - id: node-b
    name: Node B
    kind: ecu
    domain: dom-a
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-2, tagged_vlans: [10]}}
"#,
    );
    write_file(
        root,
        "physical/networks/nets.yaml",
        r#"
networks:
  - id: net-eth-1
    name: Eth 1
    technology: ethernet
    max_bandwidth_mbps: 1000
    domain: dom-a
    ethernet:
      vlans: [{id: 10, name: V10, subnet: 10.10.0.0/24}]
  - id: net-can
    name: CAN Bridge
    technology: can_fd
    max_bandwidth_mbps: 5
    domain: dom-a
  - id: net-eth-2
    name: Eth 2
    technology: ethernet
    max_bandwidth_mbps: 1000
    domain: dom-a
    ethernet:
      vlans: [{id: 10, name: V10, subnet: 10.20.0.0/24}]
links:
  - {id: link-eth1, name: Eth1, from_node: node-a, from_port: eth0, to_node: node-gw1, to_port: eth0, max_bandwidth_mbps: 1000, domain: dom-a}
  - {id: link-gw1-can, name: GW1 CAN, from_node: node-gw1, network: net-can, domain: dom-a}
  - {id: link-gw2-can, name: GW2 CAN, from_node: node-gw2, network: net-can, domain: dom-a}
  - {id: link-eth2, name: Eth2, from_node: node-gw2, from_port: eth0, to_node: node-b, to_port: eth0, max_bandwidth_mbps: 1000, domain: dom-a}
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - {id: alloc-a, function: fn-a, node: node-a, domain: dom-a}
  - {id: alloc-b, function: fn-b, node: node-b, domain: dom-a}
"#,
    );
    write_file(
        root,
        "communication/comm.yaml",
        r#"
pdus:
  - id: pdu-bridged
    name: Bridged PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - {interface: if-bridged, start_bit: 0, byte_order: little_endian}
frames:
  - id: frame-bridged-can
    name: Bridged CAN Frame
    network: net-can
    pdu: pdu-bridged
    length_bytes: 8
    can_id: 0x100
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-gw1
socket_connections:
  - id: sock-bridged
    name: Invalid Cross-CAN Socket
    protocol: udp
    vlan_id: 10
    pdus: [pdu-bridged]
    provider: {node: node-a, ip: 10.10.0.10, l4_port: dynamic}
    consumers:
      - {node: node-b, ip: 10.20.0.10, l4_port: 5000}
"#,
    );

    let report = check_project(root);
    let unpacked = report
        .problems
        .iter()
        .find(|p| p.code == "unpacked_interface" && p.entity_id.as_deref() == Some("if-bridged"))
        .expect("a single SocketConnection must not bridge across a CAN bus between Ethernet segments");
    assert_eq!(unpacked.severity, Severity::Error);
    assert!(unpacked.message.contains("link-eth1"), "{}", unpacked.message);
    assert!(unpacked.message.contains("link-eth2"), "{}", unpacked.message);
}

#[test]
fn socket_connection_anchored_on_non_ethernet_node_does_not_cover_ethernet_segment() {
    let dir = TempDir::new().unwrap();
    write_packing_fixture(dir.path(), 2, "", true);
    write_full_v2_packing(dir.path());
    // Replace sock-gateway-eth provider from node-zcu (Ethernet gateway) to node-sensor (CAN-only sensor)
    let comm_path = dir.path().join("communication/packing.yaml");
    let comm = fs::read_to_string(&comm_path)
        .unwrap()
        .replace(
            "    provider:\n      node: node-zcu\n      ip: 10.10.0.20\n      l4_port: dynamic",
            "    provider:\n      node: node-sensor\n      ip: 10.10.0.20\n      l4_port: dynamic",
        );
    fs::write(&comm_path, comm).unwrap();

    let report = check_project(dir.path());
    let unpacked = report
        .problems
        .iter()
        .find(|p| {
            p.code == "unpacked_interface" && p.entity_id.as_deref() == Some("if-gateway-signal")
        })
        .expect("SocketConnection anchored on CAN-only node-sensor must not cover Ethernet link-zcu-ccu-eth");
    assert_eq!(unpacked.severity, Severity::Error);
    assert!(
        unpacked.message.contains("link-zcu-ccu-eth"),
        "expected uncovered link-zcu-ccu-eth in message: {}",
        unpacked.message
    );
}

#[test]
fn socket_connection_scoped_to_one_ethernet_network_cannot_cover_foreign_ethernet_network() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 2\nproject:\n  id: two-eth-nets\n  name: Two Eth Nets\n",
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - {id: team-a, name: Team A, github_team: "@org/a"}
domains:
  - {id: dom-a, name: Dom A, default_owner: team-a}
"#,
    );
    write_file(
        root,
        "logical/core.yaml",
        r#"
functions:
  - {id: fn-a, name: Fn A, domain: dom-a}
  - {id: fn-b, name: Fn B, domain: dom-a}
interfaces:
  - id: if-two-eth
    name: Cross-Gateway Eth Signal
    kind: signal
    domain: dom-a
    producer: fn-a
    consumers: [fn-b]
    payload_bytes: 8
    rate_hz: 50
    vlan_id: 10
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: dom-a
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-1, tagged_vlans: [10]}}
  - id: node-gw
    name: IP Gateway
    kind: ecu
    domain: dom-a
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-1, tagged_vlans: [10]}}
      - {id: eth1, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-2, tagged_vlans: [10]}}
  - id: node-b
    name: Node B
    kind: ecu
    domain: dom-a
    ports:
      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth-2, tagged_vlans: [10]}}
"#,
    );
    write_file(
        root,
        "physical/networks/nets.yaml",
        r#"
networks:
  - id: net-eth-1
    name: Eth 1
    technology: ethernet
    max_bandwidth_mbps: 1000
    domain: dom-a
    ethernet:
      vlans: [{id: 10, name: V10, subnet: 10.10.0.0/24}]
  - id: net-eth-2
    name: Eth 2
    technology: ethernet
    max_bandwidth_mbps: 1000
    domain: dom-a
    ethernet:
      vlans: [{id: 10, name: V10, subnet: 10.20.0.0/24}]
links:
  - {id: link-eth1, name: Eth1, from_node: node-a, from_port: eth0, to_node: node-gw, to_port: eth0, max_bandwidth_mbps: 1000, domain: dom-a}
  - {id: link-eth2, name: Eth2, from_node: node-gw, from_port: eth1, to_node: node-b, to_port: eth0, max_bandwidth_mbps: 1000, domain: dom-a}
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - {id: alloc-a, function: fn-a, node: node-a, domain: dom-a}
  - {id: alloc-b, function: fn-b, node: node-b, domain: dom-a}
"#,
    );
    write_file(
        root,
        "communication/comm.yaml",
        r#"
pdus:
  - id: pdu-two-eth
    name: Two Eth PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - {interface: if-two-eth, start_bit: 0, byte_order: little_endian}
socket_connections:
  - id: sock-eth1-only
    name: Eth1 Scoped Socket
    protocol: udp
    network: net-eth-1
    vlan_id: 10
    pdus: [pdu-two-eth]
    provider: {node: node-a, ip: 10.10.0.10, l4_port: dynamic}
    consumers:
      - {node: node-b, ip: 10.10.0.20, l4_port: 5000}
"#,
    );

    let report = check_project(root);
    let unpacked = report
        .problems
        .iter()
        .find(|p| p.code == "unpacked_interface" && p.entity_id.as_deref() == Some("if-two-eth"))
        .expect("SocketConnection declaring network: net-eth-1 must not cover link-eth2 on net-eth-2");
    assert_eq!(unpacked.severity, Severity::Error);
    assert!(
        unpacked.message.contains("link-eth2"),
        "expected uncovered link-eth2 in message: {}",
        unpacked.message
    );
}

#[test]
fn impact_analysis_classifies_someip_member_properties_frame_id_and_schedule_table_slots_accurately() {
    let make_pair = || {
        let base_dir = TempDir::new().unwrap();
        let head_dir = TempDir::new().unwrap();
        for dir in [base_dir.path(), head_dir.path()] {
            write_packing_fixture(dir, 2, "", true);
            write_full_v2_packing(dir);
            write_lin_and_dds_additions(dir, true);
            // Add SOME/IP eventgroup with multicast_ip and method bandwidth so we can test non-ID edits
            let p = dir.join("communication/packing.yaml");
            let updated = fs::read_to_string(&p).unwrap().replace(
                "        - id: 0x0001\n          name: GetState\n          kind: request_response",
                "        - id: 0x0001\n          name: GetState\n          kind: request_response\n          avg_mbps: 0.5\n          peak_mbps: 1.0\n      events:\n        - id: 0x8001\n          name: DoorChanged\n          avg_mbps: 0.2\n          peak_mbps: 0.5\n      eventgroups:\n        - id: 0x0001\n          name: DoorEvents\n          events: [0x8001]\n          multicast_ip: 239.10.0.1\n          multicast_port: 30491",
            );
            fs::write(&p, updated).unwrap();
        }
        (base_dir, head_dir)
    };

    // 1. Editing SOME/IP eventgroup multicast_ip must report endpoint, NOT ID
    {
        let (base_dir, head_dir) = make_pair();
        let p = head_dir.path().join("communication/packing.yaml");
        fs::write(
            &p,
            fs::read_to_string(&p)
                .unwrap()
                .replace("multicast_ip: 239.10.0.1", "multicast_ip: 239.10.0.99"),
        )
        .unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let platform = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-platform")
            .expect("team-platform impacted by multicast_ip change");
        let reason = platform
            .reasons
            .iter()
            .find(|r| r.via_entity_id == "sb-eth-service" && r.affected_entity_id == "fn-ccu-a")
            .expect("reason for sb-eth-service -> fn-ccu-a");
        assert!(
            reason.reason.contains("endpoint changed"),
            "expected 'endpoint changed', got: {}",
            reason.reason
        );
        assert!(
            !reason.reason.contains("whose ID"),
            "multicast_ip edit must NOT be labeled as ID changed: {}",
            reason.reason
        );
    }

    // 2. Editing SOME/IP method avg_mbps must NOT be labeled as ID changed
    {
        let (base_dir, head_dir) = make_pair();
        let p = head_dir.path().join("communication/packing.yaml");
        fs::write(
            &p,
            fs::read_to_string(&p)
                .unwrap()
                .replace("avg_mbps: 0.5", "avg_mbps: 0.8"),
        )
        .unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let platform = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-platform")
            .expect("team-platform impacted by method avg_mbps change");
        let reason = platform
            .reasons
            .iter()
            .find(|r| r.via_entity_id == "sb-eth-service" && r.affected_entity_id == "fn-ccu-a")
            .expect("reason for sb-eth-service -> fn-ccu-a");
        assert!(
            !reason.reason.contains("whose ID"),
            "method avg_mbps edit must NOT be labeled as ID changed: {}",
            reason.reason
        );
        assert!(
            reason.reason.contains("bandwidth changed"),
            "expected 'bandwidth changed', got: {}",
            reason.reason
        );
    }

    // 3. Editing ScheduleTable slots must use glossary-compliant 'ScheduleTable slots' (never 'LIN schedule slots')
    //    and editing LIN frame_id must format frame_id in hex
    {
        let (base_dir, head_dir) = make_pair();
        // Give fn-lin-slave a different owner (team-adas) so team-adas is impacted as consumer
        for dir in [base_dir.path(), head_dir.path()] {
            let p = dir.join("logical/core.yaml");
            fs::write(
                &p,
                fs::read_to_string(&p).unwrap().replace(
                    "  - id: fn-lin-slave\n    name: LIN Actuator\n    domain: domain-body",
                    "  - id: fn-lin-slave\n    name: LIN Actuator\n    domain: domain-adas",
                ),
            )
            .unwrap();
        }
        let p = head_dir.path().join("communication/lin_and_dds.yaml");
        fs::write(
            &p,
            fs::read_to_string(&p)
                .unwrap()
                .replace("delay_ms: 10", "delay_ms: 15")
                .replace("frame_id: 16", "frame_id: 17"),
        )
        .unwrap();
        let report = diff_directories(base_dir.path(), head_dir.path()).unwrap();
        let adas = report
            .impacted_teams
            .iter()
            .find(|t| t.team.team_id == "team-adas")
            .expect("team-adas impacted by LIN frame_id and ScheduleTable slot changes");
        let sched_reason = adas
            .reasons
            .iter()
            .find(|r| r.via_entity_id == "schedule-lin" && r.affected_entity_id == "fn-lin-slave")
            .expect("ScheduleTable reason for fn-lin-slave");
        assert!(
            sched_reason.reason.contains("ScheduleTable slots changed"),
            "expected 'ScheduleTable slots changed', got: {}",
            sched_reason.reason
        );
        assert!(
            !sched_reason.reason.contains("LIN schedule slots"),
            "must not emit glossary-avoided 'LIN schedule slots': {}",
            sched_reason.reason
        );
        let frame_reason = adas
            .reasons
            .iter()
            .find(|r| r.via_entity_id == "frame-lin-cmd" && r.affected_entity_id == "fn-lin-slave")
            .expect("LIN Frame reason for fn-lin-slave");
        assert!(
            frame_reason.reason.contains("Frame ID changed")
                && frame_reason.reason.contains("0x10 (16) -> 0x11 (17)"),
            "expected hex-formatted frame_id in reason: {}",
            frame_reason.reason
        );
    }
}

#[test]
fn v1_rejects_v2_rule_overrides_as_unknown() {
    let dir = TempDir::new().unwrap();
    let rules = "rules: {unpacked_interface: off, partially_packed: off, udp_fragmentation: off, reprogramming_budget_warning: off, reprogramming_budget_exceeded: off}\n";
    for (version, expected) in [(1, 5), (2, 0)] {
        write_packing_fixture(dir.path(), version, rules, false);
        let report = check_project(dir.path());
        assert_eq!(
            report
                .problems
                .iter()
                .filter(|p| p.code == "unknown_rule_code")
                .count(),
            expected
        );
    }
}

#[test]
fn oversized_element_sum_is_reported_without_wrapping_pack_offsets() {
    let dir = TempDir::new().unwrap();
    write_packing_fixture(dir.path(), 2, "", true);
    let path = dir.path().join("logical/core.yaml");
    let source = std::fs::read_to_string(&path).unwrap();
    std::fs::write(
        path,
        source.replace("length_bits: 16", "length_bits: 18446744073709551615"),
    )
    .unwrap();
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "signal_payload_exceeded"));
    let plan = arction_core::suggest_pack(dir.path(), &Default::default()).unwrap();
    assert!(plan
        .conflict_messages
        .iter()
        .any(|msg| msg.contains("overflow")));
}
