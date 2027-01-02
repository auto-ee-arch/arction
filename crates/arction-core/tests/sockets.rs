use arction_core::{build_pages_bundle, check_project, generate_schemas};
use std::fs;
use tempfile::tempdir;

fn eth_project(version: u32, extra_manifest: &str, networks_yaml: &str, comm_yaml: &str) -> tempfile::TempDir {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("arction.yaml"),
        format!("schema_version: {version}\n{extra_manifest}"),
    )
    .unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"teams:
  - {id: team-platform, name: Platform}
  - {id: team-adas, name: ADAS}
  - {id: team-override, name: Override}
domains:
  - {id: domain-platform, name: Platform, default_owner: team-platform}
  - {id: domain-adas, name: ADAS, default_owner: team-adas}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/adas.yaml"),
        r#"functions:
  - {id: fn-cam, name: Camera Capture, domain: domain-adas}
  - {id: fn-perc, name: Perception, domain: domain-adas}
  - {id: fn-plan, name: Planning, domain: domain-adas}
  - {id: fn-zone, name: Zone Proxy, domain: domain-platform}
interfaces:
  - id: if-cam-video
    name: Camera Stream
    kind: signal
    domain: domain-adas
    producer: fn-cam
    consumers: [fn-perc]
    vlan_id: 10
    priority: 6
    avg_mbps: 320.0
    peak_mbps: 450.0
  - id: if-radar-obj
    name: Radar Objects
    kind: signal
    domain: domain-adas
    producer: fn-zone
    consumers: [fn-perc]
    vlan_id: 10
    payload_bytes: 100
    rate_hz: 100.0
  - id: if-plan-cmd
    name: Plan Command
    kind: signal
    domain: domain-adas
    producer: fn-plan
    consumers: [fn-zone]
    vlan_id: 10
    payload_bytes: 1460
    rate_hz: 100.0
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(
        root.join("physical/nodes/nodes.yaml"),
        r#"nodes:
  - id: node-cam
    name: Camera
    kind: sensor
    domain: domain-adas
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 1000}
  - id: node-zcu
    name: Front ZCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 2500}
      - {id: eth1, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 1000}
  - id: node-sw
    name: Central Switch
    kind: switch
    domain: domain-platform
    ports:
      - {id: p0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10, tagged_vlans: [20]}, max_bandwidth_mbps: 10000}
      - {id: p1, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}, max_bandwidth_mbps: 2500}
      - {id: p2, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 20}, max_bandwidth_mbps: 1000}
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10, tagged_vlans: [20]}, max_bandwidth_mbps: 10000}
  - id: node-hmi
    name: Cabin Display
    kind: actuator
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 20}, max_bandwidth_mbps: 1000}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(root.join("physical/networks/eth.yaml"), networks_yaml).unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(
        root.join("allocations/alloc.yaml"),
        r#"function_allocations:
  - {id: alloc-cam, function: fn-cam, node: node-cam, domain: domain-adas}
  - {id: alloc-perc, function: fn-perc, node: node-ccu, domain: domain-adas}
  - {id: alloc-plan, function: fn-plan, node: node-ccu, domain: domain-adas}
  - {id: alloc-zone, function: fn-zone, node: node-zcu, domain: domain-platform}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::write(root.join("communication/sockets.yaml"), comm_yaml).unwrap();
    dir
}

const DEFAULT_NETWORKS: &str = r#"networks:
  - id: net-eth
    name: Ethernet Backbone
    technology: automotive_ethernet_10g
    topology: switched
    max_bandwidth_mbps: 10000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: ADAS, subnet: 10.10.0.0/24}
        - {id: 20, name: Cockpit, subnet: 10.20.0.0/24}
      queues:
        - {id: 6, name: Camera, vlan_id: 10}
links:
  - {id: link-cam-zcu, name: Cam to ZCU, from_node: node-cam, from_port: eth0, to_node: node-zcu, to_port: eth1, max_bandwidth_mbps: 1000.0, domain: domain-adas}
  - {id: link-zcu-sw, name: ZCU to SW, from_node: node-zcu, from_port: eth0, to_node: node-sw, to_port: p1, max_bandwidth_mbps: 2500.0, domain: domain-platform}
  - {id: link-ccu-sw, name: CCU to SW, from_node: node-ccu, from_port: eth0, to_node: node-sw, to_port: p0, max_bandwidth_mbps: 10000.0, domain: domain-platform}
  - {id: link-hmi-sw, name: HMI to SW, from_node: node-hmi, from_port: eth0, to_node: node-sw, to_port: p2, max_bandwidth_mbps: 1000.0, domain: domain-platform}
"#;

const BASE_PDUS: &str = r#"pdus:
  - id: pdu-cam
    name: Camera Video
    length_kind: variable
    max_length_bytes: 2097152
    mappings:
      - {interface: if-cam-video, start_bit: 0, byte_order: big_endian}
  - id: pdu-radar
    name: Radar Objects
    length_kind: fixed
    length_bytes: 100
    mappings:
      - {interface: if-radar-obj, start_bit: 0, byte_order: little_endian}
  - id: pdu-plan
    name: Plan Command
    length_kind: fixed
    length_bytes: 1460
    mappings:
      - {interface: if-plan-cmd, start_bit: 0, byte_order: little_endian}
"#;

#[test]
fn socket_connections_load_inherit_owners_export_bundle_and_update_schemas() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-cam-udp
    name: Camera Video UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    priority: 6
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.21, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}
  - id: sock-plan-tcp
    name: Plan Command TCP
    protocol: tcp
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.10, l4_port: 30500}}
    consumers:
      - {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    tcp:
      role: server
      connection: persistent
  - id: sock-radar-override
    name: Radar UDP Override
    protocol: udp
    network: net-eth
    vlan_id: 10
    owner: team-override
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: 30501}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);

    // Owner inheritance: network domain -> team-platform, no network -> first PDU producer domain (team-adas), explicit -> team-override
    assert_eq!(
        report.resolved_owners.get("sock-cam-udp").map(String::as_str),
        Some("team-platform")
    );
    assert_eq!(
        report.resolved_owners.get("sock-plan-tcp").map(String::as_str),
        Some("team-adas")
    );
    assert_eq!(
        report.resolved_owners.get("sock-radar-override").map(String::as_str),
        Some("team-override")
    );

    // Bundle JSON includes socket_connections, vlan.subnet, source_span, traceability, and NO segment_count field.
    let bundle = build_pages_bundle(dir.path()).unwrap();
    let doc = serde_json::to_value(&bundle).unwrap();
    assert_eq!(doc["model"]["networks"][0]["ethernet"]["vlans"][0]["subnet"], "10.10.0.0/24");
    assert_eq!(doc["model"]["socket_connections"].as_array().unwrap().len(), 3);
    assert!(!serde_json::to_string(&doc["model"]["socket_connections"]).unwrap().contains("segment"));
    assert!(bundle.traceability["net-eth"].downstream.contains(&"sock-cam-udp".to_string()));
    assert!(bundle.traceability["sock-cam-udp"].upstream.contains(&"net-eth".to_string()));
    assert!(bundle.traceability["sock-cam-udp"].downstream.contains(&"pdu-cam".to_string()));
    assert!(bundle.traceability["pdu-cam"].upstream.contains(&"sock-cam-udp".to_string()));
    assert!(bundle.traceability["pdu-cam"].downstream.contains(&"if-cam-video".to_string()));
    assert!(bundle.traceability["if-cam-video"].upstream.contains(&"pdu-cam".to_string()));

    // Schemas include subnet, SocketConnection, and udp_fragmentation rule.
    let schemas = generate_schemas();
    let net_schema = &schemas.iter().find(|s| s.filename == "networks.schema.json").unwrap().schema;
    assert!(net_schema["definitions"]["Network"]["properties"]["ethernet"]["properties"]["vlans"]["items"]["properties"]["subnet"].is_object());
    let comm_schema = &schemas.iter().find(|s| s.filename == "communication.schema.json").unwrap().schema;
    assert!(comm_schema["properties"]["socket_connections"].is_object());
    let manifest_schema = &schemas.iter().find(|s| s.filename == "arction.schema.json").unwrap().schema;
    assert!(manifest_schema["properties"]["rules"]["properties"]["udp_fragmentation"].is_object());

    // v1 rejects v2 socket_connections with requires_schema_v2 and rejects ethernet.vlans[].subnet with requires_schema_v2
    let v1_networks = DEFAULT_NETWORKS
        .replace(", subnet: 10.10.0.0/24", "")
        .replace(", subnet: 10.20.0.0/24", "");
    let v1_dir = eth_project(1, "", &v1_networks, &comm);
    let v1_report = check_project(v1_dir.path());
    assert!(
        v1_report.problems.iter().any(|p| p.code == "requires_schema_v2" && p.entity_id.as_deref() == Some("sock-cam-udp")),
        "{:?}",
        v1_report.problems
    );

    // v1 rejects ethernet.vlans[].subnet with requires_schema_v2
    let v1_subnet_dir = eth_project(1, "", DEFAULT_NETWORKS, "");
    let v1_subnet_report = check_project(v1_subnet_dir.path());
    assert!(
        v1_subnet_report.problems.iter().any(|p| p.code == "requires_schema_v2" && p.entity_id.as_deref() == Some("net-eth")),
        "expected requires_schema_v2 for vlan subnet on schema_version: 1, got {:?}",
        v1_subnet_report.problems
    );

    // v1 ignores unrelated socket_connections entries
    let v1_unrelated = eth_project(1, "", &v1_networks, "socket_connections:\n  - note: freeform\n");
    let v1_unrelated_report = check_project(v1_unrelated.path());
    assert!(
        !v1_unrelated_report.problems.iter().any(|p| p.code == "requires_schema_v2"),
        "{:?}",
        v1_unrelated_report.problems
    );
}

