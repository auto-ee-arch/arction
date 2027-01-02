use arction_core::{build_pages_bundle, check_project, generate_schemas};
use std::fs;
use tempfile::tempdir;

const DEFAULT_NETWORKS: &str = r#"networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 10000
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: ADAS, subnet: 10.10.0.0/24}
        - {id: 20, name: Cockpit, subnet: 10.20.0.0/24}
links:
  - {id: link-ccu, name: CCU, from_node: node-ccu, from_port: eth0, to_node: node-sw, to_port: p0, ethernet: {allowed_vlans: [10, 20]}, max_bandwidth_mbps: 10000, domain: domain-platform}
  - {id: link-zcu-f, name: ZCU-F, from_node: node-zcu-f, from_port: eth0, to_node: node-sw, to_port: p1, ethernet: {allowed_vlans: [10]}, max_bandwidth_mbps: 2500, domain: domain-platform}
  - {id: link-zcu-r, name: ZCU-R, from_node: node-zcu-r, from_port: eth0, to_node: node-sw, to_port: p2, ethernet: {allowed_vlans: [10]}, max_bandwidth_mbps: 2500, domain: domain-platform}
  - {id: link-hmi, name: Display, from_node: node-hmi, from_port: eth0, to_node: node-sw, to_port: p3, max_bandwidth_mbps: 1000, domain: domain-cockpit}
"#;

fn service_project(version: u32, comm_yaml: &str) -> tempfile::TempDir {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("arction.yaml"), format!("schema_version: {version}\n")).unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"teams:
  - {id: team-platform, name: Platform}
  - {id: team-cockpit, name: Cockpit}
  - {id: team-body, name: Body}
  - {id: team-override, name: Override}
domains:
  - {id: domain-platform, name: Platform, default_owner: team-platform}
  - {id: domain-cockpit, name: Cockpit, default_owner: team-cockpit}
  - {id: domain-body, name: Body, default_owner: team-body}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/services.yaml"),
        r#"functions:
  - {id: fn-hmi, name: Cluster HMI, domain: domain-cockpit}
  - {id: fn-display, name: Display Render, domain: domain-cockpit}
  - {id: fn-front-body, name: Front Body Manager, domain: domain-body}
  - {id: fn-rear-body, name: Rear Body Manager, domain: domain-body}
  - {id: fn-nav, name: Navigation, domain: domain-cockpit}
interfaces:
  - id: if-display-svc
    name: Display Composition Service
    kind: service
    domain: domain-cockpit
    producer: fn-hmi
    consumers: [fn-display]
    vlan_id: 20
    avg_mbps: 100.0
    peak_mbps: 200.0
  - id: if-body-svc
    name: Vehicle Body State Service
    kind: service
    domain: domain-body
    producer: fn-front-body
    consumers: [fn-hmi, fn-rear-body]
    vlan_id: 10
    avg_mbps: 2.5
    peak_mbps: 5.0
  - id: if-intra-svc
    name: Intra-Node Nav Overlay
    kind: service
    domain: domain-cockpit
    producer: fn-nav
    consumers: [fn-hmi]
    avg_mbps: 10.0
    peak_mbps: 20.0
  - id: if-signal-sample
    name: Sample Signal
    kind: signal
    domain: domain-body
    producer: fn-front-body
    consumers: [fn-hmi]
    vlan_id: 10
    payload_bytes: 32
    rate_hz: 100.0
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(
        root.join("physical/nodes/nodes.yaml"),
        r#"nodes:
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10, tagged_vlans: [20]}, max_bandwidth_mbps: 10000}
  - id: node-sw
    name: Central Switch
    kind: switch
    domain: domain-platform
    ports:
      - {id: p0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10, tagged_vlans: [20]}, max_bandwidth_mbps: 10000}
      - {id: p1, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 2500}
      - {id: p2, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 2500}
      - {id: p3, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 20}, max_bandwidth_mbps: 1000}
  - id: node-zcu-f
    name: Front ZCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 2500}
  - id: node-zcu-r
    name: Rear ZCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 2500}
  - id: node-hmi
    name: Cabin Display
    kind: actuator
    domain: domain-cockpit
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 20}, max_bandwidth_mbps: 1000}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(root.join("physical/networks/eth.yaml"), DEFAULT_NETWORKS).unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(
        root.join("allocations/alloc.yaml"),
        r#"function_allocations:
  - {id: alloc-hmi, function: fn-hmi, node: node-ccu, domain: domain-cockpit}
  - {id: alloc-nav, function: fn-nav, node: node-ccu, domain: domain-cockpit}
  - {id: alloc-display, function: fn-display, node: node-hmi, domain: domain-cockpit}
  - {id: alloc-front-body, function: fn-front-body, node: node-zcu-f, domain: domain-body}
  - {id: alloc-rear-body, function: fn-rear-body, node: node-zcu-r, domain: domain-body}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::write(root.join("communication/services.yaml"), comm_yaml).unwrap();
    dir
}

