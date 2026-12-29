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