#[test]
fn rejects_invalid_vlan_subnet_cidr_and_unicast_ip_outside_subnet() {
    for bad_subnet in ["not-a-cidr", "10.10.0.0/33", "10.10.0.0/+24", "224.0.0.0/4"] {
        let nets = DEFAULT_NETWORKS.replace("10.10.0.0/24", bad_subnet);
        let dir = eth_project(2, "", &nets, BASE_PDUS);
        let report = check_project(dir.path());
        assert!(
            report.problems.iter().any(|p| p.code == "invalid_protocol" && p.entity_id.as_deref() == Some("net-eth")),
            "expected invalid_protocol for subnet '{bad_subnet}', got {:?}",
            report.problems
        );
    }

    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-bad-ip
    name: Bad Subnet IP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.99.0.20, l4_port: 30501}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let report = check_project(dir.path());
    assert!(
        report.problems.iter().any(|p| p.code == "ip_outside_vlan_subnet" && p.entity_id.as_deref() == Some("sock-bad-ip")),
        "{:?}",
        report.problems
    );
}

#[test]
fn enforces_single_ip_per_node_and_vlan_while_allowing_multicast_and_other_vlans() {
    let conflict = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-a
    name: Sock A
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: 30501}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
  - id: sock-b
    name: Sock B
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.11, l4_port: 30500}}
    consumers:
      - {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &conflict);
    let report = check_project(dir.path());
    assert!(
        report.problems.iter().any(|p| p.code == "node_vlan_ip_conflict"),
        "{:?}",
        report.problems
    );

    // Positive check: same Node (node-ccu) may use distinct unicast IPs on VLAN 10 vs VLAN 20.
    let multi_vlan_comm = format!(
        r#"{BASE_PDUS}
  - id: pdu-hmi
    name: HMI Status
    length_kind: fixed
    length_bytes: 32
    mappings:
      - {{interface: if-hmi-status, start_bit: 0, byte_order: little_endian}}
socket_connections:
  - id: sock-v10
    name: VLAN 10 Socket
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
  - id: sock-v20
    name: VLAN 20 Socket
    protocol: udp
    network: net-eth
    vlan_id: 20
    pdus: [pdu-hmi]
    provider: {{node: node-ccu, ip: 10.20.0.10, l4_port: dynamic}}
    consumers:
      - {{node: node-hmi, ip: 10.20.0.30, l4_port: 5002}}
"#
    );
    let ok_dir = eth_project(2, "rules:\n  unpacked_interface: off\n", DEFAULT_NETWORKS, &multi_vlan_comm);
    let logical_path = ok_dir.path().join("logical/adas.yaml");
    // Insert fn-hmi under functions and if-hmi-status under interfaces
    let logical = fs::read_to_string(&logical_path)
        .unwrap()
        .replace(
            "interfaces:\n",
            "  - {id: fn-hmi, name: HMI Display, domain: domain-platform}\ninterfaces:\n",
        )
        + r#"  - id: if-hmi-status
    name: HMI Status
    kind: signal
    domain: domain-platform
    producer: fn-plan
    consumers: [fn-hmi]
    vlan_id: 20
    payload_bytes: 32
    rate_hz: 10.0
"#;
    fs::write(&logical_path, logical).unwrap();
    let alloc_path = ok_dir.path().join("allocations/alloc.yaml");
    let mut alloc = fs::read_to_string(&alloc_path).unwrap();
    alloc.push_str("  - {id: alloc-hmi, function: fn-hmi, node: node-hmi, domain: domain-platform}\n");
    fs::write(&alloc_path, alloc).unwrap();
    let ok_report = check_project(ok_dir.path());
    assert_eq!(ok_report.summary.errors, 0, "{:?}", ok_report.problems);
}

#[test]
fn enforces_dynamic_port_rules_and_provider_tuple_uniqueness() {
    // 1. Dynamic port on server/listen endpoints rejected (TCP server provider, TCP client consumer, UDP consumer)
    let bad_dynamic = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-tcp-server-dyn
    name: TCP Server Dynamic
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic}}
    consumers:
      - {{node: node-zcu, ip: 10.10.0.20, l4_port: 40000}}
    tcp: {{role: server, connection: persistent}}
  - id: sock-tcp-client-dyn-server
    name: TCP Client Dynamic Consumer
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic}}
    tcp: {{role: client, connection: per_request}}
  - id: sock-udp-listener-dyn
    name: UDP Listener Dynamic
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.21, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic}}
"#
    );
    let report = check_project(eth_project(2, "", DEFAULT_NETWORKS, &bad_dynamic).path());
    for id in ["sock-tcp-server-dyn", "sock-tcp-client-dyn-server", "sock-udp-listener-dyn"] {
        assert!(
            report.problems.iter().any(|p| p.code == "dynamic_server_port" && p.entity_id.as_deref() == Some(id)),
            "expected dynamic_server_port on {id}, got {:?}",
            report.problems
        );
    }

    // 2. Duplicate provider (ip, port, proto) rejected, while same (ip, port) across udp vs tcp AND multiple dynamic senders are allowed
    let provider_cases = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-udp-1
    name: UDP 1
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: 30500}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
  - id: sock-udp-dup
    name: UDP Dup
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: 30500}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5002}}
  - id: sock-tcp-same-port
    name: TCP Same Port Different Proto
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: 30500}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic}}
  - id: sock-dyn-1
    name: Dyn Sender 1
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.21, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5010}}
  - id: sock-dyn-2
    name: Dyn Sender 2
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.21, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5011}}
"#
    );
    let report = check_project(eth_project(2, "", DEFAULT_NETWORKS, &provider_cases).path());
    let dup_ids: Vec<_> = report
        .problems
        .iter()
        .filter(|p| p.code == "duplicate_provider_endpoint")
        .filter_map(|p| p.entity_id.as_deref())
        .collect();
    assert_eq!(dup_ids, vec!["sock-udp-dup"], "{:?}", report.problems);
}

#[test]
fn udp_multicast_requires_vlan_reachability_and_is_rejected_on_tcp() {
    // Valid UDP multicast on VLAN 10 (outside 10.10.0.0/24 subnet, reachable between node-zcu and node-ccu)
    // AND coexists with node-ccu's unicast IP 10.10.0.10 on VLAN 10!
    let valid_mcast = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-mcast-ok
    name: Radar Multicast
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 239.10.0.1, l4_port: 5000}}
  - id: sock-ccu-unicast
    name: Plan TCP
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.10, l4_port: 30500}}
    consumers:
      - {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
"#
    );
    let ok = check_project(eth_project(2, "rules:\n  unpacked_interface: off\n", DEFAULT_NETWORKS, &valid_mcast).path());
    assert_eq!(ok.summary.errors, 0, "{:?}", ok.problems);

    // TCP multicast rejected
    let tcp_mcast = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-tcp-mcast
    name: Bad TCP Multicast
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.10, l4_port: 30500}}
    consumers:
      - {{node: node-zcu, ip: 239.10.0.1, l4_port: dynamic}}
"#
    );
    let report = check_project(eth_project(2, "", DEFAULT_NETWORKS, &tcp_mcast).path());
    assert!(
        report.problems.iter().any(|p| p.code == "tcp_multicast_forbidden" && p.entity_id.as_deref() == Some("sock-tcp-mcast")),
        "{:?}",
        report.problems
    );

    // UDP multicast to node-hmi (which only allows VLAN 20, not VLAN 10) fails multicast_vlan_unreachable AND endpoint_not_on_route
    let bad_mcast = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-mcast-blocked
    name: Blocked Multicast
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-hmi, ip: 239.10.0.1, l4_port: 5000}}
"#
    );
    let report = check_project(eth_project(2, "", DEFAULT_NETWORKS, &bad_mcast).path());
    assert!(
        report.problems.iter().any(|p| p.code == "multicast_vlan_unreachable" && p.entity_id.as_deref() == Some("sock-mcast-blocked")),
        "{:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| p.code == "endpoint_not_on_route" && p.entity_id.as_deref() == Some("sock-mcast-blocked")),
        "{:?}",
        report.problems
    );
}

#[test]
fn rejects_udp_with_tcp_config_and_invalid_tcp_overhead_factor() {
    let bad = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-udp-tcp
    name: UDP with TCP block
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
    tcp: {{role: server}}
  - id: sock-tcp-bad-factor
    name: TCP bad overhead
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.10, l4_port: 30500}}
    consumers:
      - {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    tcp: {{overhead_factor: 0.8}}
"#
    );
    let report = check_project(eth_project(2, "", DEFAULT_NETWORKS, &bad).path());
    assert!(
        report.problems.iter().any(|p| p.code == "invalid_socket_connection" && p.entity_id.as_deref() == Some("sock-udp-tcp")),
        "{:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| p.code == "invalid_numeric_value" && p.entity_id.as_deref() == Some("sock-tcp-bad-factor")),
        "{:?}",
        report.problems
    );
}