#[test]
fn valid_someip_and_dds_service_bindings_inherit_owner_and_export_schema_without_socket_variant() {
    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-display-someip
    name: Display Composition SOME/IP
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - {node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp, major_version: 1}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
      sd: {multicast_ip: 224.244.224.245, port: 30490, ttl_s: 3, initial_delay_ms: 100, cyclic_offer_ms: 1000}
      methods:
        - {id: 0x0001, name: SetLayout, kind: request_response, avg_mbps: 10.0, peak_mbps: 20.0}
      events:
        - {id: 0x8001, name: FrameReady, avg_mbps: 90.0, peak_mbps: 180.0}
      eventgroups:
        - {id: 1, name: DisplayEvents, events: [0x8001], multicast_ip: 239.20.0.1, multicast_port: 30511}
  - id: sb-body-dds
    name: Body State DDS
    interface: if-body-svc
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
      - {node: node-zcu-r, ip: 10.10.0.21, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/BodyState
          type_name: BodyStateMsg
          qos: {reliability: reliable, durability: transient_local, history: keep_last, depth: 10, deadline_ms: 50, latency_budget_ms: 10}
          readers:
            - {node: node-ccu, qos: {reliability: reliable, durability: transient_local, history: keep_last, depth: 5, deadline_ms: 100}}
            - {node: node-zcu-r, qos: {reliability: best_effort, durability: volatile, history: keep_last, depth: 1, deadline_ms: 200}}
          avg_mbps: 2.5
          peak_mbps: 5.0
"#,
    );

    fs::write(
        dir.path().join("arction.yaml"),
        "schema_version: 2\nrules:\n  unpacked_interface: off\n",
    )
    .unwrap();
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "problems: {:#?}", report.problems);
    assert_eq!(
        report.resolved_owners.get("sb-display-someip").map(String::as_str),
        Some("team-cockpit")
    );
    assert_eq!(
        report.resolved_owners.get("sb-body-dds").map(String::as_str),
        Some("team-body")
    );

    let bundle = build_pages_bundle(dir.path()).expect("build pages bundle");
    assert_eq!(bundle.model.service_bindings.len(), 2);

    let comm_schema = generate_schemas()
        .into_iter()
        .find(|s| s.filename == "communication.schema.json")
        .expect("communication.schema.json")
        .schema;
    let proto_enum = comm_schema["definitions"]["ServiceBinding"]["properties"]["protocol"]["enum"]
        .as_array()
        .expect("ServiceBinding protocol enum");
    let vals: Vec<&str> = proto_enum.iter().filter_map(|v| v.as_str()).collect();
    assert_eq!(vals, vec!["someip", "dds"]);
    assert!(!vals.contains(&"socket"));
}

#[test]
fn v1_rejects_service_bindings_and_v2_rejects_socket_protocol_variant() {
    let v1_dir = service_project(
        1,
        r#"service_bindings:
  - id: sb-v1
    name: Legacy Binding
    interface: if-display-svc
    protocol: someip
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
    someip: {service_id: 1, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
"#,
    );
    let v1_report = check_project(v1_dir.path());
    assert!(
        v1_report.problems.iter().any(|p| p.code == "requires_schema_v2"),
        "expected requires_schema_v2: {:#?}",
        v1_report.problems
    );

    let socket_proto_dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-bad-proto
    name: Invalid Socket Binding
    interface: if-display-svc
    protocol: socket
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
"#,
    );
    let bad_report = check_project(socket_proto_dir.path());
    assert!(
        bad_report.problems.iter().any(|p| p.code == "yaml_parse_error"),
        "expected yaml_parse_error for protocol: socket: {:#?}",
        bad_report.problems
    );
}

#[test]
fn rejects_dual_bindings_mixed_blocks_signal_target_and_intra_node_service() {
    let dual_dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-one
    name: Display SOME/IP
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
    someip: {service_id: 0x1001, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
  - id: sb-two
    name: Display DDS Duplicate
    interface: if-display-svc
    protocol: dds
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 7400, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
    dds:
      domain_id: 0
      topics: [{name: Display/Frame, type_name: FrameMsg, qos: {reliability: reliable, durability: volatile}}]
  - id: sb-mixed
    name: Mixed Blocks
    interface: if-body-svc
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 30520, l4_protocol: udp}
    consumers: [{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}]
    someip: {service_id: 0x1002, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
    dds:
      domain_id: 1
      topics: [{name: Body/State, type_name: BodyMsg, qos: {reliability: reliable, durability: volatile}}]
  - id: sb-on-signal
    name: Signal Target
    interface: if-signal-sample
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7401, l4_protocol: udp}
    consumers: [{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}]
    dds:
      domain_id: 2
      topics: [{name: Sig/Sample, type_name: SigMsg, qos: {reliability: best_effort, durability: volatile}}]
  - id: sb-intra
    name: Intra-Node Target
    interface: if-intra-svc
    protocol: dds
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 7402, l4_protocol: udp}
    consumers: [{node: node-ccu, ip: 10.20.0.10, l4_port: dynamic, l4_protocol: udp}]
    dds:
      domain_id: 3
      topics: [{name: Nav/Overlay, type_name: NavMsg, qos: {reliability: reliable, durability: volatile}}]
"#,
    );
    let report = check_project(dual_dir.path());
    let codes: Vec<&str> = report.problems.iter().map(|p| p.code.as_str()).collect();
    assert!(codes.contains(&"duplicate_service_binding"), "codes: {codes:?}");
    assert!(codes.contains(&"conflicting_service_binding_protocol"), "codes: {codes:?}");
    assert!(codes.contains(&"invalid_service_binding_interface"), "codes: {codes:?}");
    assert!(codes.contains(&"intra_node_service_binding"), "codes: {codes:?}");
}

