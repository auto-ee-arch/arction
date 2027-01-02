use arction_core::{
    apply_pack, check_project, suggest_pack, CheckStatus, EntityKind, PackError, PackOptions,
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

fn write_can_fixture(root: &Path, schema_version: u32) {
    write_file(
        root,
        "arction.yaml",
        &format!(
            "schema_version: {schema_version}\nproject:\n  id: pack-demo\n  name: Pack Demo\n"
        ),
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
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "physical/networks/buses.yaml",
        r#"
networks:
  - id: net-canfd
    name: Front CAN-FD
    technology: can_fd
    topology: bus
    can_fd: { arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000 }
    max_bandwidth_mbps: 5.0
    domain: domain-platform
links:
  - id: link-sensor-canfd
    name: Sensor CAN Tap
    from_node: node-sensor
    network: net-canfd
    domain: domain-adas
  - id: link-zcu-canfd
    name: ZCU CAN Tap
    from_node: node-zcu
    network: net-canfd
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "logical/signals.yaml",
        r#"
functions:
  - id: fn-sensor
    name: Sensor App
    domain: domain-adas
  - id: fn-zcu-a
    name: ZCU Rx
    domain: domain-platform
  - id: fn-zcu-b
    name: ZCU Local
    domain: domain-platform
interfaces:
  - id: if-already-packed
    name: Existing Signal
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu-a]
    payload_bytes: 4
    rate_hz: 50
  - id: if-slow
    name: Slow Status
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu-a]
    payload_bytes: 3
    rate_hz: 10
    data_elements:
      - id: de-temp
        name: Temperature
        type: int
        length_bits: 16
      - id: de-ok
        name: Status OK
        type: bool
        length_bits: 1
  - id: if-fast
    name: Fast Measurement
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu-a]
    payload_bytes: 10
    rate_hz: 100
  - id: if-intra
    name: Local Signal
    kind: signal
    domain: domain-platform
    producer: fn-zcu-a
    consumers: [fn-zcu-b]
    payload_bytes: 4
    rate_hz: 200
"#,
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
  - id: alloc-zcu-a
    function: fn-zcu-a
    node: node-zcu
    domain: domain-platform
  - id: alloc-zcu-b
    function: fn-zcu-b
    node: node-zcu
    domain: domain-platform
"#,
    );
    if schema_version >= 2 {
        write_file(
            root,
            "communication/existing.yaml",
            r#"
pdus:
  - id: pdu-already-packed
    name: Existing PDU
    length_kind: fixed
    length_bytes: 4
    mappings:
      - interface: if-already-packed
        start_bit: 0
        byte_order: little_endian
frames:
  - id: frame-already-packed
    name: Existing Frame
    network: net-canfd
    pdu: pdu-already-packed
    can_id: 0x100
    id_format: standard
    fd: true
    brs: true
    length_bytes: 4
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-sensor
"#,
        );
    }
}

#[test]
fn suggest_pack_rejects_v1_projects() {
    let dir = TempDir::new().unwrap();
    write_can_fixture(dir.path(), 1);
    let err = suggest_pack(dir.path(), &PackOptions::default()).unwrap_err();
    assert!(matches!(
        err,
        PackError::RequiresSchemaV2 { schema_version: 1 }
    ));
}

#[test]
fn suggest_pack_skips_packed_and_intra_orders_by_period_and_assigns_next_free_can_ids() {
    let dir = TempDir::new().unwrap();
    write_can_fixture(dir.path(), 2);

    // Before auto-pack: 2 unpacked_interface errors (if-slow and if-fast)
    let before = check_project(dir.path());
    let before_unpacked: Vec<_> = before
        .problems
        .iter()
        .filter(|p| p.code == "unpacked_interface")
        .filter_map(|p| p.entity_id.as_deref())
        .collect();
    assert_eq!(before_unpacked.len(), 2);

    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();

    // Must order by ascending period: if-fast (10 ms) before if-slow (100 ms), skipping if-already-packed and if-intra.
    assert_eq!(plan.ordered_interface_ids, vec!["if-fast", "if-slow"]);
    assert!(
        !plan.has_conflicts,
        "conflicts: {:?}",
        plan.conflict_messages
    );
    assert_eq!(
        plan.preview_status,
        CheckStatus::Ok,
        "problems: {:?}",
        plan.preview_problems
    );
    assert!(plan.remaining_unpacked.is_empty());

    // Suggest must NOT mutate disk.
    assert!(!dir.path().join(&plan.target_file).exists());

    // Verify drafted YAML parses as valid CommunicationFile with non-colliding CAN IDs in period order.
    let draft: arction_core::model::CommunicationFile =
        serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert_eq!(draft.pdus.len(), 2);
    assert_eq!(draft.frames.len(), 2);

    // if-fast (10 bytes -> valid CAN-FD DLC 12 bytes) gets CAN ID 0x101 (next after existing 0x100).
    let fast_frame = &draft.frames[0];
    assert_eq!(fast_frame.length_bytes, 12);
    match &fast_frame.fields {
        arction_core::model::FrameFields::Can {
            can_id,
            fd,
            brs,
            cycle_ms,
            transmitter,
            ..
        } => {
            assert_eq!(*can_id, 0x101);
            assert!(*fd);
            assert!(*brs);
            assert_eq!(*cycle_ms, Some(10.0));
            assert_eq!(transmitter, "node-sensor");
        }
        other => panic!("expected CAN frame, got {other:?}"),
    }

    // if-slow (16 + 1 = 17 bits, payload_bytes = 3 -> 3 bytes) gets CAN ID 0x102 and sequential DataElement mappings.
    let slow_pdu = &draft.pdus[1];
    assert_eq!(slow_pdu.length_bytes, Some(3));
    assert_eq!(slow_pdu.mappings.len(), 2);
    assert_eq!(slow_pdu.mappings[0].element.as_deref(), Some("de-temp"));
    assert_eq!(slow_pdu.mappings[0].start_bit, 0);
    assert_eq!(slow_pdu.mappings[1].element.as_deref(), Some("de-ok"));
    assert_eq!(slow_pdu.mappings[1].start_bit, 16);

    let slow_frame = &draft.frames[1];
    match &slow_frame.fields {
        arction_core::model::FrameFields::Can {
            can_id, cycle_ms, ..
        } => {
            assert_eq!(*can_id, 0x102);
            assert_eq!(*cycle_ms, Some(100.0));
        }
        other => panic!("expected CAN frame, got {other:?}"),
    }

    assert!(plan.entities.iter().any(|e| e.kind == EntityKind::Pdu));
    assert!(plan.entities.iter().any(|e| e.kind == EntityKind::Frame));

    // Apply atomically and verify check_project clears all unpacked_interface Problems.
    let applied = apply_pack(dir.path(), &PackOptions::default()).unwrap();
    assert_eq!(applied.written_files, vec![plan.target_file.clone()]);
    assert!(applied.remaining_unpacked.is_empty());

    let after = check_project(dir.path());
    assert_eq!(
        after.status,
        CheckStatus::Ok,
        "problems: {:?}",
        after.problems
    );
    assert!(after
        .problems
        .iter()
        .all(|p| p.code != "unpacked_interface"));
}