#[test]
fn accounts_for_udp_tcp_and_variable_streams_across_all_traversed_networks_and_links() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-cam
    name: Camera Stream UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    priority: 6
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.21, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}
  - id: sock-radar
    name: Radar UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
  - id: sock-plan
    name: Plan TCP
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.10, l4_port: 30500}}
    consumers:
      - {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    tcp:
      role: server
      connection: persistent
"#
    );
    let report = check_project(eth_project(2, "", DEFAULT_NETWORKS, &comm).path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    assert!(
        !report.problems.iter().any(|p| p.code == "udp_fragmentation"),
        "variable stream and small UDP PDU should not warn fragmentation: {:?}",
        report.problems
    );
    assert!(
        !report.problems.iter().any(|p| p.code == "partially_packed"),
        "all routed interfaces are packed: {:?}",
        report.problems
    );

    // Expected loads:
    // - pdu-cam (variable): avg 320.0, peak 450.0 Mbps (on link-cam-zcu, link-zcu-sw, link-ccu-sw, net-eth)
    // - pdu-radar (fixed 100 B UDP, VLAN 10): (100 + 8 + 20 + 22) * 8 * 100 / 1e6 = 0.12 Mbps on net-eth
    // - pdu-plan (fixed 1460 B TCP, VLAN 10): (1460 + 20 + 20 + 22 + 0.5 * 64) * 8 * 100 / 1e6 = 1.2432 Mbps on net-eth
    let expected_backbone_avg = 320.0 + 0.12 + 1.2432;
    let expected_backbone_peak = 450.0 + 0.12 + 1.2432;

    let net = &report.budgets.network.networks["net-eth"];
    assert!((net.avg_mbps - expected_backbone_avg).abs() < 1e-6, "net avg: {}", net.avg_mbps);
    assert!((net.peak_mbps - expected_backbone_peak).abs() < 1e-6, "net peak: {}", net.peak_mbps);

    // Both links carry VLAN 10 untagged. UDP uses 146 bytes and TCP uses 1550 including ACKs.
    let untagged_avg = 320.0 + 0.1168 + 1.24;
    let untagged_peak = 450.0 + 0.1168 + 1.24;
    for link_id in ["link-zcu-sw", "link-ccu-sw"] {
        let link = &report.budgets.network.links[link_id];
        assert!((link.avg_mbps - untagged_avg).abs() < 1e-6, "{link_id} avg: {}", link.avg_mbps);
        assert!((link.peak_mbps - untagged_peak).abs() < 1e-6, "{link_id} peak: {}", link.peak_mbps);
    }

    // link-cam-zcu carries ONLY the camera stream (no double counting!)
    let cam_link = &report.budgets.network.links["link-cam-zcu"];
    assert!((cam_link.avg_mbps - 320.0).abs() < 1e-6, "cam_link avg: {}", cam_link.avg_mbps);
    assert!((cam_link.peak_mbps - 450.0).abs() < 1e-6, "cam_link peak: {}", cam_link.peak_mbps);

    // Override TCP overhead_factor = 1.25 -> 1460 * 1.25 * 8 * 100 / 1e6 = 1.46 Mbps
    let comm_override = comm.replace(
        "      connection: persistent",
        "      connection: persistent\n      overhead_factor: 1.25",
    );
    let override_report = check_project(eth_project(2, "", DEFAULT_NETWORKS, &comm_override).path());
    assert_eq!(override_report.summary.errors, 0, "{:?}", override_report.problems);
    let expected_override_avg = 320.0 + 0.12 + 1.46;
    assert!(
        (override_report.budgets.network.networks["net-eth"].avg_mbps - expected_override_avg).abs() < 1e-6,
        "override avg: {}",
        override_report.budgets.network.networks["net-eth"].avg_mbps
    );
}

#[test]
fn udp_fragmentation_adds_fragment_overhead_and_emits_configurable_warning() {
    let big_comm = format!(
        r#"{BASE_PDUS}
  - id: pdu-big
    name: Big Datagram
    length_kind: fixed
    length_bytes: 3000
    mappings:
      - {{interface: if-big-udp, start_bit: 0, byte_order: little_endian}}
socket_connections:
  - id: sock-big-udp
    name: Big UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-big]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5050}}
"#
    );
    let make_dir = |manifest_extra: &str| {
        let dir = eth_project(2, manifest_extra, DEFAULT_NETWORKS, &big_comm);
        let logical_path = dir.path().join("logical/adas.yaml");
        let mut logical = fs::read_to_string(&logical_path).unwrap();
        logical.push_str(
            r#"  - id: if-big-udp
    name: Big UDP
    kind: signal
    domain: domain-adas
    producer: fn-zone
    consumers: [fn-perc]
    vlan_id: 10
    payload_bytes: 3000
    rate_hz: 100.0
"#,
        );
        fs::write(&logical_path, logical).unwrap();
        dir
    };

    // Default severity: Warning
    let report = check_project(make_dir("rules:\n  unpacked_interface: off\n").path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    let frag = report
        .problems
        .iter()
        .find(|p| p.code == "udp_fragmentation" && p.entity_id.as_deref() == Some("sock-big-udp"))
        .expect("expected udp_fragmentation warning");
    assert_eq!(frag.severity, arction_core::Severity::Warning);

    // Partially packed warning since if-cam-video, if-radar-obj, if-plan-cmd are unpacked on net-eth
    assert!(
        report.problems.iter().any(|p| p.code == "partially_packed" && p.entity_id.as_deref() == Some("net-eth")),
        "{:?}",
        report.problems
    );

    // Fragmented 3000 B UDP on VLAN 10 at 100 Hz:
    // ip_payload = 3008 -> 1480 + 1480 + 48 -> (1522 + 1522 + 90) = 3134 B -> 2.5072 Mbps
    // Plus unpacked estimates on net-eth:
    //   if-cam-video: 320.0 avg / 450.0 peak
    //   if-radar-obj: 100 * 8 * 100 / 1e6 = 0.08
    //   if-plan-cmd: 1460 * 8 * 100 / 1e6 = 1.168
    let expected_avg = 320.0 + 0.08 + 1.168 + 2.5072;
    let actual_avg = report.budgets.network.networks["net-eth"].avg_mbps;
    assert!(
        (actual_avg - expected_avg).abs() < 1e-6,
        "expected {expected_avg}, got {actual_avg}"
    );

    // Configurable to error
    let err_report = check_project(make_dir("rules:\n  udp_fragmentation: error\n").path());
    assert!(
        err_report.problems.iter().any(|p| p.code == "udp_fragmentation" && p.severity == arction_core::Severity::Error),
        "{:?}",
        err_report.problems
    );

    // Configurable to off
    let off_report = check_project(make_dir("rules:\n  udp_fragmentation: off\n").path());
    assert!(
        !off_report.problems.iter().any(|p| p.code == "udp_fragmentation"),
        "{:?}",
        off_report.problems
    );
}

#[test]
fn multi_segment_tcp_multi_pdu_and_comment_preserving_mutations_work_cleanly() {
    // 2920 B TCP PDU at 100 Hz on VLAN 10 -> 2 * (1460+20+20+22) + 1 * 64 = 3108 B -> 2.4864 Mbps
    let comm = r#"pdus:
  - id: pdu-radar
    name: Radar Objects
    length_kind: fixed
    length_bytes: 100
    mappings:
      - {interface: if-radar-obj, start_bit: 0, byte_order: little_endian}
  - id: pdu-plan-2seg
    name: Two-Segment Plan
    length_kind: fixed
    length_bytes: 2920
    mappings:
      - {interface: if-plan-cmd, start_bit: 0, byte_order: little_endian}
socket_connections:
  # Primary Ethernet socket
  - id: sock-multi
    name: Multi PDU TCP
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus:
      - pdu-plan-2seg # two segments
    provider: {node: node-ccu, ip: 10.10.0.10, l4_port: 30500}
    consumers:
      - {node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}
    tcp:
      role: server
      connection: per_request
"#;
    let dir = eth_project(2, "rules:\n  unpacked_interface: off\n", DEFAULT_NETWORKS, comm);
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    // net-eth has: if-cam-video (320 avg), if-radar-obj (0.08 est), pdu-plan-2seg (2.4864 TCP)
    let expected = 320.0 + 0.08 + 2.4864;
    let actual = report.budgets.network.networks["net-eth"].avg_mbps;
    assert!((actual - expected).abs() < 1e-6, "expected {expected}, got {actual}");

    // Patch SocketConnection preserves YAML comments
    let patch = arction_core::FieldPatch::set(["tcp", "overhead_factor"], 1.1).unwrap();
    arction_core::patch_entity(dir.path(), "sock-multi", &[patch]).unwrap();
    let yaml = fs::read_to_string(dir.path().join("communication/sockets.yaml")).unwrap();
    assert!(yaml.contains("# Primary Ethernet socket"), "{yaml}");
    assert!(yaml.contains("# two segments"), "{yaml}");
    assert!(yaml.contains("overhead_factor: 1.1"), "{yaml}");

    // Create + delete another SocketConnection preserves existing entity and comments
    let new_sock = arction_core::EntityRecord::SocketConnection(arction_core::model::SocketConnection {
        id: "sock-radar-new".into(),
        name: "Radar UDP".into(),
        protocol: arction_core::model::SocketProtocol::Udp,
        network: Some("net-eth".into()),
        vlan_id: Some(10),
        priority: None,
        pdus: vec!["pdu-radar".into()],
        provider: arction_core::model::SocketEndpoint {
            node: "node-zcu".into(),
            ip: "10.10.0.20".into(),
            l4_port: arction_core::model::L4Port::Dynamic,
        },
        consumers: vec![arction_core::model::SocketEndpoint {
            node: "node-ccu".into(),
            ip: "10.10.0.10".into(),
            l4_port: arction_core::model::L4Port::Fixed(5001),
        }],
        tcp: None,
        owner: None,
    });
    arction_core::create_entity(dir.path(), "communication/sockets.yaml", &new_sock).unwrap();
    let created_report = check_project(dir.path());
    assert_eq!(created_report.summary.errors, 0, "{:?}", created_report.problems);

    arction_core::delete_entity(dir.path(), "sock-radar-new").unwrap();
    let after_delete = fs::read_to_string(dir.path().join("communication/sockets.yaml")).unwrap();
    assert!(after_delete.contains("# Primary Ethernet socket"), "{after_delete}");
    assert!(!after_delete.contains("sock-radar-new"), "{after_delete}");
}