#[test]
fn validates_someip_ids_eventgroups_service_instance_uniqueness_and_major_version() {
    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-display
    name: Display SOME/IP
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp, major_version: 2}
    consumers:
      - {node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp, major_version: 3}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
      methods:
        - {id: 0x8000, name: BadMethodId}
      events:
        - {id: 0x7FFF, name: BadEventId}
      fields:
        - {name: BadField, getter_id: 0x8001, notifier_id: 0x0010}
      eventgroups:
        - {id: 1, name: BadGroup, events: [0x9999]}
  - id: sb-body-dup-id
    name: Duplicate Service/Instance ID
    interface: if-body-svc
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 30520, l4_protocol: tcp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: tcp
"#,
    );
    let report = check_project(dir.path());
    let codes: Vec<&str> = report.problems.iter().map(|p| p.code.as_str()).collect();
    assert!(codes.contains(&"duplicate_someip_service_instance"), "codes: {codes:?}");
    assert!(codes.contains(&"invalid_someip_method_id"), "codes: {codes:?}");
    assert!(codes.contains(&"invalid_someip_event_id"), "codes: {codes:?}");
    assert!(codes.contains(&"unknown_someip_event_reference"), "codes: {codes:?}");
    assert!(codes.contains(&"someip_major_version_mismatch"), "codes: {codes:?}");
    assert!(codes.contains(&"someip_transport_mismatch"), "codes: {codes:?}");
}

#[test]
fn validates_dds_rxo_reliability_durability_and_deadline_compatibility() {
    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-body-dds-bad-qos
    name: Body DDS Incompatible QoS
    interface: if-body-svc
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
      - {node: node-zcu-r, ip: 10.10.0.21, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/BodyState
          type_name: BodyStateMsg
          qos:
            reliability: best_effort
            durability: volatile
            history: keep_last
            depth: 10
            deadline_ms: 100
          readers:
            - node: node-ccu
              qos:
                reliability: reliable
                durability: transient_local
                history: keep_last
                depth: 5
                deadline_ms: 50
            - node: node-hmi
              qos:
                reliability: best_effort
                durability: volatile
"#,
    );
    let report = check_project(dir.path());
    let codes: Vec<&str> = report.problems.iter().map(|p| p.code.as_str()).collect();
    assert!(codes.contains(&"dds_rxo_reliability_incompatible"), "codes: {codes:?}");
    assert!(codes.contains(&"dds_rxo_durability_incompatible"), "codes: {codes:?}");
    assert!(codes.contains(&"dds_rxo_deadline_incompatible"), "codes: {codes:?}");
    assert!(codes.contains(&"unknown_dds_reader_node"), "codes: {codes:?}");
}

#[test]
fn validates_shared_addressing_with_sockets_eventgroup_multicast_and_member_bandwidth_sum() {
    let dir = service_project(
        2,
        r#"pdus:
  - {id: pdu-sig, name: Sample PDU, length_kind: fixed, length_bytes: 32, mappings: [{interface: if-signal-sample, start_bit: 0, byte_order: little_endian}]}
socket_connections:
  - id: sock-sig
    name: Sample Socket
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-sig]
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 30520}
    consumers: [{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}]
service_bindings:
  - id: sb-body-conflicts
    name: Body Conflicts
    interface: if-body-svc
    protocol: someip
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 30520, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.99, l4_port: dynamic, l4_protocol: udp}
      - {node: node-hmi, ip: 10.99.0.5, l4_port: dynamic, l4_protocol: udp}
    someip:
      service_id: 0x2001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
      events:
        - {id: 0x8001, name: BodyEvt, avg_mbps: 1.0, peak_mbps: 1.0}
      eventgroups:
        - {id: 1, name: BodyGrp, events: [0x8001], multicast_ip: 239.10.0.1, multicast_port: 30521}
"#,
    );
    let report = check_project(dir.path());
    let codes: Vec<&str> = report.problems.iter().map(|p| p.code.as_str()).collect();
    assert!(codes.contains(&"duplicate_provider_endpoint"), "codes: {codes:?}");
    assert!(codes.contains(&"node_vlan_ip_conflict"), "codes: {codes:?}");
    assert!(codes.contains(&"ip_outside_vlan_subnet"), "codes: {codes:?}");
    assert!(codes.contains(&"endpoint_not_on_route"), "codes: {codes:?}");
    assert!(codes.contains(&"multicast_vlan_unreachable"), "codes: {codes:?}");
    assert!(codes.contains(&"service_bandwidth_sum_mismatch"), "codes: {codes:?}");
}

#[test]
fn packed_service_bindings_clear_partially_packed_and_keep_traceability_acyclic() {
    let dir = service_project(
        2,
        r#"pdus:
  - {id: pdu-sig, name: Sample PDU, length_kind: fixed, length_bytes: 32, mappings: [{interface: if-signal-sample, start_bit: 0, byte_order: little_endian}]}
socket_connections:
  - id: sock-sig
    name: Sample Socket
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-sig]
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: dynamic}
    consumers: [{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}]