#[test]
fn suggest_pack_generates_lin_frames_schedule_tables_and_gateway_bus_segments() {
    let dir = TempDir::new().unwrap();
    write_file(
        dir.path(),
        "arction.yaml",
        "schema_version: 2\nproject:\n  id: lin-gw\n  name: LIN Gateway Demo\n",
    );
    write_file(
        dir.path(),
        "teams.yaml",
        r#"
teams:
  - id: team-body
    name: Body Team
    github_team: "@auto-ee/body"
domains:
  - id: domain-body
    name: Body
    default_owner: team-body
"#,
    );
    write_file(
        dir.path(),
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-zcu
    name: Rear ZCU
    kind: ecu
    domain: domain-body
  - id: node-body
    name: Rear Body Module
    kind: ecu
    domain: domain-body
  - id: node-latch
    name: Tailgate Latch
    kind: actuator
    domain: domain-body
"#,
    );
    write_file(
        dir.path(),
        "physical/networks/buses.yaml",
        r#"
networks:
  - id: net-canfd
    name: Rear CAN-FD
    technology: can_fd
    topology: bus
    can_fd: { arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000 }
    max_bandwidth_mbps: 5.0
    domain: domain-body
  - id: net-lin
    name: Tailgate LIN
    technology: lin
    topology: bus
    max_bandwidth_mbps: 0.0192
    domain: domain-body
links:
  - id: link-zcu-can
    name: ZCU CAN Tap
    from_node: node-zcu
    network: net-canfd
    domain: domain-body
  - id: link-body-can
    name: Body CAN Tap
    from_node: node-body
    network: net-canfd
    domain: domain-body
  - id: link-body-lin
    name: Body LIN Master
    from_node: node-body
    network: net-lin
    domain: domain-body
  - id: link-latch-lin
    name: Latch LIN Slave
    from_node: node-latch
    network: net-lin
    domain: domain-body
"#,
    );
    write_file(
        dir.path(),
        "logical/body.yaml",
        r#"
functions:
  - id: fn-zcu
    name: ZCU Body
    domain: domain-body
  - id: fn-body
    name: Body Ctrl
    domain: domain-body
  - id: fn-latch
    name: Latch Actuator
    domain: domain-body
interfaces:
  - id: if-existing-lin
    name: Existing LIN Heartbeat
    kind: signal
    domain: domain-body
    producer: fn-body
    consumers: [fn-latch]
    payload_bytes: 2
    rate_hz: 10
  - id: if-gateway-latch
    name: Gateway Latch Command
    kind: signal
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-latch]
    payload_bytes: 2
    rate_hz: 20
  - id: if-latch-status
    name: Latch Status
    kind: signal
    domain: domain-body
    producer: fn-latch
    consumers: [fn-body]
    payload_bytes: 2
    rate_hz: 50
"#,
    );
    write_file(
        dir.path(),
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-zcu
    function: fn-zcu
    node: node-zcu
    domain: domain-body
  - id: alloc-body
    function: fn-body
    node: node-body
    domain: domain-body
  - id: alloc-latch
    function: fn-latch
    node: node-latch
    domain: domain-body
"#,
    );
    write_file(
        dir.path(),
        "communication/existing.yaml",
        r#"
pdus:
  - id: pdu-existing-lin
    name: Existing LIN PDU
    length_kind: fixed
    length_bytes: 2
    mappings:
      - interface: if-existing-lin
        start_bit: 0
        byte_order: little_endian
frames:
  - id: frame-existing-lin
    name: Existing LIN Frame
    network: net-lin
    pdu: pdu-existing-lin
    frame_id: 16
    length_bytes: 2
    publisher: node-body
schedule_tables:
  - id: schedule-existing
    name: Existing LIN Schedule
    network: net-lin
    slots:
      - frame: frame-existing-lin
        delay_ms: 10
"#,
    );

    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    assert_eq!(
        plan.ordered_interface_ids,
        vec!["if-latch-status", "if-gateway-latch"]
    );
    assert!(
        !plan.has_conflicts,
        "conflicts: {:?}",
        plan.conflict_messages
    );
    assert_eq!(
        plan.preview_status,
        CheckStatus::Ok,
        "problems: {:?}",
        plan.preview_problems
    );
    assert!(plan.remaining_unpacked.is_empty());

    let draft: arction_core::model::CommunicationFile =
        serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert_eq!(draft.pdus.len(), 2);
    // 1 LIN frame for if-latch-status + 1 CAN-FD frame & 1 LIN frame for if-gateway-latch
    assert_eq!(draft.frames.len(), 3);
    assert!(!draft.schedule_tables.is_empty());

    let lin_frames: Vec<_> = draft
        .frames
        .iter()
        .filter_map(|f| match &f.fields {
            arction_core::model::FrameFields::Lin {
                frame_id,
                publisher,
            } => Some((&f.id, *frame_id, publisher.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(lin_frames.len(), 2);
    assert_eq!(lin_frames[0].1, 17);
    assert_eq!(lin_frames[0].2, "node-latch");
    assert_eq!(lin_frames[1].1, 18);
    assert_eq!(lin_frames[1].2, "node-body");

    let applied = apply_pack(dir.path(), &PackOptions::default()).unwrap();
    assert!(applied.remaining_unpacked.is_empty());
    let after = check_project(dir.path());
    assert_eq!(
        after.status,
        CheckStatus::Ok,
        "problems: {:?}",
        after.problems
    );
}

fn write_ethernet_gateway_fixture(root: &Path) {
    write_file(
        root,
        "arction.yaml",
        "schema_version: 2\nproject:\n  id: eth-gw\n  name: Ethernet Gateway Demo\n",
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
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
  - id: node-camera
    name: Front Camera
    kind: sensor
    domain: domain-adas
    ports:
      - id: eth0
        technology: automotive_ethernet_1000base_t1
        ethernet: { vlan_network: net-eth, pvid: 10 }
  - id: node-zcu
    name: Front ZCU
    kind: ecu
    domain: domain-platform
    ports:
      - id: can0
        technology: can_fd
      - id: eth0
        technology: automotive_ethernet_2500base_t1
        ethernet: { vlan_network: net-eth, pvid: 10 }
      - id: eth1
        technology: automotive_ethernet_1000base_t1
        ethernet: { vlan_network: net-eth, pvid: 10 }
  - id: node-eth-switch
    name: Central Switch
    kind: switch
    domain: domain-platform
    ports:
      - id: p0
        technology: automotive_ethernet_10g
        ethernet: { vlan_network: net-eth, pvid: 10 }
      - id: p1
        technology: automotive_ethernet_2500base_t1
        ethernet: { vlan_network: net-eth, pvid: 10 }
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        technology: automotive_ethernet_10g
        ethernet: { vlan_network: net-eth, pvid: 10 }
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
    topology: bus
    can_fd: { arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000 }
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: net-eth
    name: Ethernet Backbone
    technology: automotive_ethernet_10g
    topology: switched
    max_bandwidth_mbps: 10000.0
    ethernet:
      vlans:
        - { id: 10, name: ADAS, subnet: 10.10.0.0/24 }
    domain: domain-platform
links:
  - id: link-radar-can
    name: Radar CAN Tap
    from_node: node-radar
    network: net-canfd
    domain: domain-adas
  - id: link-zcu-can
    name: ZCU CAN Tap
    from_node: node-zcu
    from_port: can0
    network: net-canfd
    domain: domain-platform
  - id: link-cam-zcu
    name: Camera to ZCU
    from_node: node-camera
    from_port: eth0
    to_node: node-zcu
    to_port: eth1
    max_bandwidth_mbps: 1000.0
    domain: domain-adas
  - id: link-zcu-sw
    name: ZCU to Switch
    from_node: node-zcu
    from_port: eth0
    to_node: node-eth-switch
    to_port: p1
    max_bandwidth_mbps: 2500.0
    domain: domain-platform
  - id: link-ccu-sw
    name: CCU to Switch
    from_node: node-ccu
    from_port: eth0
    to_node: node-eth-switch
    to_port: p0
    max_bandwidth_mbps: 10000.0
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-radar
    name: Radar Driver
    domain: domain-adas
  - id: fn-camera
    name: Camera Driver
    domain: domain-adas
  - id: fn-zcu
    name: ZCU Health
    domain: domain-platform
  - id: fn-ccu
    name: CCU Fusion
    domain: domain-adas
interfaces:
  - id: if-existing-eth
    name: Existing ZCU Telemetry
    kind: signal
    domain: domain-platform
    producer: fn-zcu
    consumers: [fn-ccu]
    payload_bytes: 16
    rate_hz: 10
    vlan_id: 10
  - id: if-gw-radar
    name: Gateway Radar Tracks
    kind: signal
    domain: domain-adas
    producer: fn-radar
    consumers: [fn-ccu]
    payload_bytes: 32
    rate_hz: 50
    vlan_id: 10
  - id: if-cam-media
    name: Front Camera Media
    kind: signal
    domain: domain-adas
    producer: fn-camera
    consumers: [fn-ccu]
    avg_mbps: 100.0
    peak_mbps: 150.0
    vlan_id: 10
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-radar
    function: fn-radar
    node: node-radar
    domain: domain-adas
  - id: alloc-camera
    function: fn-camera
    node: node-camera
    domain: domain-adas
  - id: alloc-zcu
    function: fn-zcu
    node: node-zcu
    domain: domain-platform
  - id: alloc-ccu
    function: fn-ccu
    node: node-ccu
    domain: domain-adas
"#,
    );
    write_file(
        root,
        "communication/existing.yaml",
        r#"
pdus:
  - id: pdu-existing-eth
    name: Existing Eth PDU
    length_kind: fixed
    length_bytes: 16
    mappings:
      - interface: if-existing-eth
        start_bit: 0
        byte_order: little_endian
socket_connections:
  - id: sock-existing-eth
    name: Existing ZCU Telemetry UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-existing-eth]
    provider: { node: node-zcu, ip: 10.10.0.20, l4_port: dynamic }
    consumers:
      - { node: node-ccu, ip: 10.10.0.10, l4_port: 5000 }
"#,
    );
}

#[test]
fn suggest_pack_generates_udp_socket_connections_reusing_node_vlan_ips_and_variable_media_pdus() {
    let dir = TempDir::new().unwrap();
    write_ethernet_gateway_fixture(dir.path());

    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    assert_eq!(
        plan.ordered_interface_ids,
        vec!["if-gw-radar", "if-cam-media"]
    );
    assert!(
        !plan.has_conflicts,
        "conflicts: {:?}",
        plan.conflict_messages
    );
    assert_eq!(
        plan.preview_status,
        CheckStatus::Ok,
        "problems: {:?}",
        plan.preview_problems
    );
    assert!(plan.remaining_unpacked.is_empty());

    let draft: arction_core::model::CommunicationFile =
        serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert_eq!(draft.pdus.len(), 2);
    assert_eq!(draft.frames.len(), 1);
    assert_eq!(draft.socket_connections.len(), 2);

    // Gateway radar: PDU fixed 32B, CAN-FD frame + UDP socket from node-zcu (reusing 10.10.0.20) to node-ccu (reusing 10.10.0.10:5001)
    let radar_sock = &draft.socket_connections[0];
    assert_eq!(
        radar_sock.protocol,
        arction_core::model::SocketProtocol::Udp
    );
    assert_eq!(radar_sock.network.as_deref(), Some("net-eth"));
    assert_eq!(radar_sock.vlan_id, Some(10));
    assert_eq!(radar_sock.provider.node, "node-zcu");
    assert_eq!(radar_sock.provider.ip, "10.10.0.20");
    assert_eq!(
        radar_sock.provider.l4_port,
        arction_core::model::L4Port::Dynamic
    );
    assert_eq!(radar_sock.consumers.len(), 1);
    assert_eq!(radar_sock.consumers[0].node, "node-ccu");
    assert_eq!(radar_sock.consumers[0].ip, "10.10.0.10");
    assert_eq!(
        radar_sock.consumers[0].l4_port,
        arction_core::model::L4Port::Fixed(5001)
    );

    // Camera media stream: variable-length PDU + UDP socket from node-camera (fresh IP in 10.10.0.0/24) to node-ccu (10.10.0.10:5002)
    let cam_pdu = &draft.pdus[1];
    assert_eq!(
        cam_pdu.length_kind,
        arction_core::model::LengthKind::Variable
    );
    assert!(cam_pdu.max_length_bytes.is_some());
    let cam_sock = &draft.socket_connections[1];
    assert_eq!(cam_sock.provider.node, "node-camera");
    assert!(cam_sock.provider.ip.starts_with("10.10.0."));
    assert_ne!(cam_sock.provider.ip, "10.10.0.10");
    assert_ne!(cam_sock.provider.ip, "10.10.0.20");
    assert_eq!(cam_sock.consumers[0].ip, "10.10.0.10");
    assert_eq!(
        cam_sock.consumers[0].l4_port,
        arction_core::model::L4Port::Fixed(5002)
    );

    let applied = apply_pack(dir.path(), &PackOptions::default()).unwrap();
    assert!(applied.remaining_unpacked.is_empty());
    let after = check_project(dir.path());
    assert_eq!(
        after.status,
        CheckStatus::Ok,
        "problems: {:?}",
        after.problems
    );
}

#[test]
fn suggest_pack_generates_someip_service_bindings_with_next_free_ids_and_ports() {
    let dir = TempDir::new().unwrap();
    write_ethernet_gateway_fixture(dir.path());

    // Replace logical/adas.yaml with already-packed signals + existing service + 2 unpacked services + 1 intra-node service.
    write_file(
        dir.path(),
        "logical/adas.yaml",
        r#"
functions:
  - id: fn-zcu
    name: ZCU App
    domain: domain-platform
  - id: fn-ccu-a
    name: CCU Core
    domain: domain-platform
  - id: fn-ccu-b
    name: CCU Helper
    domain: domain-platform
interfaces:
  - id: if-existing-eth
    name: Existing ZCU Telemetry
    kind: signal
    domain: domain-platform
    producer: fn-zcu
    consumers: [fn-ccu-a]
    payload_bytes: 16
    rate_hz: 10
    vlan_id: 10
  - id: if-svc-existing
    name: Existing Control Service
    kind: service
    domain: domain-platform
    producer: fn-ccu-a
    consumers: [fn-zcu]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
  - id: if-svc-slow
    name: Slow Diagnostics Service
    kind: service
    domain: domain-platform
    producer: fn-ccu-a
    consumers: [fn-zcu]
    avg_mbps: 1.0
    peak_mbps: 2.0
    max_latency_ms: 100
    vlan_id: 10
  - id: if-svc-fast
    name: Fast Actuation Service
    kind: service
    domain: domain-platform
    producer: fn-ccu-a
    consumers: [fn-zcu]
    avg_mbps: 3.0
    peak_mbps: 6.0
    max_latency_ms: 20
    vlan_id: 10
  - id: if-svc-intra
    name: Local CCU Service
    kind: service
    domain: domain-platform
    producer: fn-ccu-a
    consumers: [fn-ccu-b]
    avg_mbps: 5.0
    peak_mbps: 10.0
"#,
    );
    write_file(
        dir.path(),
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-zcu
    function: fn-zcu
    node: node-zcu
    domain: domain-platform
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
    write_file(
        dir.path(),
        "communication/existing.yaml",
        r#"
# Existing hand-authored communication definitions
pdus:
  - id: pdu-existing-eth
    name: Existing Eth PDU
    length_kind: fixed
    length_bytes: 16
    mappings:
      - interface: if-existing-eth
        start_bit: 0
        byte_order: little_endian
socket_connections:
  - id: sock-existing-eth
    name: Existing ZCU Telemetry UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-existing-eth]
    provider: { node: node-zcu, ip: 10.10.0.20, l4_port: dynamic } # keep inline comment
    consumers:
      - { node: node-ccu, ip: 10.10.0.10, l4_port: 5000 }
service_bindings:
  - id: sb-svc-existing
    name: Existing Control SOME/IP
    interface: if-svc-existing
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider: { node: node-ccu, ip: 10.10.0.10, l4_port: 30510, l4_protocol: udp }
    consumers:
      - { node: node-zcu, ip: 10.10.0.20, l4_port: dynamic, l4_protocol: udp, major_version: 1 }
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
"#,
    );

    let plan = suggest_pack(
        dir.path(),
        &PackOptions {
            interface_ids: None,
            target_file: Some("communication/existing.yaml".to_string()),
        },
    )
    .unwrap();
    assert_eq!(
        plan.ordered_interface_ids,
        vec!["if-svc-fast", "if-svc-slow"]
    );
    assert!(
        !plan.has_conflicts,
        "conflicts: {:?}",
        plan.conflict_messages
    );
    assert_eq!(
        plan.preview_status,
        CheckStatus::Ok,
        "problems: {:?}",
        plan.preview_problems
    );
    assert!(plan.remaining_unpacked.is_empty());

    let draft: arction_core::model::CommunicationFile =
        serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert_eq!(draft.service_bindings.len(), 2);

    let fast_sb = &draft.service_bindings[0];
    assert_eq!(fast_sb.interface, "if-svc-fast");
    assert_eq!(
        fast_sb.protocol,
        arction_core::model::ServiceProtocol::Someip
    );
    assert_eq!(fast_sb.provider.node, "node-ccu");
    assert_eq!(fast_sb.provider.ip, "10.10.0.10");
    assert_eq!(
        fast_sb.provider.l4_port,
        arction_core::model::L4Port::Fixed(30511)
    );
    assert_eq!(fast_sb.consumers[0].node, "node-zcu");
    assert_eq!(fast_sb.consumers[0].ip, "10.10.0.20");
    assert_eq!(
        fast_sb.consumers[0].l4_port,
        arction_core::model::L4Port::Dynamic
    );
    assert_eq!(fast_sb.someip.as_ref().unwrap().service_id, 0x1002);
    assert_eq!(fast_sb.someip.as_ref().unwrap().instance_id, 1);

    let slow_sb = &draft.service_bindings[1];
    assert_eq!(slow_sb.interface, "if-svc-slow");
    assert_eq!(
        slow_sb.provider.l4_port,
        arction_core::model::L4Port::Fixed(30512)
    );
    assert_eq!(slow_sb.someip.as_ref().unwrap().service_id, 0x1003);
    assert_eq!(slow_sb.someip.as_ref().unwrap().instance_id, 1);

    // Apply atomically into existing.yaml and verify comments are preserved.
    let applied = apply_pack(
        dir.path(),
        &PackOptions {
            interface_ids: None,
            target_file: Some("communication/existing.yaml".to_string()),
        },
    )
    .unwrap();
    assert_eq!(applied.written_files, vec!["communication/existing.yaml"]);
    let updated_yaml = fs::read_to_string(dir.path().join("communication/existing.yaml")).unwrap();
    assert!(updated_yaml.contains("# Existing hand-authored communication definitions"));
    assert!(updated_yaml.contains("# keep inline comment"));

    let after = check_project(dir.path());
    assert_eq!(
        after.status,
        CheckStatus::Ok,
        "problems: {:?}",
        after.problems
    );
}

#[path = "../../../tests/auto_pack_fixture.rs"]
mod fixture;

#[test]
fn suggest_and_apply_pack_against_temp_copy_of_ee_arch_example3() {
    let dir = fixture::auto_pack_project();
    let before = check_project(dir.path());
    let before_unpacked: Vec<_> = before
        .problems
        .iter()
        .filter(|p| p.code == "unpacked_interface")
        .filter_map(|p| p.entity_id.as_deref())
        .collect();
    assert_eq!(before_unpacked.len(), 4);

    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    // Period order: CAN-FD 10ms, UDP 20ms, LIN 50ms, Service (∞); intra-node excluded.
    assert_eq!(
        plan.ordered_interface_ids,
        vec!["if-e2e-canfd", "if-e2e-udp", "if-e2e-lin", "if-e2e-service"]
    );
    assert!(
        !plan.has_conflicts,
        "conflicts: {:?}",
        plan.conflict_messages
    );
    assert!(plan.remaining_unpacked.is_empty());
    let preview_errors: Vec<_> = plan
        .preview_problems
        .iter()
        .filter(|p| p.severity == arction_core::Severity::Error)
        .collect();
    assert!(
        preview_errors.is_empty(),
        "preview errors: {preview_errors:?}"
    );

    let applied = apply_pack(dir.path(), &PackOptions::default()).unwrap();
    assert!(applied.remaining_unpacked.is_empty());
    let after = check_project(dir.path());
    assert_eq!(
        after.summary.errors,
        0,
        "errors after apply: {:?}",
        after
            .problems
            .iter()
            .filter(|p| p.severity == arction_core::Severity::Error)
            .collect::<Vec<_>>()
    );
    assert!(after
        .problems
        .iter()
        .all(|p| p.code != "unpacked_interface"));

    // Running suggest_pack a second time is a no-op (idempotent).
    let second = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    assert!(second.ordered_interface_ids.is_empty());
    assert!(second.entities.is_empty());
    assert!(second.draft_yaml.is_empty());
}

#[test]
fn suggest_pack_reuses_existing_pdu_for_partially_packed_signal_and_supports_interface_filter() {
    let dir = TempDir::new().unwrap();
    write_ethernet_gateway_fixture(dir.path());

    // Pre-create PDU + CAN-FD Frame for if-gw-radar, leaving only its Ethernet SocketConnection missing.
    write_file(
        dir.path(),
        "communication/partial.yaml",
        r#"
pdus:
  - id: pdu-gw-radar-pre
    name: Pre-existing Radar PDU
    length_kind: fixed
    length_bytes: 32
    mappings:
      - interface: if-gw-radar
        start_bit: 0
        byte_order: little_endian
frames:
  - id: frame-gw-radar-pre
    name: Pre-existing Radar Frame
    network: net-canfd
    pdu: pdu-gw-radar-pre
    can_id: 0x120
    id_format: standard
    fd: true
    brs: true
    length_bytes: 32
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-radar
"#,
    );

    // Filter to only if-gw-radar -> must reuse pdu-gw-radar-pre (no duplicate PDU or Frame), only emit 1 SocketConnection.
    let plan = suggest_pack(
        dir.path(),
        &PackOptions {
            interface_ids: Some(vec!["if-gw-radar".to_string()]),
            target_file: None,
        },
    )
    .unwrap();
    assert_eq!(plan.ordered_interface_ids, vec!["if-gw-radar"]);
    assert_eq!(plan.entities.len(), 1);
    assert_eq!(plan.entities[0].kind, EntityKind::SocketConnection);
    let draft: arction_core::model::CommunicationFile =
        serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert!(draft.pdus.is_empty());
    assert!(draft.frames.is_empty());
    assert_eq!(draft.socket_connections.len(), 1);
    assert_eq!(draft.socket_connections[0].pdus, vec!["pdu-gw-radar-pre"]);
    // if-cam-media remains unpacked because we filtered to if-gw-radar only.
    assert_eq!(plan.remaining_unpacked.len(), 1);
    assert_eq!(plan.remaining_unpacked[0].interface_id, "if-cam-media");

    // Unknown interface ID returns PackError::UnknownInterface.
    let err = suggest_pack(
        dir.path(),
        &PackOptions {
            interface_ids: Some(vec!["if-does-not-exist".to_string()]),
            target_file: None,
        },
    )
    .unwrap_err();
    assert!(matches!(err, PackError::UnknownInterface { .. }));
}

#[test]
fn suggest_pack_flags_unrouted_interface_as_conflict_without_crashing() {
    let dir = TempDir::new().unwrap();
    write_can_fixture(dir.path(), 2);
    // Add an isolated Node and a cross-Node Service to it with no physical Link.
    write_file(
        dir.path(),
        "physical/nodes/isolated.yaml",
        r#"
nodes:
  - id: node-island
    name: Disconnected ECU
    kind: ecu
    domain: domain-platform
"#,
    );
    write_file(
        dir.path(),
        "logical/isolated.yaml",
        r#"
functions:
  - id: fn-island
    name: Island App
    domain: domain-platform
interfaces:
  - id: if-island-svc
    name: Unreachable Service
    kind: service
    domain: domain-platform
    producer: fn-zcu-a
    consumers: [fn-island]
    avg_mbps: 1.0
    peak_mbps: 2.0
"#,
    );
    write_file(
        dir.path(),
        "allocations/isolated.yaml",
        r#"
function_allocations:
  - id: alloc-island
    function: fn-island
    node: node-island
    domain: domain-platform
"#,
    );

    let plan = suggest_pack(
        dir.path(),
        &PackOptions {
            interface_ids: Some(vec!["if-island-svc".to_string()]),
            target_file: None,
        },
    )
    .unwrap();
    assert!(plan.has_conflicts);
    assert_eq!(plan.skipped.len(), 1);
    assert_eq!(plan.skipped[0].interface_id, "if-island-svc");
    assert!(plan.entities.is_empty());
}

fn two_node_project(network: &str, links: &str, payload: u64, hz: u32) -> TempDir {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_can_fixture(root, 2);
    fs::remove_file(root.join("communication/existing.yaml")).unwrap();
    write_file(
        root,
        "physical/networks/buses.yaml",
        &format!("{network}\nlinks:\n{links}\n"),
    );
    let logical = fs::read_to_string(root.join("logical/signals.yaml")).unwrap();
    write_file(
        root,
        "logical/signals.yaml",
        &format!(
            "{}interfaces:
  - id: if-test
    name: Measurement
    kind: signal
    domain: domain-adas
    producer: fn-sensor
    consumers: [fn-zcu-a]
    payload_bytes: {payload}
    rate_hz: {hz}
",
            logical.split_once("interfaces:").unwrap().0
        ),
    );
    dir
}

const DIRECT_LINK: &str = "  - {id: link-direct, name: Direct, ethernet: {}, from_node: node-sensor, to_node: node-zcu, max_bandwidth_mbps: 1000, domain: domain-adas}";

#[test]
fn independent_ethernet_link_can_be_previewed_again_after_apply() {
    let dir = two_node_project("", DIRECT_LINK, 16, 20);
    let options = PackOptions::default();
    let outcome = apply_pack(dir.path(), &options).unwrap();
    assert!(outcome
        .created_entities
        .iter()
        .any(|e| e.kind == EntityKind::SocketConnection));
    let again = suggest_pack(dir.path(), &options).unwrap();
    assert!(again.entities.is_empty() && again.file_patches.is_empty() && !again.has_conflicts);
}

#[test]
fn preview_reports_new_budget_errors_on_existing_networks() {
    let dir = TempDir::new().unwrap();
    fixture::copy_dir_recursive(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/zonal-vehicle"),
        dir.path(),
    );
    assert_eq!(check_project(dir.path()).summary.errors, 0);
    let options = PackOptions::default();
    let plan = suggest_pack(dir.path(), &options).unwrap();
    assert!(
        plan.has_conflicts
            && plan
                .conflict_messages
                .iter()
                .any(|m| m.contains("network_budget_exceeded") && m.contains("net-canfd-front"))
    );
    assert!(apply_pack(dir.path(), &options).is_err());
    assert!(!dir.path().join("communication/auto-pack.yaml").exists());
}

#[test]
fn unrouted_signal_does_not_leave_an_orphan_pdu() {
    let dir = two_node_project("", "  []", 16, 20);
    let options = PackOptions::default();
    let plan = suggest_pack(dir.path(), &options).unwrap();
    assert!(plan.has_conflicts);
    assert!(plan.entities.is_empty() && plan.file_patches.is_empty());
    assert!(apply_pack(dir.path(), &options).is_err());
}

const TAPS: &str =
    "  - {id: l1, name: Sender, from_node: node-sensor, network: net-test, domain: domain-adas}
  - {id: l2, name: Receiver, from_node: node-zcu, network: net-test, domain: domain-platform}";

#[test]
fn incomplete_target_blocks_apply_even_when_unpacked_rule_is_off() {
    let dir = two_node_project("networks:
  - {id: net-test, name: CAN, technology: can_fd, topology: bus, max_bandwidth_mbps: 5, domain: domain-adas}", TAPS, 8, 20);
    let manifest = dir.path().join("arction.yaml");
    fs::write(
        &manifest,
        format!(
            "{}\nrules: {{unpacked_interface: off}}\n",
            fs::read_to_string(&manifest).unwrap()
        ),
    )
    .unwrap();
    write_file(
        dir.path(),
        "communication/existing.yaml",
        "pdus:
  - id: pdu-existing
    name: Variable
    length_kind: variable
    max_length_bytes: 64
    mappings: [{interface: if-test, start_bit: 0, byte_order: little_endian}]
",
    );
    let options = PackOptions::default();
    let plan = suggest_pack(dir.path(), &options).unwrap();
    assert_eq!(plan.remaining_unpacked.len(), 1);
    assert!(plan.has_conflicts && plan.conflict_messages.iter().any(|m| m.contains("if-test")));
    assert!(apply_pack(dir.path(), &options).is_err());
}

#[test]
fn vlan_pool_exhaustion_never_reuses_another_nodes_unicast_ip() {
    for subnet in ["10.10.0.1/32", "10.10.0.0/31", "10.10.0.0/30"] {
        let dir = TempDir::new().unwrap();
        write_ethernet_gateway_fixture(dir.path());
        let net = dir.path().join("physical/networks/nets.yaml");
        fs::write(
            &net,
            fs::read_to_string(&net)
                .unwrap()
                .replace("10.10.0.0/24", subnet),
        )
        .unwrap();
        let sockets = dir.path().join("communication/existing.yaml");
        let text = fs::read_to_string(&sockets).unwrap();
        if subnet.ends_with("/32") {
            fs::remove_file(sockets).unwrap();
        } else {
            let other = if subnet.ends_with("/31") {
                "10.10.0.0"
            } else {
                "10.10.0.2"
            };
            fs::write(
                sockets,
                text.replace("10.10.0.20", other)
                    .replace("10.10.0.10", "10.10.0.1"),
            )
            .unwrap();
        }
        let options = PackOptions {
            interface_ids: Some(vec!["if-cam-media".into()]),
            target_file: None,
        };
        let plan = suggest_pack(dir.path(), &options).unwrap();
        assert!(
            plan.conflict_messages
                .iter()
                .any(|m| m.contains("ip_pool_exhausted")),
            "{subnet}: {:?}",
            plan.conflict_messages
        );
        assert!(!plan.draft_yaml.contains("socket_connections"));
        assert!(apply_pack(dir.path(), &options).is_err());
    }
}

const SHARED_ETH: &str = "networks:
  - {id: net-test, name: Ethernet, technology: automotive_ethernet_10g, topology: switched, max_bandwidth_mbps: 10000, domain: domain-adas}";

#[test]
fn shared_ethernet_taps_are_one_ip_segment() {
    let dir = two_node_project(SHARED_ETH, TAPS, 16, 20);
    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    assert!(!plan.has_conflicts, "{:?}", plan.conflict_messages);
    let draft: arction_core::model::CommunicationFile =
        serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert_eq!(draft.socket_connections.len(), 1);
    let socket = &draft.socket_connections[0];
    assert_eq!(socket.network.as_deref(), Some("net-test"));
    assert_eq!(socket.provider.node, "node-sensor");
    assert_eq!(socket.consumers[0].node, "node-zcu");
    assert!(plan.remaining_unpacked.is_empty());
}

#[test]
fn shared_pdu_is_sent_and_charged_once_on_the_same_route() {
    let dir = two_node_project(SHARED_ETH, TAPS, 16, 20);
    write_file(dir.path(),"logical/second.yaml","interfaces:
  - {id: if-second, name: Second, kind: signal, domain: domain-adas, producer: fn-sensor, consumers: [fn-zcu-a], payload_bytes: 16, rate_hz: 20}
");
    write_file(
        dir.path(),
        "communication/shared.yaml",
        "pdus:
  - id: pdu-shared
    name: Shared
    length_kind: fixed
    length_bytes: 32
    mappings:
      - {interface: if-test, start_bit: 0, byte_order: little_endian}
      - {interface: if-second, start_bit: 128, byte_order: little_endian}
",
    );
    let applied = apply_pack(dir.path(), &PackOptions::default()).unwrap();
    assert_eq!(applied.created_entities.len(), 1);
    assert_eq!(
        applied.created_entities[0].kind,
        EntityKind::SocketConnection
    );
    let report = check_project(dir.path());
    // 78 bytes per untagged datagram, 20 datagrams per second.
    assert!((report.budgets.network.networks["net-test"].avg_mbps - 0.01248).abs() < 1e-9);
}

const LIN: &str = "networks:
  - {id: net-test, name: LIN, technology: lin, topology: bus, max_bandwidth_mbps: 0.0192, domain: domain-adas}";

#[test]
fn tight_but_feasible_lin_period_is_not_rounded_out_of_range() {
    let dir = two_node_project(LIN, TAPS, 2, 210);
    let outcome = apply_pack(dir.path(), &PackOptions::default()).unwrap();
    assert_eq!(outcome.status, CheckStatus::Ok);
    let file: arction_core::model::CommunicationFile = serde_yaml_ng::from_str(
        &fs::read_to_string(dir.path().join("communication/auto-pack.yaml")).unwrap(),
    )
    .unwrap();
    let delay = file.schedule_tables[0].slots[0].delay_ms;
    assert!((4.6666666666..=4.761904762).contains(&delay));
}

#[test]
fn infeasible_lin_slot_is_rejected_before_schedule_creation() {
    let dir = two_node_project(LIN, TAPS, 2, 250);
    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    assert!(
        plan.has_conflicts
            && plan
                .conflict_messages
                .iter()
                .any(|m| m.contains("lin_rate_violation"))
    );
    assert!(!plan
        .entities
        .iter()
        .any(|e| e.kind == EntityKind::ScheduleTable));
}

#[test]
fn append_preserves_flow_comments_bom_and_crlf() {
    let dir = two_node_project(SHARED_ETH, TAPS, 16, 20);
    let rel = "communication/custom.yaml";
    let original = "\u{FEFF}pdus: [ # keep header\r\n  # hand-edited ]\r\n] # end\r\n";
    write_file(dir.path(), rel, original);
    let options = PackOptions {
        target_file: Some(rel.into()),
        ..Default::default()
    };
    let plan = suggest_pack(dir.path(), &options).unwrap();
    let content = &plan.file_patches[0].content;
    assert!(
        content.starts_with("\u{FEFF}pdus: [ # keep header\r\n  # hand-edited ]\r\n"),
        "{content:?}"
    );
    assert!(content.contains("] # end\r\n"));
    assert!(!content.replace("\r\n", "").contains('\n'));
    assert_eq!(
        apply_pack(dir.path(), &options).unwrap().status,
        CheckStatus::Ok
    );
    assert_eq!(&fs::read_to_string(dir.path().join(rel)).unwrap(), content);
}

#[test]
fn existing_flow_pdu_and_comments_survive_multiple_appends() {
    let dir = TempDir::new().unwrap();
    write_can_fixture(dir.path(), 2);
    let rel = "communication/existing.yaml";
    let original = fs::read_to_string(dir.path().join(rel)).unwrap();
    let frames = original.split_once("frames:").unwrap().1;
    let item = "{id: pdu-already-packed, name: Existing, length_kind: fixed, length_bytes: 4, mappings: [{interface: if-already-packed, start_bit: 0, byte_order: little_endian}]}";
    let source = format!("pdus: [\n  {item}  # existing ]\n  # notes\n] # end\nframes:{frames}");
    write_file(dir.path(), rel, &source);
    let options = PackOptions {
        target_file: Some(rel.into()),
        ..Default::default()
    };
    let result = apply_pack(dir.path(), &options).unwrap();
    assert!(result.remaining_unpacked.is_empty());
    let out = fs::read_to_string(dir.path().join(rel)).unwrap();
    assert!(out.contains(&format!("{item}  # existing ]\n  # notes\n")));
    assert!(out.contains("] # end"));
}

#[test]
fn no_subnet_fallback_exhaustion_is_a_conflict() {
    let dir = two_node_project(SHARED_ETH, TAPS, 16, 20);
    let mut nodes = String::from("nodes:\n");
    let mut links = String::from("links:\n");
    let mut functions = String::from("functions:\n");
    let mut allocations = String::from("function_allocations:\n");
    let mut consumers = Vec::new();
    // The local fallback range contains 245 addresses, including the provider.
    for n in 1..=245 {
        nodes.push_str(&format!(
            "  - {{id: node-{n}, name: N{n}, kind: ecu, domain: domain-adas}}\n"
        ));
        links.push_str(&format!("  - {{id: link-{n}, name: L{n}, from_node: node-{n}, network: net-test, domain: domain-adas}}\n"));
        functions.push_str(&format!(
            "  - {{id: fn-{n}, name: F{n}, domain: domain-adas}}\n"
        ));
        allocations.push_str(&format!(
            "  - {{id: a-{n}, function: fn-{n}, node: node-{n}, domain: domain-adas}}\n"
        ));
        consumers.push(format!("fn-{n}"));
    }
    write_file(dir.path(), "physical/nodes/extra.yaml", &nodes);
    write_file(dir.path(), "physical/networks/extra.yaml", &links);
    write_file(dir.path(), "allocations/extra.yaml", &allocations);
    functions.push_str(&format!("interfaces:\n  - {{id: if-many, name: Broadcast, kind: service, domain: domain-adas, producer: fn-sensor, consumers: [{}], avg_mbps: 1.0, peak_mbps: 2.0}}\n", consumers.join(", ")));
    write_file(dir.path(), "logical/extra.yaml", &functions);
    let plan = suggest_pack(
        dir.path(),
        &PackOptions {
            interface_ids: Some(vec!["if-many".into()]),
            target_file: None,
        },
    )
    .unwrap();
    assert!(plan
        .conflict_messages
        .iter()
        .any(|m| m.contains("ip_pool_exhausted")));
    assert!(plan.entities.is_empty());
}

#[test]
fn confirmation_is_bound_to_the_scope_and_project_inputs() {
    let dir = two_node_project(SHARED_ETH, TAPS, 16, 20);
    let options = PackOptions::default();
    let plan = suggest_pack(dir.path(), &options).unwrap();
    let confirm = |opts: &PackOptions| {
        arction_core::apply_pack_guarded(dir.path(), opts, None, Some(&plan.plan_revision))
    };
    let other = PackOptions {
        target_file: Some("communication/other.yaml".into()),
        ..Default::default()
    };
    assert!(matches!(confirm(&other), Err(PackError::StalePreview)));
    let inputs = dir.path().join("logical/signals.yaml");
    fs::write(
        &inputs,
        fs::read_to_string(&inputs)
            .unwrap()
            .replace("Measurement", "Edited"),
    )
    .unwrap();
    assert!(matches!(confirm(&options), Err(PackError::StalePreview)));
    assert!(!dir.path().join("communication/other.yaml").exists());
    assert!(!dir.path().join("communication/auto-pack.yaml").exists());
}

#[test]
fn independent_link_with_no_matching_vlan_catalog_does_not_panic() {
    let dir = two_node_project("", DIRECT_LINK, 16, 20);
    let inputs = dir.path().join("logical/signals.yaml");
    let mut signal = fs::read_to_string(&inputs).unwrap();
    signal.push_str("    vlan_id: 999\n");
    fs::write(&inputs, signal).unwrap();
    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    assert_eq!(plan.ordered_interface_ids, vec!["if-test"]);
    assert!(!dir.path().join("communication/auto-pack.yaml").exists());
}

#[test]
fn suggest_pack_avoids_derived_diagnostic_cantp_can_ids() {
    // Reproduce F6: existing frame uses 0x105; next free CAN ID would be 0x106,
    // which is occupied by node-target's derived UDS CAN-TP physical_request_id.
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write_file(root, "arction.yaml", "schema_version: 2\n");
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - {id: team-adas, name: ADAS}\ndomains:\n  - {id: domain-adas, name: ADAS, default_owner: team-adas}\n",
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        concat!(
            "nodes:\n",
            "  - id: node-tester\n",
            "    name: Tester\n",
            "    kind: ecu\n",
            "    domain: domain-adas\n",
            "    diagnostics:\n",
            "      role: tester\n",
            "      cantp: {physical_request_id: 0x700, functional_request_id: 0x7DF, response_id: 0x708}\n",
            "  - id: node-radar\n",
            "    name: Radar\n",
            "    kind: sensor\n",
            "    domain: domain-adas\n",
            "    diagnostics:\n",
            "      role: node\n",
            "      cantp: {physical_request_id: 0x106, response_id: 0x10E}\n",
            "  - id: node-zcu\n",
            "    name: ZCU\n",
            "    kind: ecu\n",
            "    domain: domain-adas\n",
        ),
    );
    write_file(
        root,
        "physical/networks/can.yaml",
        concat!(
            "networks:\n",
            "  - id: net-can\n",
            "    name: Front CAN-FD\n",
            "    technology: can_fd\n",
            "    max_bandwidth_mbps: 5.0\n",
            "    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}\n",
            "    domain: domain-adas\n",
            "links:\n",
            "  - {id: link-tester, name: Tester Tap, from_node: node-tester, network: net-can, max_bandwidth_mbps: 5.0, domain: domain-adas}\n",
            "  - {id: link-radar, name: Radar Tap, from_node: node-radar, network: net-can, max_bandwidth_mbps: 5.0, domain: domain-adas}\n",
            "  - {id: link-zcu, name: ZCU Tap, from_node: node-zcu, network: net-can, max_bandwidth_mbps: 5.0, domain: domain-adas}\n",
        ),
    );
    write_file(
        root,
        "logical/signals.yaml",
        concat!(
            "functions:\n",
            "  - {id: fn-radar, name: Radar, domain: domain-adas}\n",
            "  - {id: fn-zcu, name: ZCU, domain: domain-adas}\n",
            "interfaces:\n",
            "  - {id: if-existing, name: Existing, kind: signal, domain: domain-adas, producer: fn-radar, consumers: [fn-zcu], payload_bytes: 8, rate_hz: 20}\n",
            "  - {id: if-new, name: New, kind: signal, domain: domain-adas, producer: fn-zcu, consumers: [fn-radar], payload_bytes: 8, rate_hz: 20}\n",
        ),
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        concat!(
            "function_allocations:\n",
            "  - {id: alloc-radar, function: fn-radar, node: node-radar, domain: domain-adas}\n",
            "  - {id: alloc-zcu, function: fn-zcu, node: node-zcu, domain: domain-adas}\n",
        ),
    );
    write_file(
        root,
        "communication/existing.yaml",
        concat!(
            "pdus:\n",
            "  - id: pdu-existing\n",
            "    name: Existing PDU\n",
            "    length_kind: fixed\n",
            "    length_bytes: 8\n",
            "    mappings:\n",
            "      - {interface: if-existing, start_bit: 0, byte_order: little_endian}\n",
            "frames:\n",
            "  - id: frame-existing\n",
            "    name: Existing Frame\n",
            "    network: net-can\n",
            "    pdu: pdu-existing\n",
            "    length_bytes: 8\n",
            "    can_id: 0x105\n",
            "    id_format: standard\n",
            "    fd: true\n",
            "    brs: true\n",
            "    send_type: cyclic\n",
            "    cycle_ms: 50\n",
            "    transmitter: node-radar\n",
        ),
    );

    let plan = suggest_pack(root, &PackOptions::default()).expect("suggest_pack");
    assert!(
        !plan.has_conflicts,
        "auto-pack must avoid diagnostic CAN-TP ID 0x106 without conflicts, got: {:?}",
        plan.conflict_messages
    );
    let assigned_id = plan
        .draft_yaml
        .lines()
        .find(|l| l.trim_start().starts_with("can_id:"))
        .expect("drafted frame must have can_id");
    assert!(
        !assigned_id.contains("262") && !assigned_id.contains("0x106"),
        "auto-pack must skip diagnostic CAN-TP ID 0x106 (262), got: {assigned_id}"
    );
}

#[test]
fn extending_a_switched_route_reuses_the_producer_and_keeps_the_existing_socket() {
    let dir = two_node_project("", r#"  - {id: trunk, name: Trunk, ethernet: {}, from_node: node-sensor, to_node: sw, max_bandwidth_mbps: 1000, domain: domain-adas}
  - {id: branch, name: Branch, ethernet: {}, from_node: sw, to_node: node-zcu, max_bandwidth_mbps: 1000, domain: domain-adas}
  - {id: extra, name: Extra, ethernet: {}, from_node: sw, to_node: rear, max_bandwidth_mbps: 1000, domain: domain-adas}"#, 16, 20);
    let root = dir.path();
    write_file(root, "physical/nodes/more.yaml", "nodes:
  - {id: sw, name: Switch, kind: switch, domain: domain-adas}
  - {id: rear, name: Rear, kind: ecu, domain: domain-adas}
");
    let options = PackOptions::default();
    apply_pack(root, &options).unwrap();
    write_file(root, "logical/extra.yaml", "functions: [{id: rx, name: Receiver, domain: domain-adas}]");
    write_file(root, "allocations/extra.yaml", "function_allocations: [{id: alloc-rx, function: rx, node: rear, domain: domain-adas}]");
    let logical = root.join("logical/signals.yaml");
    fs::write(&logical, fs::read_to_string(&logical).unwrap().replace("[fn-zcu-a]", "[fn-zcu-a, rx]")).unwrap();
    let plan = suggest_pack(root, &options).unwrap();
    assert!(!plan.has_conflicts, "{:?}", plan.conflict_messages);
    let draft: arction_core::model::CommunicationFile = serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert_eq!(draft.socket_connections.len(), 1);
    let next = &draft.socket_connections[0];
    assert_eq!(next.provider.node, "node-sensor");
    assert_eq!(next.consumers.len(), 1);
    assert_eq!(next.consumers[0].node, "rear");
    apply_pack(root, &options).unwrap();
    let again = suggest_pack(root, &options).unwrap();
    assert!(!again.has_conflicts && again.entities.is_empty() && again.remaining_unpacked.is_empty());
}

fn split_fixed_project(network: &str) -> TempDir {
    let dir = two_node_project(network, TAPS, 8, 20);
    let path = dir.path().join("logical/signals.yaml");
    fs::write(&path, fs::read_to_string(&path).unwrap().replace("payload_bytes: 8\n    rate_hz: 20", "avg_mbps: 0.0032
    peak_mbps: 0.0032
    data_elements:
      - {id: first, name: First, type: uint, length_bits: 32}
      - {id: second, name: Second, type: uint, length_bits: 32}")).unwrap();
    write_file(dir.path(), "communication/pdus.yaml", "pdus:
  - {id: one, name: One, length_kind: fixed, length_bytes: 4, mappings: [{element: first, start_bit: 0, byte_order: little_endian}]}
  - {id: two, name: Two, length_kind: fixed, length_bytes: 4, mappings: [{element: second, start_bit: 0, byte_order: little_endian}]}
");
    dir
}

#[test]
fn split_fixed_auto_pack_can_uses_the_combined_period() {
    let dir = split_fixed_project(&LIN.replace("technology: lin", "technology: can").replace("0.0192", "1.0"));
    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    assert!(!plan.has_conflicts, "{:?} {:?}", plan.conflict_messages, check_project(dir.path()).problems);
    assert_eq!(plan.draft_yaml.matches("cycle_ms: 20").count(), 2, "{}", plan.draft_yaml);
}

#[test]
fn split_fixed_auto_pack_lin_fits_both_frames_in_one_period() {
    let dir = split_fixed_project(LIN);
    let plan = suggest_pack(dir.path(), &PackOptions::default()).unwrap();
    let draft: arction_core::model::CommunicationFile = serde_yaml_ng::from_str(&plan.draft_yaml).unwrap();
    assert_eq!(draft.schedule_tables.len(), 1);
    assert_eq!(draft.schedule_tables[0].slots.len(), 2);
    assert!(!plan.has_conflicts, "{:?}", plan.conflict_messages);
}