#[test]
fn shared_network_ethernet_topology_and_non_ethernet_p2p_links_charge_accurately() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("arction.yaml"), "schema_version: 2\n").unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"teams:
  - {id: team-platform, name: Platform}
domains:
  - {id: domain-platform, name: Platform, default_owner: team-platform}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/adas.yaml"),
        r#"functions:
  - {id: fn-sensor, name: Sensor, domain: domain-platform}
  - {id: fn-zone, name: Zone, domain: domain-platform}
  - {id: fn-ccu, name: CCU, domain: domain-platform}
interfaces:
  - id: if-radar
    name: Radar
    kind: signal
    domain: domain-platform
    producer: fn-zone
    consumers: [fn-ccu]
    vlan_id: 10
    payload_bytes: 100
    rate_hz: 100.0
  - id: if-serdes-bridge
    name: SerDes Bridged
    kind: signal
    domain: domain-platform
    producer: fn-sensor
    consumers: [fn-ccu]
    vlan_id: 10
    payload_bytes: 100
    rate_hz: 100.0
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(
        root.join("physical/nodes/nodes.yaml"),
        r#"nodes:
  - id: node-sensor
    name: Sensor
    kind: sensor
    domain: domain-platform
    ports:
      - {id: gmsl0, technology: gmsl2, max_bandwidth_mbps: 1000}
  - id: node-zcu
    name: ZCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: gmsl0, technology: gmsl2, max_bandwidth_mbps: 1000}
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth-shared, pvid: 10}, max_bandwidth_mbps: 1000}
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, technology: ethernet, ethernet: {vlan_network: net-eth-shared, pvid: 10}, max_bandwidth_mbps: 1000}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(
        root.join("physical/networks/eth.yaml"),
        r#"networks:
  - id: net-eth-shared
    name: Shared Ethernet
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: ADAS, subnet: 10.10.0.0/24}
links:
  - {id: link-sensor-serdes, name: Sensor SerDes, from_node: node-sensor, from_port: gmsl0, to_node: node-zcu, to_port: gmsl0, max_bandwidth_mbps: 1000.0, domain: domain-platform}
  - {id: link-zcu-eth, name: ZCU Eth, from_node: node-zcu, from_port: eth0, network: net-eth-shared, max_bandwidth_mbps: 1000.0, domain: domain-platform}
  - {id: link-ccu-eth, name: CCU Eth, from_node: node-ccu, from_port: eth0, network: net-eth-shared, max_bandwidth_mbps: 1000.0, domain: domain-platform}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(
        root.join("allocations/alloc.yaml"),
        r#"function_allocations:
  - {id: alloc-s, function: fn-sensor, node: node-sensor, domain: domain-platform}
  - {id: alloc-z, function: fn-zone, node: node-zcu, domain: domain-platform}
  - {id: alloc-c, function: fn-ccu, node: node-ccu, domain: domain-platform}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::write(
        root.join("communication/sockets.yaml"),
        r#"pdus:
  - id: pdu-radar
    name: Radar
    length_kind: fixed
    length_bytes: 100
    mappings:
      - {interface: if-radar, start_bit: 0, byte_order: little_endian}
  - id: pdu-serdes
    name: SerDes
    length_kind: fixed
    length_bytes: 100
    mappings:
      - {interface: if-serdes-bridge, start_bit: 0, byte_order: little_endian}
socket_connections:
  - id: sock-radar
    name: Radar UDP
    protocol: udp
    network: net-eth-shared
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: 5001}
  - id: sock-serdes-eth
    name: Bridged UDP
    protocol: udp
    network: net-eth-shared
    vlan_id: 10
    pdus: [pdu-serdes]
    provider: {node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: 5002}
"#,
    )
    .unwrap();

    let report = check_project(root);
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    // The aggregate network budget includes tagged UDP overhead (0.12 Mbps each = 0.24 Mbps total),
    // NOT v1 estimate (0.08 Mbps each).
    let expected_eth = 0.12 + 0.12;
    let net = &report.budgets.network.networks["net-eth-shared"];
    assert!(
        (net.avg_mbps - expected_eth).abs() < 1e-6,
        "expected net-eth-shared avg {expected_eth}, got {}",
        net.avg_mbps
    );
    let expected_untagged = 0.1168 + 0.1168;
    for link_id in ["link-zcu-eth", "link-ccu-eth"] {
        let link = &report.budgets.network.links[link_id];
        assert!(
            (link.avg_mbps - expected_untagged).abs() < 1e-6,
            "expected {link_id} avg {expected_untagged}, got {}",
            link.avg_mbps
        );
    }
    // Non-Ethernet GMSL2 link must NOT be charged with Ethernet UDP wire overhead (0.12);
    // it keeps its v1 estimate (100 * 8 * 100 / 1e6 = 0.08 Mbps).
    let serdes = &report.budgets.network.links["link-sensor-serdes"];
    assert!(
        (serdes.avg_mbps - 0.08).abs() < 1e-6,
        "expected link-sensor-serdes avg 0.08, got {}",
        serdes.avg_mbps
    );
    assert!(
        !report.problems.iter().any(|p| p.code == "partially_packed"),
        "{:?}",
        report.problems
    );
}

#[test]
fn udp_multicast_ignores_non_ethernet_bus_paths_and_checks_provider_multicast() {
    let nets_with_can = format!(
        r#"{DEFAULT_NETWORKS}
  - {{id: link-zcu-can, name: ZCU CAN, from_node: node-zcu, network: net-can, max_bandwidth_mbps: 5.0, domain: domain-platform}}
  - {{id: link-hmi-can, name: HMI CAN, from_node: node-hmi, network: net-can, max_bandwidth_mbps: 5.0, domain: domain-platform}}
"#
    )
    .replace(
        "links:\n",
        "  - id: net-can\n    name: Body CAN\n    technology: can\n    topology: bus\n    max_bandwidth_mbps: 5.0\n    domain: domain-platform\nlinks:\n",
    );
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-mcast-can-bypass
    name: Blocked Multicast With CAN
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-hmi, ip: 239.10.0.1, l4_port: 5000}}
  - id: sock-mcast-provider
    name: Provider Multicast Blocked
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 239.10.0.2, l4_port: dynamic}}
    consumers:
      - {{node: node-hmi, ip: 10.10.0.50, l4_port: 5001}}
"#
    );
    let report = check_project(eth_project(2, "", &nets_with_can, &comm).path());
    for id in ["sock-mcast-can-bypass", "sock-mcast-provider"] {
        assert!(
            report
                .problems
                .iter()
                .any(|p| p.code == "multicast_vlan_unreachable" && p.entity_id.as_deref() == Some(id)),
            "expected multicast_vlan_unreachable on {id}, got {:?}",
            report.problems
        );
    }
}

#[test]
fn validates_inherited_vlan_ambiguous_or_mismatched_network_and_ipv4_only_scope() {
    // 1. Omitting vlan_id on SocketConnection still inherits Interface vlan_id (10) for subnet & single-IP checks.
    let inherited_vlan_comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-inherit-bad-subnet
    name: Inherit Bad Subnet
    protocol: udp
    network: net-eth
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.99.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
  - id: sock-explicit-v10
    name: Explicit V10
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-plan]
    provider: {{node: node-ccu, ip: 10.10.0.11, l4_port: 30500}}
    consumers:
      - {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
"#
    );
    let r1 = check_project(eth_project(2, "", DEFAULT_NETWORKS, &inherited_vlan_comm).path());
    assert!(
        r1.problems.iter().any(|p| p.code == "ip_outside_vlan_subnet" && p.entity_id.as_deref() == Some("sock-inherit-bad-subnet")),
        "expected ip_outside_vlan_subnet via inherited VLAN 10, got {:?}",
        r1.problems
    );
    assert!(
        r1.problems.iter().any(|p| p.code == "node_vlan_ip_conflict"),
        "expected node_vlan_ip_conflict across inherited vs explicit VLAN 10, got {:?}",
        r1.problems
    );

    // 2. Omitting network with unknown VLAN OR ambiguous VLAN across two Ethernet networks fails,
    //    and explicit network not traversed by the Interface route fails.
    let two_eth_nets = DEFAULT_NETWORKS.replace(
        "links:\n",
        r#"  - id: net-eth-aux
    name: Aux Ethernet
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: AuxVlan10, subnet: 10.90.0.0/24}
links:
"#,
    );
    let net_cases = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-unknown-vlan
    name: Unknown VLAN
    protocol: udp
    vlan_id: 99
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
  - id: sock-ambig-net
    name: Ambiguous Network
    protocol: udp
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5002}}
  - id: sock-wrong-net
    name: Wrong Network
    protocol: udp
    network: net-eth-aux
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.90.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.90.0.10, l4_port: 5003}}
"#
    );
    let r2 = check_project(eth_project(2, "", &two_eth_nets, &net_cases).path());
    assert!(
        r2.problems.iter().any(|p| p.code == "undeclared_vlan" && p.entity_id.as_deref() == Some("sock-unknown-vlan")),
        "expected undeclared_vlan, got {:?}",
        r2.problems
    );
    assert!(
        r2.problems.iter().any(|p| p.code == "ambiguous_socket_network" && p.entity_id.as_deref() == Some("sock-ambig-net")),
        "expected ambiguous_socket_network, got {:?}",
        r2.problems
    );
    assert!(
        r2.problems.iter().any(|p| p.code == "socket_network_not_on_route" && p.entity_id.as_deref() == Some("sock-wrong-net")),
        "expected socket_network_not_on_route, got {:?}",
        r2.problems
    );

    // 3. IPv6 subnets and endpoint IPs are rejected (IPv4-only scope).
    let v6_nets = DEFAULT_NETWORKS.replace("10.10.0.0/24", "fd00::/64");
    let r3 = check_project(eth_project(2, "", &v6_nets, BASE_PDUS).path());
    assert!(
        r3.problems.iter().any(|p| p.code == "invalid_protocol" && p.entity_id.as_deref() == Some("net-eth")),
        "expected IPv6 subnet rejection, got {:?}",
        r3.problems
    );

    let v6_comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-v6
    name: IPv6 Socket
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: "fd00::20", l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: "fd00::10", l4_port: 5001}}
"#
    );
    let r4 = check_project(eth_project(2, "", DEFAULT_NETWORKS, &v6_comm).path());
    assert!(
        r4.problems.iter().any(|p| p.code == "invalid_ip_address" && p.entity_id.as_deref() == Some("sock-v6")),
        "expected IPv6 endpoint rejection, got {:?}",
        r4.problems
    );
}