service_bindings:
  - id: sb-display-someip
    name: Display SOME/IP
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
    someip: {service_id: 0x1001, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
  - id: sb-body-dds
    name: Body DDS
    interface: if-body-svc
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
      - {node: node-zcu-r, ip: 10.10.0.21, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics: [{name: Vehicle/BodyState, type_name: BodyStateMsg, qos: {reliability: reliable, durability: volatile}}]
"#,
    );
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "problems: {:#?}", report.problems);
    assert!(
        !report.problems.iter().any(|p| p.code == "partially_packed"),
        "all cross-Node interfaces are packed, should not emit partially_packed: {:#?}",
        report.problems
    );
    // Verify service bandwidth is charged once (not double-counted):
    // if-display-svc (100/200) + if-body-svc (2.5/5.0) + sock-sig (82 B * 8 * 100 Hz = 0.0656 Mbps)
    let eth = &report.budgets.network.networks["net-eth"];
    assert!((eth.avg_mbps - 102.5656).abs() < 0.01, "avg={}", eth.avg_mbps);
    assert!((eth.peak_mbps - 205.0656).abs() < 0.01, "peak={}", eth.peak_mbps);

    // Verify ADR 0016 bottom-up traceability: Network -> ServiceBinding -> Interface -> Consumer
    let bundle = build_pages_bundle(dir.path()).expect("bundle");
    let sb_trace = &bundle.traceability["sb-display-someip"];
    assert!(sb_trace.upstream.contains(&"net-eth".to_string()));
    assert!(sb_trace.downstream.contains(&"if-display-svc".to_string()));
    assert!(!sb_trace.upstream.contains(&"if-display-svc".to_string()));
    assert!(!sb_trace.downstream.contains(&"net-eth".to_string()));
}

#[test]
fn validates_dds_infinite_deadline_keep_all_depth_topic_bandwidth_and_someip_field_notifier_and_owner_override() {
    // 1) DDS infinite writer deadline vs finite reader, keep_all+depth, and DDS topic bandwidth mismatch
    let dds_bad = service_project(
        2,
        r#"service_bindings:
  - id: sb-body-dds
    name: Body DDS Edge Cases
    interface: if-body-svc
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: dynamic, l4_protocol: tcp}
    consumers:
      - {node: node-ccu, ip: 239.10.0.5, l4_port: dynamic, l4_protocol: tcp}
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/BodyState
          type_name: BodyStateMsg
          qos: {reliability: reliable, durability: volatile, history: keep_all, depth: 5}
          readers:
            - {node: node-ccu, qos: {reliability: reliable, durability: volatile, deadline_ms: 50}}
          avg_mbps: 1.0
          peak_mbps: 2.0
"#,
    );
    let report = check_project(dds_bad.path());
    let codes: Vec<&str> = report.problems.iter().map(|p| p.code.as_str()).collect();
    assert!(codes.contains(&"dynamic_server_port"), "codes: {codes:?}");
    assert!(codes.contains(&"tcp_multicast_forbidden"), "codes: {codes:?}");
    assert!(codes.contains(&"invalid_dds_qos"), "codes: {codes:?}");
    assert!(codes.contains(&"dds_rxo_deadline_incompatible"), "codes: {codes:?}");
    assert!(codes.contains(&"service_bandwidth_sum_mismatch"), "codes: {codes:?}");

    // 2) SOME/IP field notifier_id valid in eventgroup + explicit owner override
    let someip_ok = service_project(
        2,
        r#"service_bindings:
  - id: sb-display-field
    name: Display Field Notifier
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    owner: team-override
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - {node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}
    someip:
      service_id: 0x1002
      instance_id: 1
      major_version: 1
      minor_version: 2
      transport: udp
      fields:
        - {name: Brightness, getter_id: 0x0001, setter_id: 0x0002, notifier_id: 0x8002, avg_mbps: 100.0, peak_mbps: 200.0}
      eventgroups:
        - {id: 1, name: BrightnessGroup, events: [0x8002]}
"#,
    );
    fs::write(
        someip_ok.path().join("arction.yaml"),
        "schema_version: 2\nrules:\n  unpacked_interface: off\n",
    )
    .unwrap();
    let ok_report = check_project(someip_ok.path());
    assert_eq!(ok_report.summary.errors, 0, "problems: {:#?}", ok_report.problems);
    assert_eq!(
        ok_report.resolved_owners.get("sb-display-field").map(String::as_str),
        Some("team-override")
    );
}