#[test]
fn inferred_vlan_charges_8021q_only_on_tagged_hops() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-inferred-vlan
    name: Inferred VLAN UDP
    protocol: udp
    priority: 6
    network: net-eth
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
"#
    );
    let dir = eth_project(2, "rules:\n  unpacked_interface: off\n", DEFAULT_NETWORKS, &comm);
    // The switch receives untagged traffic on p1 and tags VLAN 10 towards the CCU.
    let nodes_path = dir.path().join("physical/nodes/nodes.yaml");
    let nodes = fs::read_to_string(&nodes_path).unwrap()
        .replace("pvid: 10, tagged_vlans: [20]", "tagged_vlans: [10, 20]");
    fs::write(nodes_path, nodes).unwrap();
    // Remove explicit vlan_id from if-radar-obj so route.vlan_id is inferred solely from port pvid: 10.
    let logical_path = dir.path().join("logical/adas.yaml");
    let logical = fs::read_to_string(&logical_path).unwrap().replacen(
        "  - id: if-radar-obj\n    name: Radar Objects\n    kind: signal\n    domain: domain-adas\n    producer: fn-zone\n    consumers: [fn-perc]\n    vlan_id: 10\n",
        "  - id: if-radar-obj\n    name: Radar Objects\n    kind: signal\n    domain: domain-adas\n    producer: fn-zone\n    consumers: [fn-perc]\n",
        1,
    );
    fs::write(&logical_path, logical).unwrap();

    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    assert_eq!(report.budgets.network.routes["if-radar-obj"].vlan_id, Some(10));
    let links = &report.budgets.network.links;
    // At 100 Hz, 146 bytes untagged costs 0.1168 Mbps and 150 bytes tagged costs 0.12.
    assert!((links["link-zcu-sw"].avg_mbps - (320.0 + 1.168 + 0.1168)).abs() < 1e-6);
    assert!((links["link-ccu-sw"].avg_mbps - (320.0 + 1.168 + 0.12)).abs() < 1e-6);
    // Expected on net-eth:
    //   if-cam-video (unpacked): 320.0
    //   if-plan-cmd (unpacked): 1460 * 8 * 100 / 1e6 = 1.168
    //   if-radar-obj (packed, inferred VLAN 10 -> 22 B L2): (100 + 8 + 20 + 22) * 8 * 100 / 1e6 = 0.12
    let expected = 320.0 + 1.168 + 0.12;
    let actual = report.budgets.network.networks["net-eth"].avg_mbps;
    assert!(
        (actual - expected).abs() < 1e-6,
        "expected 802.1Q tagged avg {expected}, got {actual}"
    );
}

#[test]
fn patching_ethernet_vlan_subnet_preserves_inline_vlan_comments_and_omits_empty_queues() {
    let nets = r#"networks:
  # Backbone comment
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - id: 10
          name: ADAS # keep vlan comment
        - id: 20
          name: Cockpit # keep sibling vlan comment
"#;
    let dir = eth_project(2, "", nets, BASE_PDUS);
    let patch = arction_core::FieldPatch::set(
        ["ethernet"],
        serde_json::json!({
            "vlans": [
                {"id": 10, "name": "ADAS", "subnet": "10.10.0.0/24"},
                {"id": 20, "name": "Cockpit"}
            ],
            "queues": []
        }),
    )
    .unwrap();
    arction_core::patch_entity(dir.path(), "net-eth", &[patch]).unwrap();
    let yaml = fs::read_to_string(dir.path().join("physical/networks/eth.yaml")).unwrap();
    assert!(yaml.contains("# Backbone comment"), "{yaml}");
    assert!(yaml.contains("# keep vlan comment"), "{yaml}");
    assert!(yaml.contains("# keep sibling vlan comment"), "{yaml}");
    assert!(yaml.contains("subnet: 10.10.0.0/24"), "{yaml}");
    assert!(!yaml.contains("queues: []"), "{yaml}");
}

fn collect_transitive(
    traceability: &std::collections::BTreeMap<String, arction_core::TraceabilityEntry>,
    start: &str,
    upstream: bool,
) -> std::collections::BTreeSet<String> {
    let mut visited = std::collections::BTreeSet::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(start.to_string());
    while let Some(curr) = queue.pop_front() {
        let Some(entry) = traceability.get(&curr) else {
            continue;
        };
        let neighbors = if upstream {
            &entry.upstream
        } else {
            &entry.downstream
        };
        for next in neighbors {
            if next != start && visited.insert(next.clone()) {
                queue.push_back(next.clone());
            }
        }
    }
    visited
}

fn assert_no_cross_layer_cycles(
    traceability: &std::collections::BTreeMap<String, arction_core::TraceabilityEntry>,
) {
    use arction_core::model::{EntityKind, EntityLayer};
    let layer_rank = |layer: EntityLayer| match layer {
        EntityLayer::Physical => 0,
        EntityLayer::Communication => 1,
        EntityLayer::Logical => 2,
        EntityLayer::Governance | EntityLayer::Allocation => 3,
    };
    for (id, entry) in traceability {
        let from_rank = layer_rank(entry.layer);
        for target_id in &entry.downstream {
            let target = &traceability[target_id];
            let to_rank = layer_rank(target.layer);
            assert!(
                from_rank <= to_rank,
                "cross-layer backward directed edge {id} ({:?}) -> {target_id} ({:?})",
                entry.layer,
                target.layer
            );
        }
        if matches!(
            entry.kind,
            arction_core::TraceKind::Entity(
                EntityKind::Pdu
                    | EntityKind::Frame
                    | EntityKind::ScheduleTable
                    | EntityKind::SocketConnection
                    | EntityKind::ServiceBinding
            )
        ) {
            let up = collect_transitive(traceability, id, true);
            let down = collect_transitive(traceability, id, false);
            let overlap: Vec<_> = up.intersection(&down).cloned().collect();
            assert!(
                overlap.is_empty(),
                "communication entity '{id}' participates in cycle: {overlap:?}"
            );
            assert!(
                up.iter()
                    .all(|u| traceability[u].layer != EntityLayer::Logical),
                "communication entity '{id}' has logical entity in upstream: {up:?}"
            );
            assert!(
                down.iter()
                    .all(|d| traceability[d].layer != EntityLayer::Physical),
                "communication entity '{id}' reaches physical carrier downstream: {down:?}"
            );
        }
    }
}

#[test]
fn traceability_unifies_bottom_up_communication_dependencies_with_zero_cross_layer_cycles() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-cam-udp
    name: Camera Stream UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.30, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}
  - id: sock-radar-udp
    name: Radar UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5001}}
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let bundle = build_pages_bundle(dir.path()).unwrap();

    assert_no_cross_layer_cycles(&bundle.traceability);

    // Selecting sock-cam-udp traces up to net-eth only and down to pdu-cam -> if-cam-video -> fn-perc.
    let sock_up = collect_transitive(&bundle.traceability, "sock-cam-udp", true);
    let sock_down = collect_transitive(&bundle.traceability, "sock-cam-udp", false);
    assert_eq!(
        sock_up.into_iter().collect::<Vec<_>>(),
        vec!["net-eth".to_string()]
    );
    assert!(sock_down.contains("pdu-cam"));
    assert!(sock_down.contains("if-cam-video"));
    assert!(sock_down.contains("fn-perc"));
    assert!(!sock_down.contains("sock-radar-udp"));
    assert!(!sock_down.contains("net-eth"));

    // Verify real-world multi-bus + LIN schedule + Ethernet reference project ee-arch-example3 when present.
    let example3 = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../ee-arch-example3");
    if example3.join("arction.yaml").exists() {
        let ex_bundle = build_pages_bundle(&example3).unwrap();
        assert_no_cross_layer_cycles(&ex_bundle.traceability);

        // LIN ScheduleTable -> LIN Frames -> PDUs -> Interfaces -> Consumer LogicalFunctions
        let sched_up = collect_transitive(&ex_bundle.traceability, "schedule-latch", true);
        let sched_down = collect_transitive(&ex_bundle.traceability, "schedule-latch", false);
        assert_eq!(
            sched_up.into_iter().collect::<Vec<_>>(),
            vec!["net-lin-latch".to_string()]
        );
        assert!(sched_down.contains("frame-lin-request"));
        assert!(sched_down.contains("frame-lin-feedback"));
        assert!(sched_down.contains("pdu-latch-request"));
        assert!(sched_down.contains("if-latch-request"));
        assert!(sched_down.contains("fn-latch-drive"));
        assert!(!sched_down.contains("net-canfd-rear"));
        assert!(!sched_down.contains("net-eth-backbone"));

        // CAN-FD Frame stays scoped to its owning CAN-FD bus upstream and its PDU/Interface downstream
        let frame_up = collect_transitive(&ex_bundle.traceability, "frame-front-radar", true);
        let frame_down = collect_transitive(&ex_bundle.traceability, "frame-front-radar", false);
        assert_eq!(
            frame_up.into_iter().collect::<Vec<_>>(),
            vec!["net-canfd-front".to_string()]
        );
        assert!(frame_down.contains("pdu-front-radar"));
        assert!(frame_down.contains("if-front-radar-tracks"));
        assert!(!frame_down.contains("net-canfd-rear"));
        assert!(!frame_down.contains("net-eth-backbone"));
        assert!(ex_bundle.traceability["frame-front-radar"]
            .related
            .contains(&"node-front-radar".to_string()));

        // Gateway PDU traces upstream to both its carrying bus Frame and its Ethernet SocketConnection
        let pdu_up = collect_transitive(&ex_bundle.traceability, "pdu-front-radar", true);
        assert!(pdu_up.contains("frame-front-radar"));
        assert!(pdu_up.contains("net-canfd-front"));
        assert!(pdu_up.contains("sock-front-zonal-telemetry"));
        assert!(pdu_up.contains("net-eth-backbone"));
        assert!(!pdu_up.contains("net-canfd-rear"));
        assert!(!pdu_up.contains("net-lin-latch"));

        // Ethernet SocketConnection stays scoped to net-eth-backbone upstream and its own PDUs downstream
        let sc_up = collect_transitive(&ex_bundle.traceability, "sock-camera-video", true);
        let sc_down = collect_transitive(&ex_bundle.traceability, "sock-camera-video", false);
        assert_eq!(
            sc_up.into_iter().collect::<Vec<_>>(),
            vec!["net-eth-backbone".to_string()]
        );
        assert!(sc_down.contains("pdu-camera-video"));
        assert!(sc_down.contains("if-front-camera-stream"));
        assert!(sc_down.contains("fn-perception"));
        assert!(!sc_down.contains("sock-motion-control-tcp"));
        assert!(!sc_down.contains("net-canfd-front"));
    }
}

#[test]
fn port_inferred_vlan_enforces_subnet_and_single_node_ip() {
    // Ports on eth_project infer VLAN 10 on net-eth (subnet 10.10.0.0/24).
    // Remove vlan_id from if-radar-obj so neither Interface nor SocketConnection declares vlan_id.
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-explicit-vlan
    name: Explicit VLAN 10
    protocol: udp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.30, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}
  - id: sock-port-inferred
    name: Port Inferred VLAN 10
    protocol: udp
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.99.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.99, l4_port: 5001}}
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let logical_path = dir.path().join("logical/adas.yaml");
    let logical = fs::read_to_string(&logical_path).unwrap();
    // Remove `vlan_id: 10` from if-radar-obj (leaving if-cam-video with vlan_id: 10)
    let updated = logical.replace(
        "    producer: fn-zone\n    consumers: [fn-perc]\n    vlan_id: 10\n",
        "    producer: fn-zone\n    consumers: [fn-perc]\n",
    );
    assert_ne!(logical, updated);
    fs::write(&logical_path, updated).unwrap();

    let report = check_project(dir.path());
    assert!(
        report.problems.iter().any(|p| p.code == "ip_outside_vlan_subnet" && p.entity_id.as_deref() == Some("sock-port-inferred")),
        "expected ip_outside_vlan_subnet on port-inferred VLAN 10, got {:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| p.code == "node_vlan_ip_conflict" && p.entity_id.as_deref() == Some("sock-port-inferred")),
        "expected node_vlan_ip_conflict between explicit and port-inferred VLAN 10 sockets, got {:?}",
        report.problems
    );
}

#[test]
fn multicast_vlan_reachability_respects_declared_ethernet_network() {
    // Two Ethernet Networks reuse VLAN 10:
    // - net-eth-a blocks VLAN 10 between node-cam and node-ccu (allowed_vlans: [20])
    // - net-eth-b allows VLAN 10 between node-cam and node-ccu
    // A UDP multicast SocketConnection declared on net-eth-a MUST report multicast_vlan_unreachable.
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("arction.yaml"), "schema_version: 2\n").unwrap();
    fs::write(
        root.join("teams.yaml"),
        r#"teams:
  - {id: team-adas, name: ADAS}
domains:
  - {id: domain-adas, name: ADAS, default_owner: team-adas}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/adas.yaml"),
        r#"functions:
  - {id: fn-cam, name: Cam, domain: domain-adas}
  - {id: fn-ccu, name: CCU, domain: domain-adas}
interfaces:
  - id: if-stream
    name: Stream
    kind: signal
    domain: domain-adas
    producer: fn-cam
    consumers: [fn-ccu]
    vlan_id: 10
    payload_bytes: 100
    rate_hz: 10
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(
        root.join("physical/nodes/nodes.yaml"),
        r#"nodes:
  - id: node-cam
    name: Cam
    kind: sensor
    domain: domain-adas
    ports:
      - {id: eth_a, technology: ethernet, max_bandwidth_mbps: 1000}
      - {id: eth_b, technology: ethernet, max_bandwidth_mbps: 1000}
  - id: node-ccu
    name: CCU
    kind: ecu
    domain: domain-adas
    ports:
      - {id: eth_a, technology: ethernet, max_bandwidth_mbps: 1000}
      - {id: eth_b, technology: ethernet, max_bandwidth_mbps: 1000}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::write(
        root.join("physical/networks/eth.yaml"),
        r#"networks:
  - id: net-eth-a
    name: Eth A
    technology: ethernet
    domain: domain-adas
    max_bandwidth_mbps: 1000
    ethernet:
      vlans:
        - {id: 10, name: Shared10A, subnet: 10.10.0.0/24}
        - {id: 20, name: Other20, subnet: 10.20.0.0/24}
  - id: net-eth-b
    name: Eth B
    technology: ethernet
    domain: domain-adas
    max_bandwidth_mbps: 1000
    ethernet:
      vlans:
        - {id: 10, name: Shared10B, subnet: 10.11.0.0/24}
links:
  - id: link-a
    name: Link A
    from_node: node-cam
    from_port: eth_a
    to_node: node-ccu
    to_port: eth_a
    network: net-eth-a
    max_bandwidth_mbps: 1000
    ethernet: {allowed_vlans: [20]}
  - id: link-b
    name: Link B
    from_node: node-cam
    from_port: eth_b
    to_node: node-ccu
    to_port: eth_b
    network: net-eth-b
    max_bandwidth_mbps: 1000
    ethernet: {allowed_vlans: [10]}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("allocations")).unwrap();
    fs::write(
        root.join("allocations/allocations.yaml"),
        r#"function_allocations:
  - {id: alloc-cam, function: fn-cam, node: node-cam, domain: domain-adas}
  - {id: alloc-ccu, function: fn-ccu, node: node-ccu, domain: domain-adas}
"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("communication")).unwrap();
    fs::write(
        root.join("communication/sockets.yaml"),
        r#"pdus:
  - id: pdu-stream
    name: Stream PDU
    length_kind: fixed
    length_bytes: 100
    mappings:
      - {interface: if-stream, start_bit: 0, byte_order: little_endian}
socket_connections:
  - id: sock-mcast-a
    name: Multicast on A
    protocol: udp
    network: net-eth-a
    vlan_id: 10
    pdus: [pdu-stream]
    provider: {node: node-cam, ip: 10.10.0.10, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 239.10.0.1, l4_port: 5000}
"#,
    )
    .unwrap();

    let report = check_project(root);
    assert!(
        !report.problems.iter().any(|p| p.code == "yaml_parse_error" || p.code == "dangling_reference"),
        "fixture must load cleanly, got {:?}",
        report.problems
    );
    assert!(
        report.problems.iter().any(|p| p.code == "multicast_vlan_unreachable" && p.entity_id.as_deref() == Some("sock-mcast-a")),
        "expected multicast_vlan_unreachable on net-eth-a despite VLAN 10 path on net-eth-b, got {:?}",
        report.problems
    );
}

#[test]
fn socket_connection_omitting_network_still_traces_upstream_to_ethernet_network() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-no-net
    name: Omitted Network Socket
    protocol: udp
    vlan_id: 10
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.30, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let bundle = build_pages_bundle(dir.path()).unwrap();

    assert!(
        bundle.traceability["sock-no-net"]
            .upstream
            .contains(&"net-eth".to_string()),
        "expected net-eth upstream of sock-no-net, got {:?}",
        bundle.traceability["sock-no-net"]
    );
    assert!(
        bundle.traceability["net-eth"]
            .downstream
            .contains(&"sock-no-net".to_string()),
        "expected sock-no-net downstream of net-eth, got {:?}",
        bundle.traceability["net-eth"]
    );
}

#[test]
fn inherited_interface_vlan_matches_vlan_scoped_queue_and_addressing_catches_undeclared_vlan() {
    // DEFAULT_NETWORKS defines queue {id: 6, name: Camera, vlan_id: 10} on net-eth.
    // if-cam-video has vlan_id: 10. A SocketConnection on net-eth with priority: 6 that omits vlan_id
    // inherits VLAN 10 from if-cam-video and MUST NOT emit undeclared_queue.
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-inherit-queue
    name: Inherited VLAN Queue
    protocol: udp
    network: net-eth
    priority: 6
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.30, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let report = check_project(dir.path());
    assert!(
        !report.problems.iter().any(|p| p.code == "undeclared_queue"),
        "expected inherited VLAN 10 to satisfy VLAN-scoped queue 6, got {:?}",
        report.problems
    );

    // Direct call to reusable addressing::validate_static with explicit network + undeclared VLAN
    // must itself report undeclared_vlan (so ServiceBinding in issue 06 gets it for free).
    let project = arction_core::load_project(dir.path()).project.unwrap();
    let subject = arction_core::addressing::AddressingSubject {
        entity_kind: "ServiceBinding",
        entity_id: "sb-bad-vlan",
        file: "communication/services.yaml",
        line: Some(10),
        network: Some("net-eth"),
        vlan_id: Some(999),
        interface_ids: vec!["if-cam-video"],
        endpoints: vec![],
    };
    let mut problems = Vec::new();
    arction_core::addressing::validate_static(&project, &[subject], &mut problems);
    assert!(
        problems.iter().any(|p| p.code == "undeclared_vlan" && p.entity_id.as_deref() == Some("sb-bad-vlan")),
        "expected addressing::validate_static to flag undeclared_vlan on explicit network, got {:?}",
        problems
    );
}

#[test]
fn unicast_socket_rejects_forbidden_path_vlan_and_interface_vlan_conflict() {
    // 1. Exact F3 case: Interface declares vlan_id: 10, Link restricts allowed_vlans: [10],
    //    unicast SocketConnection declares vlan_id: 20 with valid VLAN 20 endpoint IPs.
    let nets_restricted = DEFAULT_NETWORKS.replace(
        "  - {id: link-zcu-ccu, name: ZCU-CCU, from_node: node-zcu, from_port: eth0, to_node: node-ccu, to_port: eth0, network: net-eth, max_bandwidth_mbps: 1000.0, domain: domain-platform}",
        "  - {id: link-zcu-ccu, name: ZCU-CCU, from_node: node-zcu, from_port: eth0, to_node: node-ccu, to_port: eth0, network: net-eth, max_bandwidth_mbps: 1000.0, domain: domain-platform, ethernet: {allowed_vlans: [10]}}",
    );
    let comm_v20 = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-bad-vlan
    name: Conflicting VLAN 20 Socket
    protocol: udp
    network: net-eth
    vlan_id: 20
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.20.0.20, l4_port: dynamic}}
    consumers:
      - {{node: node-ccu, ip: 10.20.0.10, l4_port: 5001}}