#[test]
fn service_binding_mutations_preserve_comments_with_minimal_diff() {
    use arction_core::model::{
        DdsConfig, DdsDurability, DdsHistory, DdsQos, DdsReliability, DdsTopic, L4Port,
        ServiceBinding, ServiceEndpoint, ServiceProtocol, SocketProtocol,
    };
    use arction_core::{create_entity, delete_entity, patch_entity, EntityRecord, FieldPatch};

    let dir = service_project(
        2,
        r#"# Service bindings header comment
service_bindings:
  # Existing SOME/IP comment
  - id: sb-display-someip
    name: Display SOME/IP # inline name comment
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - {node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
"#,
    );

    let dds_binding = EntityRecord::ServiceBinding(ServiceBinding {
        id: "sb-body-dds".into(),
        name: "Body State DDS".into(),
        interface: "if-body-svc".into(),
        protocol: ServiceProtocol::Dds,
        network: Some("net-eth".into()),
        vlan_id: Some(10),
        priority: None,
        provider: ServiceEndpoint {
            node: "node-zcu-f".into(),
            ip: "10.10.0.20".into(),
            l4_port: L4Port::Fixed(7400),
            l4_protocol: SocketProtocol::Udp,
            major_version: None,
        },
        consumers: vec![ServiceEndpoint {
            node: "node-ccu".into(),
            ip: "10.10.0.10".into(),
            l4_port: L4Port::Dynamic,
            l4_protocol: SocketProtocol::Udp,
            major_version: None,
        }],
        someip: None,
        dds: Some(DdsConfig {
            domain_id: 0,
            topics: vec![DdsTopic {
                name: "Vehicle/BodyState".into(),
                type_name: "BodyStateMsg".into(),
                qos: DdsQos {
                    reliability: DdsReliability::Reliable,
                    durability: DdsDurability::TransientLocal,
                    history: Some(DdsHistory::KeepLast),
                    depth: Some(10),
                    deadline_ms: Some(50.0),
                    latency_budget_ms: None,
                },
                readers: vec![],
                avg_mbps: None,
                peak_mbps: None,
            }],
        }),
        owner: None,
    });

    create_entity(dir.path(), "communication/services.yaml", &dds_binding).expect("create DDS binding");
    let after_create = fs::read_to_string(dir.path().join("communication/services.yaml")).unwrap();
    assert!(after_create.contains("# Service bindings header comment"));
    assert!(after_create.contains("# Existing SOME/IP comment"));
    assert!(after_create.contains("# inline name comment"));
    assert!(after_create.contains("id: sb-body-dds"));

    patch_entity(
        dir.path(),
        "sb-display-someip",
        &[FieldPatch::set(["priority"], 5).unwrap()],
    )
    .expect("patch priority");
    let after_patch = fs::read_to_string(dir.path().join("communication/services.yaml")).unwrap();
    assert!(after_patch.contains("# inline name comment"));
    assert!(after_patch.contains("priority: 5"));

    delete_entity(dir.path(), "sb-body-dds").expect("delete DDS binding");
    let after_delete = fs::read_to_string(dir.path().join("communication/services.yaml")).unwrap();
    assert!(after_delete.contains("# Existing SOME/IP comment"));
    assert!(!after_delete.contains("sb-body-dds"));
}

#[test]
fn schema_dds_qos_keep_all_requires_history_and_dds_forbids_major_version() {
    let comm_schema = generate_schemas()
        .into_iter()
        .find(|s| s.filename == "communication.schema.json")
        .expect("communication.schema.json")
        .schema;

    // DdsQos `if` must include `"required": ["history"]` so omitting `history` while setting `depth` is valid.
    let qos_if = &comm_schema["definitions"]["DdsQos"]["allOf"][0]["if"];
    let req = qos_if["required"]
        .as_array()
        .expect("DdsQos keep_all `if` branch must declare required: [\"history\"]");
    assert!(
        req.iter().any(|v| v.as_str() == Some("history")),
        "DdsQos keep_all `if` must require history: {qos_if}"
    );

    // ServiceBinding protocol == dds `then` branch must forbid major_version on provider and consumers.
    let sb_all_of = comm_schema["definitions"]["ServiceBinding"]["allOf"]
        .as_array()
        .expect("ServiceBinding allOf");
    let dds_branch = sb_all_of
        .iter()
        .find(|rule| rule["if"]["properties"]["protocol"]["const"].as_str() == Some("dds"))
        .expect("DDS protocol allOf branch");
    assert_eq!(
        dds_branch["then"]["properties"]["provider"]["properties"]["major_version"],
        serde_json::Value::Bool(false),
        "DDS branch must forbid provider.major_version: {dds_branch}"
    );
    assert_eq!(
        dds_branch["then"]["properties"]["consumers"]["items"]["properties"]["major_version"],
        serde_json::Value::Bool(false),
        "DDS branch must forbid consumers[*].major_version: {dds_branch}"
    );
}

#[test]
fn does_not_duplicate_protocol_conflict_or_multicast_endpoint_errors() {
    // 1) Declaring both `someip` and `dds` emits exactly one `conflicting_service_binding_protocol`
    let both_blocks = service_project(
        2,
        r#"service_bindings:
  - id: sb-mixed
    name: Mixed Blocks
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - {node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
    dds:
      domain_id: 0
      topics: [{name: T, type_name: M, qos: {reliability: reliable, durability: volatile}}]
"#,
    );
    let report = check_project(both_blocks.path());
    let conflict_count = report
        .problems
        .iter()
        .filter(|p| p.code == "conflicting_service_binding_protocol")
        .count();
    assert_eq!(
        conflict_count, 1,
        "expected exactly 1 conflicting_service_binding_protocol, got {conflict_count}: {:#?}",
        report.problems
    );

    // 2) Multicast eventgroup + multicast SD must not duplicate `dangling_reference` or `endpoint_not_on_route`
    let mcast_dups = service_project(
        2,
        r#"service_bindings:
  - id: sb-mcast-errors
    name: Multicast Errors
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - {node: node-ghost, ip: 10.20.0.41, l4_port: dynamic, l4_protocol: udp}
      - {node: node-zcu-f, ip: 10.20.0.42, l4_port: dynamic, l4_protocol: udp}
    someip:
      service_id: 0x1002
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
      sd: {multicast_ip: 224.244.224.245, port: 30490, ttl_s: 3}
      events:
        - {id: 0x8001, name: Ev1}
        - {id: 0x8002, name: Ev2}
      eventgroups:
        - {id: 1, name: Eg1, events: [0x8001], multicast_ip: 239.20.0.1, multicast_port: 30511}
        - {id: 2, name: Eg2, events: [0x8002], multicast_ip: 239.20.0.2, multicast_port: 30512}
"#,
    );
    let mcast_report = check_project(mcast_dups.path());
    let dangling_count = mcast_report
        .problems
        .iter()
        .filter(|p| p.code == "dangling_reference" && p.message.contains("node-ghost"))
        .count();
    let off_route_count = mcast_report
        .problems
        .iter()
        .filter(|p| p.code == "endpoint_not_on_route" && p.message.contains("node-zcu-f"))
        .count();
    assert_eq!(
        dangling_count, 1,
        "expected exactly 1 dangling_reference for node-ghost, got {dangling_count}: {:#?}",
        mcast_report.problems
    );
    assert_eq!(
        off_route_count, 1,
        "expected exactly 1 endpoint_not_on_route for node-zcu-f, got {off_route_count}: {:#?}",
        mcast_report.problems
    );
}

#[test]
fn peak_only_service_interface_bandwidth_and_inherited_vlan_traceability() {
    // 1) Peak-only Service Interface has avg_mbps = 0.0 (matching network_budget::compute_avg_peak)
    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-peak-only
    name: Peak Only Service
    interface: if-peak-only
    protocol: dds
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/PeakOnly
          type_name: PeakOnlyMsg
          qos: {reliability: reliable, durability: volatile}
          avg_mbps: 0.0
          peak_mbps: 15.0
"#,
    );
    let logical_path = dir.path().join("logical/services.yaml");
    let mut logical = fs::read_to_string(&logical_path).unwrap();
    logical.push_str(
        r#"  - id: if-peak-only
    name: Peak Only Service Interface
    kind: service
    domain: domain-body
    producer: fn-front-body
    consumers: [fn-hmi]
    vlan_id: 10
    peak_mbps: 15.0
"#,
    );
    fs::write(&logical_path, logical).unwrap();

    fs::write(
        dir.path().join("arction.yaml"),
        "schema_version: 2\nrules:\n  unpacked_interface: off\n",
    )
    .unwrap();
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "problems: {:#?}", report.problems);

    // 2) When ServiceBinding omits explicit `network` and `vlan_id` and its Interface is unrouted,
    // pages_bundle traceability still resolves carrier Ethernet Network from Interface.vlan_id.
    fs::write(
        dir.path().join("physical/networks/eth.yaml"),
        r#"networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 10000
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: ADAS, subnet: 10.10.0.0/24}
links: []
"#,
    )
    .unwrap();
    let bundle = build_pages_bundle(dir.path()).expect("bundle");
    let sb_trace = &bundle.traceability["sb-peak-only"];
    assert!(
        sb_trace.upstream.contains(&"net-eth".to_string()),
        "expected net-eth in upstream traceability via inherited Interface.vlan_id: {sb_trace:#?}"
    );
}

#[test]
fn editing_single_consumer_topic_or_field_preserves_sibling_comments_and_key_order() {
    use arction_core::{patch_entity, FieldPatch};

    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-body-dds
    name: Body State DDS
    interface: if-body-svc
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      # First DDS consumer
      - node: node-ccu
        ip: 10.10.0.10
        l4_port: 7401
        l4_protocol: udp
      # Second DDS consumer comment must survive
      - l4_protocol: udp
        l4_port: dynamic
        ip: 10.10.0.21
        node: node-zcu-r # inline consumer comment
    dds:
      domain_id: 0
      topics:
        # First topic
        - name: Vehicle/DoorState
          type_name: DoorStateMsg
          qos:
            reliability: reliable
            durability: transient_local
        # Second topic comment must survive
        - type_name: WindowStateMsg
          name: Vehicle/WindowState # inline topic comment
          qos:
            durability: volatile
            reliability: best_effort
  - id: sb-display-someip
    name: Display SOME/IP
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - node: node-hmi
        ip: 10.20.0.40
        l4_port: dynamic
        l4_protocol: udp
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
      fields:
        # First field
        - name: Brightness
          getter_id: 0x0001
        # Second field comment must survive
        - setter_id: 0x0002
          name: Contrast # inline field comment
"#,
    );

    // 1. Patch first DDS consumer's l4_port -> second consumer comment & field order preserved.
    patch_entity(
        dir.path(),
        "sb-body-dds",
        &[FieldPatch::set(
            ["consumers"],
            serde_json::json!([
                {"node": "node-ccu", "ip": "10.10.0.10", "l4_port": 7499, "l4_protocol": "udp"},
                {"node": "node-zcu-r", "ip": "10.10.0.21", "l4_port": "dynamic", "l4_protocol": "udp"}
            ]),
        )
        .unwrap()],
    )
    .expect("patch consumers");

    let after_consumers = fs::read_to_string(dir.path().join("communication/services.yaml")).unwrap();
    assert!(after_consumers.contains("l4_port: 7499"), "{after_consumers}");
    assert!(
        after_consumers.contains("# Second DDS consumer comment must survive\n      - l4_protocol: udp\n        l4_port: dynamic\n        ip: 10.10.0.21\n        node: node-zcu-r # inline consumer comment"),
        "second consumer comment and key order must be preserved:\n{after_consumers}"
    );

    // 2. Patch first DDS topic's type_name -> second topic comment & field order preserved.
    patch_entity(
        dir.path(),
        "sb-body-dds",
        &[FieldPatch::set(
            ["dds"],
            serde_json::json!({
                "domain_id": 0,
                "topics": [
                    {
                        "name": "Vehicle/DoorState",
                        "type_name": "DoorStateV2Msg",
                        "qos": {"reliability": "reliable", "durability": "transient_local"}
                    },
                    {
                        "name": "Vehicle/WindowState",
                        "type_name": "WindowStateMsg",
                        "qos": {"reliability": "best_effort", "durability": "volatile"}
                    }
                ]
            }),
        )
        .unwrap()],
    )
    .expect("patch dds topics");

    let after_topics = fs::read_to_string(dir.path().join("communication/services.yaml")).unwrap();
    assert!(after_topics.contains("type_name: DoorStateV2Msg"), "{after_topics}");
    assert!(
        after_topics.contains("# Second topic comment must survive\n        - type_name: WindowStateMsg\n          name: Vehicle/WindowState # inline topic comment"),
        "second topic comment and key order must be preserved:\n{after_topics}"
    );

    // 3. Patch first SOME/IP field's getter_id -> second field comment & field order preserved.
    patch_entity(
        dir.path(),
        "sb-display-someip",
        &[FieldPatch::set(
            ["someip"],
            serde_json::json!({
                "service_id": 0x1001,
                "instance_id": 1,
                "major_version": 1,
                "minor_version": 0,
                "transport": "udp",
                "fields": [
                    {"name": "Brightness", "getter_id": 0x0010},
                    {"name": "Contrast", "setter_id": 0x0002}
                ]
            }),
        )
        .unwrap()],
    )
    .expect("patch someip fields");

    let after_fields = fs::read_to_string(dir.path().join("communication/services.yaml")).unwrap();
    assert!(after_fields.contains("getter_id: 16"), "{after_fields}");
    assert!(
        after_fields.contains("# Second field comment must survive\n        - setter_id: 0x0002\n          name: Contrast # inline field comment"),
        "second SOME/IP field comment and key order must be preserved:\n{after_fields}"
    );
}