"#
    );
    let dir1 = eth_project(2, "", &nets_restricted, &comm_v20);
    let r1 = check_project(dir1.path());
    assert!(
        r1.problems.iter().any(|p| {
            p.entity_id.as_deref() == Some("sock-bad-vlan")
                && (p.code == "vlan_unreachable" || p.code == "vlan_conflict")
        }),
        "expected VLAN error on sock-bad-vlan, got {:?}",
        r1.problems
    );
    assert!(
        r1.problems.iter().any(|p| {
            p.code == "unpacked_interface" && p.entity_id.as_deref() == Some("if-radar-obj")
        }),
        "socket on forbidden VLAN must not mark if-radar-obj as packed, got {:?}",
        r1.problems
    );

    // 2. Interface omits vlan_id (no explicit hard constraint), link allows only [10],
    //    unicast SocketConnection declares vlan_id: 20 -> must still fail vlan_unreachable!
    let dir2 = eth_project(2, "", &nets_restricted, &comm_v20);
    let logical_path = dir2.path().join("logical/adas.yaml");
    let logical = fs::read_to_string(&logical_path).unwrap().replacen(
        "  - id: if-radar-obj\n    name: Radar Objects\n    kind: signal\n    domain: domain-adas\n    producer: fn-zone\n    consumers: [fn-perc]\n    vlan_id: 10\n",
        "  - id: if-radar-obj\n    name: Radar Objects\n    kind: signal\n    domain: domain-adas\n    producer: fn-zone\n    consumers: [fn-perc]\n",
        1,
    );
    fs::write(&logical_path, logical).unwrap();
    let r2 = check_project(dir2.path());
    assert!(
        r2.problems.iter().any(|p| {
            p.entity_id.as_deref() == Some("sock-bad-vlan") && p.code == "vlan_unreachable"
        }),
        "unicast socket on path-forbidden VLAN 20 must emit vlan_unreachable, got {:?}",
        r2.problems
    );

    // 3. Even if link permits BOTH [10, 20], Interface.vlan_id: 10 is a hard constraint so
    //    SocketConnection.vlan_id: 20 must still be rejected!
    let nets_both = DEFAULT_NETWORKS.replace(
        "  - {id: link-zcu-ccu, name: ZCU-CCU, from_node: node-zcu, from_port: eth0, to_node: node-ccu, to_port: eth0, network: net-eth, max_bandwidth_mbps: 1000.0, domain: domain-platform}",
        "  - {id: link-zcu-ccu, name: ZCU-CCU, from_node: node-zcu, from_port: eth0, to_node: node-ccu, to_port: eth0, network: net-eth, max_bandwidth_mbps: 1000.0, domain: domain-platform, ethernet: {allowed_vlans: [10, 20]}}",
    );
    let dir3 = eth_project(2, "", &nets_both, &comm_v20);
    // Allow VLAN 20 on node ports too so only the Interface hard constraint conflicts
    let nodes_path = dir3.path().join("physical/nodes/nodes.yaml");
    let nodes_src = fs::read_to_string(&nodes_path)
        .unwrap()
        .replace("pvid: 10", "pvid: 10, tagged_vlans: [20]");
    fs::write(&nodes_path, nodes_src).unwrap();
    let r3 = check_project(dir3.path());
    assert!(
        r3.problems.iter().any(|p| {
            p.entity_id.as_deref() == Some("sock-bad-vlan") && p.code == "vlan_conflict"
        }),
        "socket VLAN 20 conflicting with Interface.vlan_id 10 must emit vlan_conflict, got {:?}",
        r3.problems
    );
}

#[test]
fn split_variable_stream_charges_each_resource_once() {
    let dir = eth_project(
        2,
        "rules: {unpacked_interface: off}",
        DEFAULT_NETWORKS,
        r#"pdus:
  - id: pdu-a
    name: A
    length_kind: variable
    max_length_bytes: 512
    mappings: [{element: de-a, start_bit: 0, byte_order: little_endian}]
  - id: pdu-b
    name: B
    length_kind: variable
    max_length_bytes: 512
    mappings: [{element: de-b, start_bit: 0, byte_order: little_endian}]
socket_connections:
  - id: sock-cam
    name: Camera
    protocol: udp
    network: net-eth
    pdus: [pdu-a, pdu-b]
    provider: {node: node-cam, ip: 10.10.0.21, l4_port: dynamic}
    consumers: [{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}]
"#,
    );
    let path = dir.path().join("logical/adas.yaml");
    let source = fs::read_to_string(&path).unwrap();
    let mut camera = source
        .split("  - id: if-radar-obj")
        .next()
        .unwrap()
        .to_string();
    camera.push_str("    data_elements:\n      - {id: de-a, name: A, type: uint, length_bits: 32}\n      - {id: de-b, name: B, type: uint, length_bits: 32}\n");
    fs::write(path, camera).unwrap();
    let report = check_project(dir.path());
    let budget = &report.budgets.network;
    for load in [&budget.networks["net-eth"], &budget.links["link-cam-zcu"]] {
        assert_eq!((load.avg_mbps, load.peak_mbps), (320., 450.));
    }
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);

    // Loss of one carrier must not add another half-stream on top of the explicit total.
    let path = dir.path().join("communication/sockets.yaml");
    let source = fs::read_to_string(&path).unwrap();
    fs::write(
        path,
        source.replace("pdus: [pdu-a, pdu-b]", "pdus: [pdu-a]"),
    )
    .unwrap();
    let partial = check_project(dir.path());
    let load = &partial.budgets.network.networks["net-eth"];
    assert_eq!((load.avg_mbps, load.peak_mbps), (320., 450.));
    assert!(partial
        .problems
        .iter()
        .any(|p| p.code == "partially_packed"));
}

#[test]
fn oversized_udp_datagram_reports_exact_size_without_wrapping() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-radar
    name: Radar
    protocol: udp
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers: [{{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}]
"#
    )
    .replace("length_bytes: 100", "length_bytes: 18446744073709551615");
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "udp_fragmentation" && p.message.contains("18446744073709551643 B")));
}

#[test]
fn reversed_udp_cannot_cover_a_producer_to_consumer_route() {
    let dir = eth_project(
        2,
        "",
        DEFAULT_NETWORKS,
        &format!(
            r#"{BASE_PDUS}
socket_connections:
  - id: sock-reversed
    name: Reversed camera
    protocol: udp
    pdus: [pdu-cam]
    provider: {{node: node-ccu, ip: 10.10.0.10, l4_port: dynamic}}
    consumers: [{{node: node-cam, ip: 10.10.0.21, l4_port: 5000}}]
"#
        ),
    );
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "invalid_udp_direction"
            && p.entity_id.as_deref() == Some("sock-reversed")));
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "unpacked_interface" && p.entity_id.as_deref() == Some("if-cam-video")));
}