#[test]
fn schema_enforces_u32_maximum_for_someip_ttl_s_and_dds_depth() {
    let comm_schema = generate_schemas()
        .into_iter()
        .find(|s| s.filename == "communication.schema.json")
        .expect("communication.schema.json")
        .schema;

    let ttl_max = comm_schema["definitions"]["SomeIpSdConfig"]["properties"]["ttl_s"]["maximum"]
        .as_u64();
    assert_eq!(
        ttl_max,
        Some(u32::MAX as u64),
        "SomeIpSdConfig.ttl_s must declare maximum: 4294967295"
    );

    let depth_max =
        comm_schema["definitions"]["DdsQos"]["properties"]["depth"]["maximum"].as_u64();
    assert_eq!(
        depth_max,
        Some(u32::MAX as u64),
        "DdsQos.depth must declare maximum: 4294967295"
    );
}

#[test]
fn service_binding_omitting_remote_consumer_fails_validation_and_stays_unpacked() {
    // if-body-svc has producer fn-front-body (node-zcu-f) and remote consumers
    // fn-hmi (node-ccu) + fn-rear-body (node-zcu-r).
    // Omitting node-zcu-r from sb-body-dds consumers MUST emit a validation error AND mark
    // if-body-svc as unpacked.
    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-body-dds
    name: Body State DDS
    interface: if-body-svc
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/BodyState
          type_name: BodyStateMsg
          qos: {reliability: reliable, durability: transient_local}
"#,
    );

    let report = check_project(dir.path());
    assert!(
        report.problems.iter().any(|p| {
            p.code == "missing_service_consumer"
                && p.entity_id.as_deref() == Some("sb-body-dds")
                && p.message.contains("node-zcu-r")
        }),
        "expected missing_service_consumer error mentioning node-zcu-r, got: {:#?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| {
            p.code == "unpacked_interface"
                && p.entity_id.as_deref() == Some("if-body-svc")
                && p.message.contains("node-zcu-r")
        }),
        "expected unpacked_interface for if-body-svc mentioning missing node-zcu-r, got: {:#?}",
        report.problems
    );

    let bundle = build_pages_bundle(dir.path()).expect("bundle");
    let unpacked = bundle.unpacked_interfaces.expect("v2 unpacked");
    assert!(
        unpacked
            .iter()
            .any(|u| u.interface_id == "if-body-svc"),
        "if-body-svc must appear in unpacked_interfaces when consumer node-zcu-r is missing: {unpacked:#?}"
    );
}

#[test]
fn inferred_vlans_keep_node_addresses_separate() {
    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-display
    name: Display
    interface: if-display-svc
    protocol: someip
    network: net-eth
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
    someip: {service_id: 1, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
  - id: sb-body
    name: Body
    interface: if-body-svc
    protocol: someip
    network: net-eth
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 30511, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
      - {node: node-zcu-r, ip: 10.10.0.21, l4_port: dynamic, l4_protocol: udp}
    someip: {service_id: 2, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
"#,
    );
    let path = dir.path().join("logical/services.yaml");
    let source = fs::read_to_string(&path).unwrap();
    fs::write(
        path,
        source
            .replace("    vlan_id: 10\n", "")
            .replace("    vlan_id: 20\n", ""),
    )
    .unwrap();
    let report = check_project(dir.path());
    assert_eq!(
        report.budgets.network.routes["if-display-svc"].vlan_id,
        Some(20)
    );
    assert_eq!(
        report.budgets.network.routes["if-body-svc"].vlan_id,
        Some(10)
    );
    assert!(!report
        .problems
        .iter()
        .any(|p| p.code == "node_vlan_ip_conflict"));
}

#[test]
fn reader_qos_edit_keeps_other_reader_comments_and_order() {
    use arction_core::{patch_entity, FieldPatch};
    let original = r#"service_bindings:
  - id: sb-body
    name: Body
    interface: if-body-svc
    protocol: dds
    provider: {node: node-zcu-f, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
      - {node: node-zcu-r, ip: 10.10.0.21, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics:
        - name: Door
          type_name: Status
          qos: {reliability: reliable, durability: volatile}
          readers:
            - node: node-ccu
              qos:
                reliability: reliable
                durability: volatile
                depth: 5 # CCU
            - node: node-zcu-r
              qos:
                reliability: reliable
                durability: volatile
                depth: 4 # rear
"#;
    let dir = service_project(2, original);
    let mut doc: serde_json::Value = serde_yaml_ng::from_str(original).unwrap();
    let dds = &mut doc["service_bindings"][0]["dds"];
    dds["topics"][0]["readers"][0]["qos"]["depth"] = 6.into();
    patch_entity(
        dir.path(),
        "sb-body",
        &[FieldPatch::set(["dds"], dds.clone()).unwrap()],
    )
    .unwrap();
    let updated = fs::read_to_string(dir.path().join("communication/services.yaml")).unwrap();
    assert_eq!(updated, original.replace("depth: 5", "depth: 6"));
}

#[test]
fn binding_provider_must_host_the_producer() {
    let dir = service_project(
        2,
        r#"service_bindings:
  - id: sb-display
    name: Display
    interface: if-display-svc
    protocol: someip
    provider: {node: node-hmi, ip: 10.20.0.40, l4_port: 30510, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
    someip: {service_id: 1, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
"#,
    );
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "invalid_service_provider"));
    let bundle = build_pages_bundle(dir.path()).unwrap();
    assert!(bundle
        .unpacked_interfaces
        .unwrap()
        .iter()
        .any(|u| u.interface_id == "if-display-svc"));
}

#[test]
fn can_only_service_cannot_be_packed_as_someip() {
    let dir = service_project(2, "service_bindings: []\n");
    let path = dir.path().join("logical/services.yaml");
    let source = fs::read_to_string(&path).unwrap();
    fs::write(path, source.replace("    vlan_id: 20\n", "")).unwrap();
    fs::write(
        dir.path().join("physical/networks/eth.yaml"),
        r#"networks:
  - {id: net-can, name: CAN, technology: can, max_bandwidth_mbps: 1}
links:
  - {id: link-ccu, name: CCU, from_node: node-ccu, network: net-can}
  - {id: link-hmi, name: HMI, from_node: node-hmi, network: net-can}
"#,
    )
    .unwrap();
    let plan = arction_core::suggest_pack(dir.path(), &Default::default()).unwrap();
    assert!(
        !plan.draft_yaml.contains("if-display-svc"),
        "{}",
        plan.draft_yaml
    );
    assert!(plan
        .conflict_messages
        .iter()
        .any(|m| m.contains("if-display-svc") && m.contains("Ethernet")));
    fs::write(
        dir.path().join("communication/services.yaml"),
        r#"service_bindings:
  - id: sb-display
    name: Display
    interface: if-display-svc
    protocol: someip
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers: [{node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}]
    someip: {service_id: 1, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
"#,
    )
    .unwrap();
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "invalid_service_route"));
    assert!(report.problems.iter().any(
        |p| p.code == "unpacked_interface" && p.entity_id.as_deref() == Some("if-display-svc")
    ));
}

const DISPLAY_BINDING: &str = r#"service_bindings:
  - id: sb-display
    name: Display
    interface: if-display-svc
    protocol: someip
    network: net-eth
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - {node: node-hmi, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp}
    someip: {service_id: 100, instance_id: 1, major_version: 1, minor_version: 0, transport: udp}
"#;

#[test]
fn transit_switch_is_not_a_service_consumer() {
    let dir = service_project(2, &DISPLAY_BINDING.replace("    someip:", "      - {node: node-sw, ip: 10.20.0.50, l4_port: dynamic, l4_protocol: udp}\n    someip:"));
    let report = check_project(dir.path());
    assert!(report.problems.iter().any(|p| p.code == "unexpected_service_consumer"
        && p.message.contains("node-sw")), "{:?}", report.problems);
    assert!(report.problems.iter().any(|p| p.code == "unpacked_interface"
        && p.entity_id.as_deref() == Some("if-display-svc") && p.message.contains("node-sw")));
}

#[test]
fn multicast_uses_the_selected_service_route() {
    let dir = service_project(2, &DISPLAY_BINDING.replace("10.20.0.40", "239.1.1.1").replace("l4_port: dynamic", "l4_port: 30511"));
    let root = dir.path();
    let logical = root.join("logical/services.yaml");
    fs::write(&logical, fs::read_to_string(&logical).unwrap().replace("    vlan_id: 20\n", "")).unwrap();
    let networks = root.join("physical/networks/eth.yaml");
    let parallel = "  - {id: pinned, name: Pinned, from_node: node-ccu, to_node: node-hmi, network: net-eth, ethernet: {allowed_vlans: [10]}, max_bandwidth_mbps: 1000, domain: domain-platform}\n";
    fs::write(&networks, format!("{DEFAULT_NETWORKS}{parallel}")).unwrap();
    fs::write(root.join("allocations/routes.yaml"), "interface_routes: [{id: selected, interface: if-display-svc, path: [pinned], domain: domain-cockpit}]").unwrap();
    let report = check_project(root);
    assert_eq!(report.budgets.network.routes["if-display-svc"].traversed_links, ["pinned"]);
    assert!(report.problems.iter().any(|p| p.code == "multicast_vlan_unreachable"), "{:?}", report.problems);
    assert!(report.problems.iter().any(|p| p.code == "invalid_service_route"));
    assert_eq!(report.budgets.network.links["pinned"].avg_mbps, 100.);
    fs::write(networks, format!("{DEFAULT_NETWORKS}{}", parallel.replace("[10]", "[20]"))).unwrap();
    let valid = check_project(root);
    assert!(!valid.problems.iter().any(|p| matches!(p.code.as_str(), "multicast_vlan_unreachable" | "invalid_service_route")), "{:?}", valid.problems);
}