#[test]
fn inferred_network_checks_queue_priority() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-radar
    name: Radar
    protocol: udp
    priority: 7
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers: [{{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}]
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let report = check_project(dir.path());
    assert!(report.problems.iter().any(|p| p.code == "undeclared_queue"
        && p.entity_id.as_deref() == Some("sock-radar")));
}

#[test]
fn a_forwarding_switch_cannot_split_a_socket_segment() {
    let comm = format!(
        r#"{BASE_PDUS}
socket_connections:
  - id: sock-radar
    name: Radar
    protocol: udp
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers: [{{node: node-sw, ip: 10.10.0.40, l4_port: 5000}}]
  - id: sock-next
    name: Next hop
    protocol: udp
    pdus: [pdu-radar]
    provider: {{node: node-sw, ip: 10.10.0.40, l4_port: dynamic}}
    consumers: [{{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}]
"#
    );
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let report = check_project(dir.path());
    assert!(report.problems.iter().any(|p| p.code == "unpacked_interface"
        && p.entity_id.as_deref() == Some("if-radar-obj")));
    assert!(report.problems.iter().any(|p| p.code == "invalid_socket_endpoint"
        && p.entity_id.as_deref() == Some("sock-next")));
}

#[test]
fn local_pdus_do_not_authorize_transit_at_a_switch() {
    let comm = format!(r#"{BASE_PDUS}
socket_connections:
  - id: sock-next
    name: Next hop
    protocol: tcp
    pdus: [pdu-radar, pdu-cam]
    provider: {{node: node-sw, ip: 10.10.0.40, l4_port: dynamic}}
    consumers: [{{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}]
  - id: sock-first
    name: First hop
    protocol: tcp
    pdus: [pdu-radar, pdu-plan]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers: [{{node: node-sw, ip: 10.10.0.40, l4_port: 5000}}]
"#);
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let alloc = dir.path().join("allocations/alloc.yaml");
    fs::write(&alloc, fs::read_to_string(&alloc).unwrap()
        .replace("node-cam", "node-sw")
        .replace("fn-plan, node: node-ccu", "fn-plan, node: node-sw")).unwrap();
    let report = check_project(dir.path());
    assert_eq!(report.problems.iter().filter(|p| p.code == "invalid_socket_endpoint").count(), 2);
    assert!(report.problems.iter().any(|p| p.code == "unpacked_interface"
        && p.entity_id.as_deref() == Some("if-radar-obj")));
    assert!((report.budgets.network.links["link-ccu-sw"].avg_mbps - 320.08).abs() < 1e-6);
}

#[test]
fn disconnected_mapped_signal_stays_in_setup_guide_even_when_rule_is_off() {
    for rules in ["", "rules:\n  unpacked_interface: off\n"] {
        let networks = DEFAULT_NETWORKS.lines().filter(|l| !l.contains("link-ccu-sw"))
            .collect::<Vec<_>>().join("\n");
        let dir = eth_project(2, rules, &networks, BASE_PDUS);
        let report = check_project(dir.path());
        assert_eq!(report.problems.iter().any(|p| p.code == "unpacked_interface"
            && p.entity_id.as_deref() == Some("if-radar-obj")), rules.is_empty());
        let bundle = build_pages_bundle(dir.path()).unwrap();
        assert!(bundle.unpacked_interfaces.unwrap().iter().any(|u|
            u.interface_id == "if-radar-obj" && u.reasons.iter().any(|r| r.contains("route"))));
    }
}

#[test]
fn parallel_links_to_another_consumer_are_not_socket_coverage() {
    let extra = "  - {id: link-backup, name: Backup, from_node: node-cam, from_port: eth2, to_node: node-zcu, to_port: eth2, max_bandwidth_mbps: 1000.0, domain: domain-adas}\n";
    let comm = format!(r#"{BASE_PDUS}
socket_connections:
  - id: sock-next
    name: Next hop
    protocol: udp
    pdus: [pdu-radar]
    provider: {{node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}}
    consumers: [{{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}]
"#);
    let dir = eth_project(2, "", &format!("{DEFAULT_NETWORKS}{extra}"), &comm);
    let root = dir.path();
    let nodes = root.join("physical/nodes/nodes.yaml");
    fs::write(&nodes, fs::read_to_string(&nodes).unwrap().replace("    ports:\n", "    ports:\n      - {id: eth2, technology: ethernet, ethernet: {vlan_network: net-eth, pvid: 10}}\n")).unwrap();
    let logical = root.join("logical/adas.yaml");
    let text = fs::read_to_string(&logical).unwrap();
    fs::write(&logical, text.replace("producer: fn-zone\n    consumers: [fn-perc]", "producer: fn-zone\n    consumers: [fn-perc, fn-cam]\n    tsn_stream: {stream_id: radar, traffic_class: 6}")).unwrap();
    fs::write(root.join("allocations/routes.yaml"), r#"interface_routes:
  - id: route-radar
    domain: domain-adas
    interface: if-radar-obj
    path: [link-cam-zcu]
    redundant_paths: [[link-backup]]
    shared_points: [node-zcu, node-cam]
  - id: route-ccu
    domain: domain-adas
    interface: if-radar-obj
    path: [link-zcu-sw, link-ccu-sw]
"#).unwrap();
    let report = check_project(root);
    let route = &report.budgets.network.routes["if-radar-obj"];
    assert_eq!(route.traversed_links.len(), 4, "{:?}", report.problems);
    assert!(report.problems.iter().any(|p| p.code == "unpacked_interface"
        && p.message.contains("link-backup")));
    assert!((report.budgets.network.links["link-backup"].avg_mbps - 0.08).abs() < 1e-6);
}

#[test]
fn split_fixed_udp_charges_each_resource_once() {
    let dir = eth_project(
        2,
        "rules: {unpacked_interface: off}",
        DEFAULT_NETWORKS,
        r#"pdus:
  - id: pdu-a
    name: A
    length_kind: fixed
    length_bytes: 100
    mappings: [{element: de-a, start_bit: 0, byte_order: little_endian}]
  - id: pdu-b
    name: B
    length_kind: fixed
    length_bytes: 100
    mappings: [{element: de-b, start_bit: 0, byte_order: little_endian}]
socket_connections:
  - id: sock-cam
    name: Camera
    protocol: udp
    network: net-eth
    pdus: [pdu-a, pdu-b]
    provider: {node: node-cam, ip: 10.10.0.21, l4_port: dynamic}
    consumers: [{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}]
"#,
    );
    let path = dir.path().join("logical/adas.yaml");
    let source = fs::read_to_string(&path).unwrap();
    let mut camera = source
        .split("  - id: if-radar-obj")
        .next()
        .unwrap()
        .to_string();
    camera.push_str("    data_elements:\n      - {id: de-a, name: A, type: uint, length_bits: 32}\n      - {id: de-b, name: B, type: uint, length_bits: 32}\n");
    fs::write(path, camera.replace("320.0", "1.0").replace("450.0", "2.0")).unwrap();
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    let budget = &report.budgets.network;
    // 625 pairs per second. Each datagram costs 146 bytes untagged, 150 tagged.
    for (load, avg) in [(&budget.networks["net-eth"], 1.5), (&budget.links["link-cam-zcu"], 1.46)] {
        assert!((load.avg_mbps - avg).abs() < 1e-6, "{}", load.avg_mbps);
        assert!((load.peak_mbps - 2. * avg).abs() < 1e-6);
    }
}

#[test]
fn legacy_pdu_domain_cannot_redirect_ownership_or_socket_fallback() {
    let comm = format!("{}\nsocket_connections:
  - id: video
    name: Video
    protocol: udp
    pdus: [pdu-cam]
    provider: {{node: node-cam, ip: 10.10.0.21, l4_port: dynamic}}
    consumers: [{{node: node-ccu, ip: 10.10.0.10, l4_port: 5000}}]
", BASE_PDUS.split("  - id: pdu-radar").next().unwrap().replace("name: Camera Video", "name: Camera Video\n    domain: domain-platform"));
    let dir = eth_project(2, "", DEFAULT_NETWORKS, &comm);
    let root = dir.path();
    let teams = root.join("teams.yaml");
    fs::write(&teams, fs::read_to_string(&teams).unwrap()
        .replace("name: Platform}", "name: Platform, github_team: '@ee/platform'}")
        .replace("name: ADAS}", "name: ADAS, github_team: '@ee/adas'}")
        .replace("name: Override}", "name: Override, github_team: '@ee/override'}")).unwrap();
    let report = check_project(root);
    for id in ["video", "pdu-cam"] {
        assert_eq!(report.resolved_owners[id], "team-adas");
    }
    assert!(report.problems.iter().any(|p| p.code == "ignored_ownership_domain"));
    assert_eq!(build_pages_bundle(root).unwrap().model.pdus[0].item.domain.as_deref(), Some("domain-adas"));
    let owners = arction_core::generate_codeowners(root).unwrap();
    assert!(owners.content.contains("/communication/sockets.yaml @ee/adas\n"), "{}", owners.content);
    fs::write(root.join("communication/sockets.yaml"), comm.replace("domain: domain-platform", "domain: domain-platform\n    owner: team-override")).unwrap();
    let explicit = check_project(root);
    assert_eq!(explicit.resolved_owners["pdu-cam"], "team-override");
    assert_eq!(explicit.resolved_owners["video"], "team-adas");
}
