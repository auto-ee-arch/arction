use arction_core::matrix::{
    derive_communication_matrix, export_communication_matrix, MatrixExportFormat,
    MatrixExportOptions,
};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn write_file(root: &Path, rel_path: &str, content: &str) {
    let path = root.join(rel_path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(&path, content).expect("write fixture file");
}

/// Independent RFC 4180 CSV parser for verifying exported CSV structure and cell values.
fn parse_csv(input: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut chars = input.chars().peekable();
    let mut in_quotes = false;

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else {
            match c {
                '"' => in_quotes = true,
                ',' => {
                    row.push(std::mem::take(&mut field));
                }
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    row.push(std::mem::take(&mut field));
                    rows.push(std::mem::take(&mut row));
                }
                '\n' => {
                    row.push(std::mem::take(&mut field));
                    rows.push(std::mem::take(&mut row));
                }
                other => field.push(other),
            }
        }
    }
    assert!(!in_quotes, "unterminated quoted field in CSV");
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

fn create_full_v2_fixture() -> TempDir {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"schema_version: 2
project:
  id: matrix-fixture
  name: Matrix Export Fixture
budgets:
  reprogramming:
    efficiency: 0.5
    warning_pct: 80.0
    error_pct: 100.0
"#,
    );

    write_file(
        root,
        "teams.yaml",
        r#"teams:
  - id: team-adas
    name: ADAS Team
  - id: team-body
    name: Body Team
  - id: team-platform
    name: Platform Team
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

    write_file(
        root,
        "logical/all.yaml",
        r#"functions:
  - id: fn-radar
    name: Radar Sensing
    domain: domain-adas
  - id: fn-ccu
    name: Central Compute
    domain: domain-platform
  - id: fn-zcu
    name: Zone Controller
    domain: domain-body
  - id: fn-latch
    name: Door Latch
    domain: domain-body
  - id: fn-hmi
    name: Cockpit Display
    domain: domain-platform
interfaces:
  - id: if-radar-can
    name: Radar Targets
    kind: signal
    domain: domain-adas
    producer: fn-radar
    consumers: [fn-ccu]
    payload_bytes: 8
    rate_hz: 50
    data_elements:
      - id: de-radar-dist
        name: Target Distance
        type: uint
        length_bits: 16
        factor: 0.05
        offset: 0
        min: 0
        max: 250
        unit: m
  - id: if-latch-cmd
    name: Latch Command
    kind: signal
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-latch]
    payload_bytes: 2
    rate_hz: 50
    data_elements:
      - id: de-latch-pos
        name: Latch Position
        type: uint
        length_bits: 8
        min: 0
        max: 1
  - id: if-cam-udp
    name: Camera Stream
    kind: signal
    domain: domain-adas
    producer: fn-radar
    consumers: [fn-ccu]
    avg_mbps: 100.0
    peak_mbps: 150.0
    vlan_id: 10
  - id: if-ctrl-tcp
    name: Control Command
    kind: signal
    domain: domain-platform
    producer: fn-ccu
    consumers: [fn-zcu]
    payload_bytes: 4
    rate_hz: 100
    vlan_id: 10
    data_elements:
      - id: de-ctrl-mode
        name: Control Mode
        type: uint
        length_bits: 8
  - id: if-display-someip
    name: Display Video Service
    kind: service
    domain: domain-platform
    producer: fn-ccu
    consumers: [fn-hmi]
    avg_mbps: 10.0
    peak_mbps: 20.0
    vlan_id: 20
  - id: if-body-dds
    name: Body State Service
    kind: service
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-ccu]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
"#,
    );

    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"nodes:
  - id: node-tester
    name: OBD-II DoIP Tester
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 100.0
        ethernet: {vlan_network: net-eth, tagged_vlans: [10, 20]}
    diagnostics:
      role: tester
      doip:
        logical_address: 0x0E00
        routing_activation: [default]
      uds:
        services: ["0x10", "0x22", "0x34", "0x36", "0x37"]
        sessions: [default, programming]
        security_levels: [programming]
  - id: node-ccu
    name: Central Compute Unit
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000.0
        ethernet: {vlan_network: net-eth, tagged_vlans: [10, 20]}
    diagnostics:
      role: gateway
      doip:
        logical_address: 0x0100
        routing_activation: [default]
      uds:
        services: ["0x10", "0x22", "0x34", "0x36", "0x37"]
        sessions: [default, extended, programming]
        security_levels: [level_1, programming]
      reprogramming:
        image_mb: 120.0
        max_time_min: 10.0
  - id: node-zcu
    name: Zone Controller
    kind: ecu
    domain: domain-body
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000.0
        ethernet: {vlan_network: net-eth, tagged_vlans: [10]}
    diagnostics:
      role: edge
      doip:
        logical_address: 0x0200
        routing_activation: [default]
      cantp:
        physical_request_id: 0x720
        functional_request_id: 0x7DF
        response_id: 0x728
      uds:
        services: ["0x10", "0x22"]
        sessions: [default]
      reprogramming:
        image_mb: 32.0
        max_time_min: 5.0
  - id: node-radar
    name: Front Radar
    kind: sensor
    domain: domain-adas
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000.0
        ethernet: {vlan_network: net-eth, tagged_vlans: [10]}
    diagnostics:
      role: node
      cantp:
        physical_request_id: 0x710
        functional_request_id: 0x7DF
        response_id: 0x718
      uds:
        services: ["0x10", "0x22"]
        sessions: [default, extended]
      reprogramming:
        image_mb: 4.0
        max_time_min: 5.0
  - id: node-latch
    name: Door Latch Actuator
    kind: actuator
    domain: domain-body
  - id: node-hmi
    name: Cockpit Display
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        technology: ethernet
        max_bandwidth_mbps: 1000.0
        ethernet: {vlan_network: net-eth, tagged_vlans: [20]}
"#,
    );

    write_file(
        root,
        "physical/networks/nets.yaml",
        r#"networks:
  - id: net-canfd
    name: Front CAN-FD
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: net-lin
    name: Latch LIN Bus
    technology: lin
    max_bandwidth_mbps: 0.0192
    domain: domain-body
  - id: net-eth
    name: Ethernet Backbone
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
    ethernet:
      vlans:
        - {id: 10, name: ADAS, subnet: 10.10.0.0/24}
        - {id: 20, name: Cockpit, subnet: 10.20.0.0/24}
links:
  - id: link-radar-can
    name: Radar CAN
    from_node: node-radar
    network: net-canfd
    domain: domain-platform
  - id: link-ccu-can
    name: CCU CAN
    from_node: node-ccu
    network: net-canfd
    domain: domain-platform
  - id: link-zcu-lin
    name: ZCU LIN
    from_node: node-zcu
    network: net-lin
    domain: domain-body
  - id: link-latch-lin
    name: Latch LIN
    from_node: node-latch
    network: net-lin
    domain: domain-body
  - id: link-tester-eth
    name: Tester Eth
    from_node: node-tester
    from_port: eth0
    network: net-eth
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-ccu-eth
    name: CCU Eth
    from_node: node-ccu
    from_port: eth0
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-zcu-eth
    name: ZCU Eth
    from_node: node-zcu
    from_port: eth0
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-radar-eth
    name: Radar Eth
    from_node: node-radar
    from_port: eth0
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-hmi-eth
    name: HMI Eth
    from_node: node-hmi
    from_port: eth0
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#,
    );

    write_file(
        root,
        "allocations/alloc.yaml",
        r#"function_allocations:
  - {id: alloc-radar, function: fn-radar, node: node-radar, domain: domain-adas}
  - {id: alloc-ccu, function: fn-ccu, node: node-ccu, domain: domain-platform}
  - {id: alloc-zcu, function: fn-zcu, node: node-zcu, domain: domain-body}
  - {id: alloc-latch, function: fn-latch, node: node-latch, domain: domain-body}
  - {id: alloc-hmi, function: fn-hmi, node: node-hmi, domain: domain-platform}
interface_routes:
  - id: route-radar-can
    interface: if-radar-can
    path: [link-radar-can, net-canfd, link-ccu-can]
    domain: domain-adas
  - id: route-cam-udp
    interface: if-cam-udp
    path: [link-radar-eth, net-eth, link-ccu-eth]
    domain: domain-adas
diagnostic_routes:
  - id: droute-radar
    tester: node-tester
    target: node-radar
    path: [link-tester-eth, net-eth, link-ccu-eth, link-ccu-can, net-canfd, link-radar-can]
"#,
    );

    write_file(
        root,
        "communication/matrix.yaml",
        r#"pdus:
  - id: pdu-radar
    name: Radar Targets PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - {element: de-radar-dist, start_bit: 0, byte_order: little_endian}
  - id: pdu-latch
    name: Latch Command PDU
    length_kind: fixed
    length_bytes: 2
    mappings:
      - {element: de-latch-pos, start_bit: 0, byte_order: little_endian}
  - id: pdu-cam
    name: Camera Video PDU
    length_kind: variable
    max_length_bytes: 65536
    mappings:
      - {interface: if-cam-udp, start_bit: 0, byte_order: big_endian}
  - id: pdu-ctrl
    name: Control Command PDU
    length_kind: fixed
    length_bytes: 4
    mappings:
      - {element: de-ctrl-mode, start_bit: 0, byte_order: little_endian}
frames:
  - id: frame-radar
    name: Radar Frame
    network: net-canfd
    pdu: pdu-radar
    can_id: 0x100
    id_format: standard
    fd: true
    brs: true
    length_bytes: 8
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-radar
  - id: frame-latch
    name: Latch Frame
    network: net-lin
    pdu: pdu-latch
    frame_id: 16
    length_bytes: 2
    publisher: node-zcu
schedule_tables:
  - id: sched-latch
    name: Latch Schedule
    network: net-lin
    slots:
      - {frame: frame-latch, delay_ms: 20}
socket_connections:
  - id: sock-cam-udp
    name: Camera Stream UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    priority: 6
    pdus: [pdu-cam]
    provider: {node: node-radar, ip: 10.10.0.30, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: 5000}
  - id: sock-ctrl-tcp
    name: Control Command TCP
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-ctrl]
    provider: {node: node-ccu, ip: 10.10.0.10, l4_port: 30500}
    consumers:
      - {node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}
    tcp:
      role: server
      connection: persistent
service_bindings:
  - id: sb-display-someip
    name: Display Video SOME/IP
    interface: if-display-someip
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
      sd: {multicast_ip: 224.244.224.245, port: 30490, ttl_s: 3}
      methods:
        - {id: 0x0001, name: SetLayout, kind: request_response, avg_mbps: 1.0, peak_mbps: 2.0}
      events:
        - {id: 0x8001, name: VideoFrame, avg_mbps: 9.0, peak_mbps: 18.0}
      eventgroups:
        - {id: 1, name: VideoEvents, events: [0x8001], multicast_ip: 239.20.0.1, multicast_port: 30511}
  - id: sb-body-dds
    name: Body State DDS
    interface: if-body-dds
    protocol: dds
    network: net-eth
    vlan_id: 10
    provider: {node: node-zcu, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/BodyState
          type_name: BodyStateMsg
          qos: {reliability: reliable, durability: transient_local, history: keep_last, depth: 10, deadline_ms: 50}
          readers:
            - {node: node-ccu, qos: {reliability: reliable, durability: transient_local, history: keep_last, depth: 5, deadline_ms: 100}}
          avg_mbps: 2.0
          peak_mbps: 4.0
"#,
    );

    dir
}

#[test]
fn derives_full_communication_matrix_and_exports_deterministic_csv_without_segment_columns() {
    let project = create_full_v2_fixture();
    let matrix = derive_communication_matrix(project.path(), &MatrixExportOptions::default())
        .expect("derive communication matrix");

    assert_eq!(matrix.project_id, "matrix-fixture");
    assert_eq!(matrix.can_rows.len(), 1);
    assert_eq!(matrix.lin_rows.len(), 1);
    assert_eq!(matrix.lin_schedule_rows.len(), 1);
    assert_eq!(matrix.socket_rows.len(), 2);
    assert_eq!(matrix.someip_rows.len(), 2);
    assert_eq!(matrix.dds_rows.len(), 1);
    assert_eq!(matrix.diagnostic_node_rows.len(), 4);
    assert!(!matrix.diagnostic_can_rows.is_empty());
    assert_eq!(matrix.reprogramming_rows.len(), 3);

    let csv_bytes_1 = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Csv,
        &MatrixExportOptions::default(),
    )
    .expect("export csv 1");
    let csv_bytes_2 = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Csv,
        &MatrixExportOptions::default(),
    )
    .expect("export csv 2");
    assert_eq!(csv_bytes_1, csv_bytes_2, "CSV export must be deterministic");

    let csv_text = String::from_utf8(csv_bytes_1).expect("UTF-8 CSV");
    let rows = parse_csv(&csv_text);
    assert!(rows.len() > 10, "expected header + all protocol & diagnostics rows");

    let header = &rows[0];
    assert!(
        !header.iter().any(|h| h.to_ascii_lowercase().contains("segment")),
        "CSV header must never contain segment-count columns: {header:?}"
    );
    assert!(
        header.iter().any(|h| h == "signal_mapping_or_qos"),
        "CSV header must use glossary-aligned 'signal_mapping_or_qos': {header:?}"
    );
    assert!(
        header.iter().any(|h| h == "member_or_data_element"),
        "CSV header must use glossary-aligned 'member_or_data_element': {header:?}"
    );
    assert!(
        !header.iter().any(|h| h.contains("bit_layout")),
        "CSV header must not use glossary-forbidden 'bit_layout': {header:?}"
    );
    for (idx, row) in rows.iter().enumerate() {
        assert_eq!(
            row.len(),
            header.len(),
            "RFC 4180 CSV row {idx} column count mismatch"
        );
    }

    let protocols: Vec<&str> = rows[1..].iter().map(|r| r[0].as_str()).collect();
    for expected in [
        "CAN-FD",
        "LIN",
        "LIN_SCHEDULE_TABLE",
        "UDP",
        "TCP",
        "SOME/IP",
        "DDS",
        "DIAGNOSTICS_NODE",
        "DIAGNOSTICS_CANTP",
        "REPROGRAMMING_BUDGET",
    ] {
        assert!(
            protocols.contains(&expected),
            "expected protocol section '{expected}' in CSV, got {protocols:?}"
        );
    }
    assert!(
        csv_text.contains("schedule_tables: sched-latch"),
        "LIN CSV transport must use glossary term 'schedule_tables:'"
    );

    // Spot-check key values across sections
    assert!(csv_text.contains("0x100"));
    assert!(csv_text.contains("Target Distance"));
    assert!(csv_text.contains("sched-latch"));
    assert!(csv_text.contains("sock-ctrl-tcp"));
    assert!(csv_text.contains("0x1001"));
    assert!(csv_text.contains("Vehicle/BodyState"));
    assert!(csv_text.contains("0x0E00"));
    assert!(csv_text.contains("0x710"));
    assert!(csv_text.contains("120"));
}

/// Minimal independent PKZIP reader verifying local headers, CRC32, and deflate streams.
fn read_zip_entries(zip: &[u8]) -> std::collections::BTreeMap<String, Vec<u8>> {
    use flate2::read::DeflateDecoder;
    use flate2::Crc;
    use std::io::Read;

    let mut entries = std::collections::BTreeMap::new();
    let eocd_pos = (0..=zip.len().saturating_sub(22))
        .rev()
        .find(|&i| &zip[i..i + 4] == b"PK\x05\x06")
        .expect("ZIP end of central directory signature");

    let cd_count = u16::from_le_bytes([zip[eocd_pos + 10], zip[eocd_pos + 11]]) as usize;
    let cd_offset = u32::from_le_bytes([
        zip[eocd_pos + 16],
        zip[eocd_pos + 17],
        zip[eocd_pos + 18],
        zip[eocd_pos + 19],
    ]) as usize;

    let mut pos = cd_offset;
    for _ in 0..cd_count {
        assert_eq!(&zip[pos..pos + 4], b"PK\x01\x02", "central dir signature");
        let method = u16::from_le_bytes([zip[pos + 10], zip[pos + 11]]);
        let expected_crc = u32::from_le_bytes([
            zip[pos + 16],
            zip[pos + 17],
            zip[pos + 18],
            zip[pos + 19],
        ]);
        let comp_size = u32::from_le_bytes([
            zip[pos + 20],
            zip[pos + 21],
            zip[pos + 22],
            zip[pos + 23],
        ]) as usize;
        let uncomp_size = u32::from_le_bytes([
            zip[pos + 24],
            zip[pos + 25],
            zip[pos + 26],
            zip[pos + 27],
        ]) as usize;
        let name_len = u16::from_le_bytes([zip[pos + 28], zip[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([zip[pos + 30], zip[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([zip[pos + 32], zip[pos + 33]]) as usize;
        let local_offset = u32::from_le_bytes([
            zip[pos + 42],
            zip[pos + 43],
            zip[pos + 44],
            zip[pos + 45],
        ]) as usize;

        let name = std::str::from_utf8(&zip[pos + 46..pos + 46 + name_len])
            .expect("UTF-8 ZIP entry name")
            .to_string();

        assert_eq!(
            &zip[local_offset..local_offset + 4],
            b"PK\x03\x04",
            "local file header signature for {name}"
        );
        let l_name_len =
            u16::from_le_bytes([zip[local_offset + 26], zip[local_offset + 27]]) as usize;
        let l_extra_len =
            u16::from_le_bytes([zip[local_offset + 28], zip[local_offset + 29]]) as usize;
        let data_start = local_offset + 30 + l_name_len + l_extra_len;
        let comp_slice = &zip[data_start..data_start + comp_size];

        let data = match method {
            0 => comp_slice.to_vec(),
            8 => {
                let mut decoder = DeflateDecoder::new(comp_slice);
                let mut buf = Vec::with_capacity(uncomp_size);
                decoder
                    .read_to_end(&mut buf)
                    .expect("inflate ZIP entry");
                buf
            }
            other => panic!("unexpected ZIP compression method {other}"),
        };

        assert_eq!(data.len(), uncomp_size, "uncompressed size mismatch for {name}");
        let mut crc = Crc::new();
        crc.update(&data);
        assert_eq!(crc.sum(), expected_crc, "CRC32 mismatch for {name}");

        entries.insert(name, data);
        pos += 46 + name_len + extra_len + comment_len;
    }

    entries
}

fn unescape_xml(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn extract_sheet_names(workbook_xml: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = workbook_xml;
    while let Some(idx) = rest.find("<sheet ") {
        rest = &rest[idx + 7..];
        let end = rest.find('>').expect("sheet tag end");
        let attrs = &rest[..end];
        if let Some(n_idx) = attrs.find("name=\"") {
            let after = &attrs[n_idx + 6..];
            let q_end = after.find('"').expect("closing quote");
            names.push(unescape_xml(&after[..q_end]));
        }
        rest = &rest[end + 1..];
    }
    names
}

fn extract_sheet_rows(sheet_xml: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut rest = sheet_xml;
    while let Some(r_start) = rest.find("<row ") {
        rest = &rest[r_start..];
        let r_end = rest.find("</row>").expect("closing </row>");
        let row_body = &rest[..r_end];
        let mut cells = Vec::new();
        let mut c_rest = row_body;
        while let Some(c_start) = c_rest.find("<c ") {
            c_rest = &c_rest[c_start..];
            let c_end = c_rest.find("</c>").expect("closing </c>");
            let cell_xml = &c_rest[..c_end];
            if let Some(t_start) = cell_xml.find("<t") {
                let after_t = &cell_xml[t_start..];
                let gt = after_t.find('>').expect("<t> end");
                let t_end = after_t.find("</t>").expect("</t>");
                cells.push(unescape_xml(&after_t[gt + 1..t_end]));
            } else if let Some(v_start) = cell_xml.find("<v>") {
                let after_v = &cell_xml[v_start + 3..];
                let v_end = after_v.find("</v>").expect("</v>");
                cells.push(after_v[..v_end].to_string());
            } else {
                cells.push(String::new());
            }
            c_rest = &c_rest[c_end + 4..];
        }
        rows.push(cells);
        rest = &rest[r_end + 6..];
    }
    rows
}

#[test]
fn exports_deterministic_multisheet_xlsx_with_one_sheet_per_protocol_plus_diagnostics() {
    let project = create_full_v2_fixture();
    let xlsx_1 = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Xlsx,
        &MatrixExportOptions::default(),
    )
    .expect("export xlsx 1");
    let xlsx_2 = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Xlsx,
        &MatrixExportOptions::default(),
    )
    .expect("export xlsx 2");
    assert_eq!(xlsx_1, xlsx_2, "XLSX export must be byte-for-byte deterministic");

    let entries = read_zip_entries(&xlsx_1);
    for required in [
        "[Content_Types].xml",
        "_rels/.rels",
        "xl/workbook.xml",
        "xl/_rels/workbook.xml.rels",
        "xl/styles.xml",
        "xl/worksheets/sheet1.xml",
        "xl/worksheets/sheet2.xml",
        "xl/worksheets/sheet3.xml",
        "xl/worksheets/sheet4.xml",
        "xl/worksheets/sheet5.xml",
        "xl/worksheets/sheet6.xml",
    ] {
        assert!(entries.contains_key(required), "missing OOXML part {required}");
    }

    let workbook_xml = std::str::from_utf8(&entries["xl/workbook.xml"]).expect("UTF-8 workbook");
    let sheet_names = extract_sheet_names(workbook_xml);
    assert_eq!(
        sheet_names,
        vec![
            "CAN and CAN-FD",
            "LIN",
            "Ethernet UDP-TCP",
            "SOME-IP",
            "DDS",
            "Diagnostics",
        ]
    );

    let can_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet1.xml"]).unwrap());
    assert!(can_rows.iter().flatten().any(|c| c == "0x100"));
    assert!(can_rows.iter().flatten().any(|c| c == "Target Distance"));
    assert!(can_rows.iter().flatten().any(|c| c == "de-radar-dist"));

    let lin_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet2.xml"]).unwrap());
    assert!(lin_rows.iter().flatten().any(|c| c == "frame-latch"));
    assert!(lin_rows.iter().flatten().any(|c| c == "sched-latch"));

    let sock_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet3.xml"]).unwrap());
    assert!(
        !sock_rows[0]
            .iter()
            .any(|h| h.to_ascii_lowercase().contains("segment")),
        "Ethernet UDP-TCP XLSX sheet must never contain segment-count columns: {:?}",
        sock_rows[0]
    );
    assert!(sock_rows.iter().flatten().any(|c| c == "sock-cam-udp"));
    assert!(sock_rows.iter().flatten().any(|c| c == "sock-ctrl-tcp"));
    assert!(sock_rows.iter().flatten().any(|c| c == "persistent"));

    let someip_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet4.xml"]).unwrap());
    assert!(someip_rows.iter().flatten().any(|c| c == "0x1001"));
    assert!(someip_rows.iter().flatten().any(|c| c == "SetLayout"));
    assert!(someip_rows.iter().flatten().any(|c| c == "VideoFrame"));

    let dds_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet5.xml"]).unwrap());
    assert!(dds_rows.iter().flatten().any(|c| c == "Vehicle/BodyState"));
    assert!(dds_rows.iter().flatten().any(|c| c == "BodyStateMsg"));

    let diag_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet6.xml"]).unwrap());
    assert!(diag_rows.iter().flatten().any(|c| c == "0x0E00"));
    assert!(diag_rows.iter().flatten().any(|c| c == "0x710"));
    assert!(diag_rows.iter().flatten().any(|c| c.contains("Reprogramming Budget")));
    assert!(diag_rows.iter().flatten().any(|c| c == "120"));
}

#[test]
fn exports_deterministic_self_contained_html_with_zero_external_references_and_escapes_html() {
    let project = create_full_v2_fixture();
    let html_1 = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Html,
        &MatrixExportOptions::default(),
    )
    .expect("export html 1");
    let html_2 = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Html,
        &MatrixExportOptions::default(),
    )
    .expect("export html 2");
    assert_eq!(html_1, html_2, "HTML export must be byte-for-byte deterministic");

    let html = String::from_utf8(html_1).expect("UTF-8 HTML");
    assert!(html.starts_with("<!DOCTYPE html>"));
    assert!(html.contains("<style>"));
    assert!(html.contains("Matrix Export Fixture"));

    // Zero external CDN / network references
    let lower = html.to_ascii_lowercase();
    for forbidden in ["http://", "https://", "<link ", "<script src", "@import", "//cdn"] {
        assert!(
            !lower.contains(forbidden),
            "self-contained HTML must not contain external reference '{forbidden}'"
        );
    }

    // All protocol sections + Diagnostics + Reprogramming Budget present
    for expected in [
        "CAN / CAN-FD",
        "LIN",
        "LIN ScheduleTable Slots",
        "ScheduleTables",
        "Ethernet UDP / TCP",
        "SOME/IP",
        "DDS",
        "Diagnostics",
        "Derived UDS CAN-TP",
        "Reprogramming Budget",
        "0x100",
        "Target Distance",
        "sched-latch",
        "sock-ctrl-tcp",
        "0x1001",
        "Vehicle/BodyState",
        "0x0E00",
        "0x710",
    ] {
        assert!(html.contains(expected), "HTML export missing '{expected}'");
    }
    assert!(
        !html.contains("LIN Schedule Slots"),
        "HTML must not use glossary-forbidden 'LIN Schedule Slots'"
    );

    // Socket section must never contain a segment-count column header
    let sock_section_start = html.find("id=\"sockets\"").expect("sockets section");
    let someip_section_start = html.find("id=\"someip\"").expect("someip section");
    let sock_section = &html[sock_section_start..someip_section_start];
    assert!(
        !sock_section.to_ascii_lowercase().contains("segment"),
        "HTML SocketConnections section must not mention segments"
    );

    // Reject writing exports to semantic YAML files
    let yaml_err = arction_core::matrix::write_matrix_export(
        project.path(),
        MatrixExportFormat::Csv,
        &project.path().join("communication/matrix.yaml"),
        &MatrixExportOptions::default(),
    )
    .expect_err("must reject writing matrix export to .yaml");
    assert!(yaml_err.to_string().contains("YAML"));

    // Network filter scopes output cleanly
    let filtered = derive_communication_matrix(
        project.path(),
        &MatrixExportOptions {
            network: Some("net-lin".to_string()),
        },
    )
    .expect("filtered matrix");
    assert!(filtered.can_rows.is_empty());
    assert_eq!(filtered.lin_rows.len(), 1);
    assert_eq!(filtered.lin_schedule_rows.len(), 1);
    assert!(filtered.socket_rows.is_empty());
    assert!(filtered.someip_rows.is_empty());
    assert!(filtered.dds_rows.is_empty());
}

#[test]
fn export_matrix_ignores_malformed_visual_layout_files() {
    let project = create_full_v2_fixture();
    write_file(
        project.path(),
        ".arction/views/communication.layout.yaml",
        "not: [valid: yaml: {{{",
    );

    let matrix = derive_communication_matrix(project.path(), &MatrixExportOptions::default())
        .expect("semantic matrix derivation must ignore visual layout files");
    assert_eq!(matrix.can_rows.len(), 1);

    let csv_bytes = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Csv,
        &MatrixExportOptions::default(),
    )
    .expect("export_communication_matrix must succeed despite malformed layout file");
    assert!(!csv_bytes.is_empty());
}

#[test]
fn network_filter_rejects_unknown_network_and_scopes_diagnostics_and_reprogramming() {
    let project = create_full_v2_fixture();

    // Unknown Network ID must fail with a clear error instead of returning empty output
    let err = derive_communication_matrix(
        project.path(),
        &MatrixExportOptions {
            network: Some("net-does-not-exist".to_string()),
        },
    )
    .expect_err("unknown network ID must return an error");
    assert!(
        err.to_string().contains("net-does-not-exist"),
        "error should name the unknown network ID: {err}"
    );

    // Filtering by net-lin must NOT pull in node-zcu into diagnostics or reprogramming
    // just because node-zcu has a physical LIN link; its diagnostic path is Ethernet-only.
    let lin_matrix = derive_communication_matrix(
        project.path(),
        &MatrixExportOptions {
            network: Some("net-lin".to_string()),
        },
    )
    .expect("net-lin filtered matrix");
    assert!(
        lin_matrix.diagnostic_node_rows.is_empty(),
        "net-lin has no diagnostic routes or CAN-TP rows, got {:?}",
        lin_matrix.diagnostic_node_rows
    );
    assert!(
        lin_matrix.reprogramming_rows.is_empty(),
        "net-lin has no reprogramming routes, got {:?}",
        lin_matrix.reprogramming_rows
    );

    // Filtering by net-canfd includes only diagnostic nodes/reprogramming whose path traverses net-canfd
    let can_matrix = derive_communication_matrix(
        project.path(),
        &MatrixExportOptions {
            network: Some("net-canfd".to_string()),
        },
    )
    .expect("net-canfd filtered matrix");
    let diag_ids: Vec<&str> = can_matrix
        .diagnostic_node_rows
        .iter()
        .map(|r| r.node_id.as_str())
        .collect();
    assert!(diag_ids.contains(&"node-radar"), "expected node-radar in {diag_ids:?}");
    assert!(diag_ids.contains(&"node-tester"), "expected node-tester in {diag_ids:?}");
    assert!(
        !diag_ids.contains(&"node-zcu"),
        "Ethernet-only node-zcu must not appear under net-canfd: {diag_ids:?}"
    );
    assert!(
        !diag_ids.contains(&"node-ccu"),
        "Ethernet-only diagnostic target node-ccu must not appear via physical link fallback: {diag_ids:?}"
    );

    let tester_row = can_matrix
        .diagnostic_node_rows
        .iter()
        .find(|r| r.node_id == "node-tester")
        .expect("tester row");
    assert_eq!(
        tester_row.resolved_paths,
        vec!["Initiator (1 targets)".to_string()],
        "tester target count must reflect only routes traversing net-canfd"
    );

    let reprog_ids: Vec<&str> = can_matrix
        .reprogramming_rows
        .iter()
        .map(|r| r.node_id.as_str())
        .collect();
    assert_eq!(
        reprog_ids,
        vec!["node-radar"],
        "reprogramming rows under net-canfd must exclude Ethernet-only node-ccu and node-zcu"
    );
}

#[test]
fn exports_data_element_enum_pdu_protection_and_socket_scaling_metadata() {
    let project = create_full_v2_fixture();
    // Enrich fixture with DataElement enum (including multi-digit numeric keys),
    // PDU e2e/secoc protection, and SocketConnection DataElement scaling/range/unit.
    write_file(
        project.path(),
        "logical/all.yaml",
        r#"functions:
  - id: fn-radar
    name: Radar Sensing
    domain: domain-adas
  - id: fn-ccu
    name: Central Compute
    domain: domain-platform
  - id: fn-zcu
    name: Zone Controller
    domain: domain-body
  - id: fn-latch
    name: Door Latch
    domain: domain-body
  - id: fn-hmi
    name: Cockpit Display
    domain: domain-platform
interfaces:
  - id: if-radar-can
    name: Radar Targets
    kind: signal
    domain: domain-adas
    producer: fn-radar
    consumers: [fn-ccu]
    payload_bytes: 8
    rate_hz: 50
    data_elements:
      - id: de-radar-dist
        name: Target Distance
        type: uint
        length_bits: 16
        factor: 0.05
        offset: 0
        min: 0
        max: 250
        unit: m
        enum: {"0": Idle, "1": Track, "10": Alert, "2": Hold}
  - id: if-latch-cmd
    name: Latch Command
    kind: signal
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-latch]
    payload_bytes: 2
    rate_hz: 50
    data_elements:
      - id: de-latch-pos
        name: Latch Position
        type: uint
        length_bits: 8
        min: 0
        max: 1
        enum: {"0": Closed, "1": Open}
  - id: if-cam-udp
    name: Camera Stream
    kind: signal
    domain: domain-adas
    producer: fn-radar
    consumers: [fn-ccu]
    avg_mbps: 100.0
    peak_mbps: 150.0
    vlan_id: 10
  - id: if-ctrl-tcp
    name: Control Command
    kind: signal
    domain: domain-platform
    producer: fn-ccu
    consumers: [fn-zcu]
    payload_bytes: 4
    rate_hz: 100
    vlan_id: 10
    data_elements:
      - id: de-ctrl-mode
        name: Control Mode
        type: int
        length_bits: 16
        factor: 0.5
        offset: -10
        min: -10
        max: 117.5
        unit: Nm
        enum: {"0": Off, "1": Active}
  - id: if-display-someip
    name: Display Video Service
    kind: service
    domain: domain-platform
    producer: fn-ccu
    consumers: [fn-hmi]
    avg_mbps: 10.0
    peak_mbps: 20.0
    vlan_id: 20
  - id: if-body-dds
    name: Body State Service
    kind: service
    domain: domain-body
    producer: fn-zcu
    consumers: [fn-ccu]
    avg_mbps: 2.0
    peak_mbps: 4.0
    vlan_id: 10
"#,
    );
    write_file(
        project.path(),
        "communication/matrix.yaml",
        r#"pdus:
  - id: pdu-radar
    name: Radar Targets PDU
    length_kind: fixed
    length_bytes: 8
    e2e: {reserved_bits: 16}
    secoc: {reserved_bits: 64}
    mappings:
      - {element: de-radar-dist, start_bit: 0, byte_order: little_endian}
  - id: pdu-latch
    name: Latch Command PDU
    length_kind: fixed
    length_bytes: 2
    mappings:
      - {element: de-latch-pos, start_bit: 0, byte_order: little_endian}
  - id: pdu-cam
    name: Camera Video PDU
    length_kind: variable
    max_length_bytes: 65536
    mappings:
      - {interface: if-cam-udp, start_bit: 0, byte_order: big_endian}
  - id: pdu-ctrl
    name: Control Command PDU
    length_kind: fixed
    length_bytes: 4
    e2e: {reserved_bits: 32}
    mappings:
      - {element: de-ctrl-mode, start_bit: 0, byte_order: little_endian}
frames:
  - id: frame-radar
    name: Radar Frame
    network: net-canfd
    pdu: pdu-radar
    can_id: 0x100
    id_format: standard
    fd: true
    brs: true
    length_bytes: 8
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-radar
  - id: frame-latch
    name: Latch Frame
    network: net-lin
    pdu: pdu-latch
    frame_id: 16
    length_bytes: 2
    publisher: node-zcu
schedule_tables:
  - id: sched-latch
    name: Latch Schedule
    network: net-lin
    slots:
      - {frame: frame-latch, delay_ms: 20}
socket_connections:
  - id: sock-cam-udp
    name: Camera Stream UDP
    protocol: udp
    network: net-eth
    vlan_id: 10
    priority: 6
    pdus: [pdu-cam]
    provider: {node: node-radar, ip: 10.10.0.30, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: 5000}
  - id: sock-ctrl-tcp
    name: Control Command TCP
    protocol: tcp
    network: net-eth
    vlan_id: 10
    pdus: [pdu-ctrl]
    provider: {node: node-ccu, ip: 10.10.0.10, l4_port: 30500}
    consumers:
      - {node: node-zcu, ip: 10.10.0.20, l4_port: dynamic}
    tcp:
      role: server
      connection: persistent
"#,
    );

    let csv = String::from_utf8(
        export_communication_matrix(
            project.path(),
            MatrixExportFormat::Csv,
            &MatrixExportOptions::default(),
        )
        .expect("csv"),
    )
    .unwrap();
    let xlsx = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Xlsx,
        &MatrixExportOptions::default(),
    )
    .expect("xlsx");
    let html = String::from_utf8(
        export_communication_matrix(
            project.path(),
            MatrixExportFormat::Html,
            &MatrixExportOptions::default(),
        )
        .expect("html"),
    )
    .unwrap();

    // Numeric-sorted enum values & PDU E2E/SecOC protection in CSV
    assert!(csv.contains("E2E (16b), SecOC (64b)"), "CSV missing CAN PDU protection: {csv}");
    assert!(csv.contains("0=Idle; 1=Track; 2=Hold; 10=Alert"), "CSV missing sorted CAN enum: {csv}");
    assert!(csv.contains("0=Closed; 1=Open"), "CSV missing LIN enum: {csv}");
    let tcp_csv_line = csv
        .lines()
        .find(|l| l.contains("sock-ctrl-tcp"))
        .expect("TCP socket CSV line");
    for needle in [
        "E2E (32b)",
        "int",
        "factor=0.5, offset=-10",
        "range=[-10..117.5]",
        "Nm",
        "0=Off; 1=Active",
    ] {
        assert!(
            tcp_csv_line.contains(needle),
            "TCP socket CSV row missing '{needle}': {tcp_csv_line}"
        );
    }

    // XLSX sheets
    let entries = read_zip_entries(&xlsx);
    let can_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet1.xml"]).unwrap());
    assert!(can_rows[0].iter().any(|h| h == "PDU Protection"));
    assert!(can_rows[0].iter().any(|h| h == "Enum Values"));
    assert!(can_rows.iter().flatten().any(|c| c == "E2E (16b), SecOC (64b)"));
    assert!(can_rows.iter().flatten().any(|c| c == "0=Idle; 1=Track; 2=Hold; 10=Alert"));

    let sock_rows = extract_sheet_rows(std::str::from_utf8(&entries["xl/worksheets/sheet3.xml"]).unwrap());
    assert!(!sock_rows[0].iter().any(|h| h.to_ascii_lowercase().contains("segment")));
    for col in ["PDU Protection", "Data Type", "Factor", "Offset", "Min", "Max", "Unit", "Enum Values"] {
        assert!(
            sock_rows[0].iter().any(|h| h == col),
            "Ethernet UDP-TCP XLSX sheet missing column '{col}': {:?}",
            sock_rows[0]
        );
    }
    let tcp_sheet_row = sock_rows
        .iter()
        .find(|r| r.iter().any(|c| c == "sock-ctrl-tcp"))
        .expect("sock-ctrl-tcp XLSX row");
    for val in ["E2E (32b)", "int", "0.5", "-10", "117.5", "Nm", "0=Off; 1=Active"] {
        assert!(
            tcp_sheet_row.iter().any(|c| c == val),
            "sock-ctrl-tcp XLSX row missing '{val}': {tcp_sheet_row:?}"
        );
    }

    // HTML sections
    assert!(html.contains("E2E (16b), SecOC (64b)"));
    assert!(html.contains("0=Idle; 1=Track; 2=Hold; 10=Alert"));
    let sock_start = html.find("id=\"sockets\"").expect("sockets section");
    let someip_start = html.find("id=\"someip\"").expect("someip section");
    let sock_html = &html[sock_start..someip_start];
    assert!(!sock_html.to_ascii_lowercase().contains("segment"));
    for needle in ["E2E (32b)", "0.5", "-10", "117.5", "Nm", "0=Off; 1=Active"] {
        assert!(
            sock_html.contains(needle),
            "HTML sockets section missing '{needle}'"
        );
    }
}

#[test]
fn xlsx_reprogramming_budget_cells_are_numeric_and_xml_escaping_is_xml10_safe() {
    let project = create_full_v2_fixture();
    let xlsx = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Xlsx,
        &MatrixExportOptions::default(),
    )
    .expect("xlsx");
    let entries = read_zip_entries(&xlsx);
    let sheet6 = std::str::from_utf8(&entries["xl/worksheets/sheet6.xml"]).unwrap();

    // Find the Reprogramming Budget row for node-ccu (columns I..L are Bottleneck Mbps, Est Time, Margin, Util %)
    let reprog_row = sheet6
        .lines()
        .find(|line| line.contains(">node-ccu</t>") && line.contains(">Link link-tester-eth</t>"))
        .expect("node-ccu reprogramming budget XML row");
    for col in ["I", "J", "K", "L"] {
        let marker = format!("<c r=\"{col}");
        let start = reprog_row
            .find(&marker)
            .unwrap_or_else(|| panic!("missing column {col} in reprogramming row: {reprog_row}"));
        let cell_end = reprog_row[start..]
            .find("</c>")
            .expect("closing </c>")
            + start;
        let cell = &reprog_row[start..=cell_end];
        assert!(
            !cell.contains("t=\"inlineStr\""),
            "Reprogramming Budget column {col} must be numeric, not inlineStr: {cell}"
        );
        assert!(
            cell.contains("<v>"),
            "Reprogramming Budget column {col} must contain numeric <v> element: {cell}"
        );
    }

    // Verify XML 1.0 illegal non-characters (\u{FFFE}, \u{FFFF}) are stripped and leading \t / embedded \n get xml:space="preserve"
    let mut matrix =
        derive_communication_matrix(project.path(), &MatrixExportOptions::default()).unwrap();
    matrix.can_rows[0].frame_name = "\tRadar\u{FFFE}\u{FFFF}\nFrame".to_string();
    let rendered =
        arction_core::matrix::render_communication_matrix(&matrix, MatrixExportFormat::Xlsx).unwrap();
    let custom_entries = read_zip_entries(&rendered);
    let sheet1 = std::str::from_utf8(&custom_entries["xl/worksheets/sheet1.xml"]).unwrap();
    assert!(!sheet1.contains('\u{FFFE}'), "XML 1.0 must strip U+FFFE");
    assert!(!sheet1.contains('\u{FFFF}'), "XML 1.0 must strip U+FFFF");
    assert!(
        sheet1.contains("<t xml:space=\"preserve\">\tRadar\nFrame</t>"),
        "Leading tab / embedded newline must set xml:space=\"preserve\": {sheet1}"
    );
}

#[test]
fn html_export_escapes_xss_metacharacters_and_labels_socket_rows_accurately() {
    let project = create_full_v2_fixture();
    let payload = r#"<script>alert("x")</script> & 'quoted'"#;
    let escaped = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quoted&#39;";

    let mut matrix =
        derive_communication_matrix(project.path(), &MatrixExportOptions::default()).unwrap();
    matrix.project_name = format!("Project {payload}");
    matrix.can_rows[0].frame_name = format!("Frame {payload}");
    matrix.can_rows[0].signal.signal_name = format!("Signal {payload}");
    matrix.diagnostic_node_rows[0].node_name = format!("Node {payload}");

    let html = String::from_utf8(arction_core::matrix::render_communication_matrix(
        &matrix,
        MatrixExportFormat::Html,
    ).unwrap())
    .unwrap();

    assert!(
        !html.contains("<script>"),
        "raw <script> tag must never appear in HTML output"
    );
    assert!(
        html.contains(&format!("Project {escaped}")),
        "project name must be HTML-escaped"
    );
    assert!(
        html.contains(&format!("Frame {escaped}")),
        "frame name must be HTML-escaped"
    );
    assert!(
        html.contains(&format!("Signal {escaped}")),
        "signal name must be HTML-escaped"
    );
    assert!(
        html.contains(&format!("Node {escaped}")),
        "diagnostic node name must be HTML-escaped"
    );
    assert!(
        html.contains("<div class=\"label\">SocketConnection Rows</div>"),
        "HTML summary card must label row count as 'SocketConnection Rows'"
    );
}

#[cfg(unix)]
#[test]
fn write_matrix_export_rejects_symlinks_pointing_to_yaml_files() {
    use std::os::unix::fs::symlink;

    let project = create_full_v2_fixture();
    let out_dir = TempDir::new().expect("out dir");
    let yaml_target = project.path().join("communication/matrix.yaml");
    let link_path = out_dir.path().join("innocent.csv");
    symlink(&yaml_target, &link_path).expect("create symlink to yaml");

    let err = arction_core::matrix::write_matrix_export(
        project.path(),
        MatrixExportFormat::Csv,
        &link_path,
        &MatrixExportOptions::default(),
    )
    .expect_err("must reject writing through a symlink targeting a .yaml file");
    assert!(
        err.to_string().contains("YAML"),
        "expected YAML rejection error, got: {err}"
    );
}

#[test]
fn opaque_signal_export_deducts_e2e_and_secoc_reserved_bits_in_csv_and_dbc() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 2\n");
    write_file(
        root,
        "teams.yaml",
        concat!(
            "teams:\n",
            "  - {id: team-body, name: Body}\n",
            "domains:\n",
            "  - {id: domain-body, name: Body, default_owner: team-body}\n",
        ),
    );
    write_file(
        root,
        "logical/body.yaml",
        concat!(
            "functions:\n",
            "  - {id: fn-ctrl, name: Ctrl, domain: domain-body}\n",
            "  - {id: fn-lamp, name: Lamp, domain: domain-body}\n",
            "interfaces:\n",
            "  - id: if-headlamp-matrix-cmd\n",
            "    name: Headlamp Matrix Command\n",
            "    kind: signal\n",
            "    domain: domain-body\n",
            "    producer: fn-ctrl\n",
            "    consumers: [fn-lamp]\n",
            "    bandwidth_mbps: 0.01\n",
        ),
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        concat!(
            "nodes:\n",
            "  - {id: node-zcu, name: ZCU, kind: ecu, domain: domain-body}\n",
            "  - {id: node-lamp, name: Lamp, kind: actuator, domain: domain-body}\n",
        ),
    );
    write_file(
        root,
        "physical/networks/nets.yaml",
        concat!(
            "networks:\n",
            "  - {id: net-canfd-front, name: Front CAN-FD, technology: can_fd, max_bandwidth_mbps: 5, domain: domain-body}\n",
            "links:\n",
            "  - {id: link-zcu-can, name: ZCU CAN, from_node: node-zcu, network: net-canfd-front, max_bandwidth_mbps: 5, domain: domain-body}\n",
            "  - {id: link-lamp-can, name: Lamp CAN, from_node: node-lamp, network: net-canfd-front, max_bandwidth_mbps: 5, domain: domain-body}\n",
        ),
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        concat!(
            "function_allocations:\n",
            "  - {id: alloc-ctrl, function: fn-ctrl, node: node-zcu, domain: domain-body}\n",
            "  - {id: alloc-lamp, function: fn-lamp, node: node-lamp, domain: domain-body}\n",
        ),
    );
    write_file(
        root,
        "communication/can.yaml",
        concat!(
            "pdus:\n",
            "  - id: pdu-headlamp\n",
            "    name: Headlamp PDU\n",
            "    length_kind: fixed\n",
            "    length_bytes: 8\n",
            "    e2e: {reserved_bits: 8}\n",
            "    mappings:\n",
            "      - {interface: if-headlamp-matrix-cmd, start_bit: 0, byte_order: little_endian}\n",
            "frames:\n",
            "  - id: frame-headlamp\n",
            "    name: Headlamp Frame\n",
            "    network: net-canfd-front\n",
            "    pdu: pdu-headlamp\n",
            "    length_bytes: 8\n",
            "    can_id: 0x201\n",
            "    id_format: standard\n",
            "    fd: true\n",
            "    brs: true\n",
            "    send_type: cyclic\n",
            "    cycle_ms: 50\n",
            "    transmitter: node-zcu\n",
        ),
    );

    let report = arction_core::check_project(root);
    assert_eq!(report.summary.errors, 0, "problems: {:#?}", report.problems);

    let matrix = derive_communication_matrix(root, &MatrixExportOptions::default()).unwrap();
    assert_eq!(matrix.can_rows.len(), 1);
    assert_eq!(
        matrix.can_rows[0].signal.length_bits,
        Some(56),
        "opaque signal without payload_bytes must use usable PDU bits (64 - 8 E2E = 56)"
    );

    let dbc = String::from_utf8(
        arction_core::matrix::render_communication_matrix(&matrix, MatrixExportFormat::Dbc)
            .unwrap(),
    )
    .unwrap();
    assert!(
        dbc.contains("SG_ if_headlamp_matrix_cmd : 0|56@1+"),
        "DBC must export 56-bit signal excluding E2E bits:\n{dbc}"
    );
}

#[test]
fn ldf_export_encodes_signed_negative_values_and_rejects_unrepresentable_unsigned_bounds() {
    let build_lin_project = |data_type: &str, min: f64, max: f64, unit: &str| {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path();
        write_file(root, "arction.yaml", "schema_version: 2\n");
        write_file(
            root,
            "teams.yaml",
            "teams:\n  - {id: team-body, name: Body}\ndomains:\n  - {id: domain-body, name: Body, default_owner: team-body}\n",
        );
        write_file(
            root,
            "logical/body.yaml",
            &format!(
                r#"functions:
  - {{id: fn-master, name: Master, domain: domain-body}}
  - {{id: fn-slave, name: Slave, domain: domain-body}}
interfaces:
  - id: if-signed-lin
    name: Signed LIN Signal
    kind: signal
    domain: domain-body
    producer: fn-master
    consumers: [fn-slave]
    payload_bytes: 1
    rate_hz: 10
    data_elements:
      - {{id: el-delta, name: Delta, type: {data_type}, length_bits: 8, factor: 1, offset: 0, min: {min}, max: {max}, unit: "{unit}"}}
"#
            ),
        );
        write_file(
            root,
            "physical/nodes/nodes.yaml",
            "nodes:\n  - {id: node-master, name: Master, kind: ecu, domain: domain-body}\n  - {id: node-slave, name: Slave, kind: actuator, domain: domain-body}\n",
        );
        write_file(
            root,
            "physical/networks/lin.yaml",
            concat!(
                "networks:\n",
                "  - {id: net-lin, name: Body LIN, technology: lin, max_bandwidth_mbps: 0.0192, domain: domain-body}\n",
                "links:\n",
                "  - {id: link-m, name: Master Tap, from_node: node-master, network: net-lin, max_bandwidth_mbps: 0.0192, domain: domain-body}\n",
                "  - {id: link-s, name: Slave Tap, from_node: node-slave, network: net-lin, max_bandwidth_mbps: 0.0192, domain: domain-body}\n",
            ),
        );
        write_file(
            root,
            "allocations/alloc.yaml",
            "function_allocations:\n  - {id: alloc-m, function: fn-master, node: node-master, domain: domain-body}\n  - {id: alloc-s, function: fn-slave, node: node-slave, domain: domain-body}\n",
        );
        write_file(
            root,
            "communication/lin.yaml",
            concat!(
                "pdus:\n",
                "  - id: pdu-lin\n",
                "    name: LIN PDU\n",
                "    length_kind: fixed\n",
                "    length_bytes: 1\n",
                "    mappings:\n",
                "      - {element: el-delta, start_bit: 0, byte_order: little_endian}\n",
                "frames:\n",
                "  - id: frame-lin\n",
                "    name: LIN Frame\n",
                "    network: net-lin\n",
                "    pdu: pdu-lin\n",
                "    length_bytes: 1\n",
                "    frame_id: 10\n",
                "    publisher: node-master\n",
                "schedule_tables:\n",
                "  - id: sched-lin\n",
                "    name: LIN Schedule\n",
                "    network: net-lin\n",
                "    slots:\n",
                "      - {frame: frame-lin, delay_ms: 20}\n",
            ),
        );
        dir
    };

    // 1. Signed 8-bit int [-128, 127] emits both non-negative and two's-complement negative ranges.
    let dir1 = build_lin_project("int", -128.0, 127.0, "%");
    let m1 = derive_communication_matrix(dir1.path(), &MatrixExportOptions::default()).unwrap();
    let ldf1 = String::from_utf8(
        arction_core::matrix::render_communication_matrix(&m1, MatrixExportFormat::Ldf).unwrap(),
    )
    .unwrap();
    assert!(
        ldf1.contains("physical_value, 0, 127, 1, 0, \"%\";"),
        "expected non-negative range in LDF:\n{ldf1}"
    );
    assert!(
        ldf1.contains("physical_value, 128, 255, 1, -256, \"%\";"),
        "expected two's-complement negative range in LDF:\n{ldf1}"
    );

    // 2. Signed 8-bit int strictly negative [-50, -10] emits only the negative two's-complement range.
    let dir2 = build_lin_project("int", -50.0, -10.0, "C");
    let m2 = derive_communication_matrix(dir2.path(), &MatrixExportOptions::default()).unwrap();
    let ldf2 = String::from_utf8(
        arction_core::matrix::render_communication_matrix(&m2, MatrixExportFormat::Ldf).unwrap(),
    )
    .unwrap();
    assert!(
        ldf2.contains("physical_value, 206, 246, 1, -256, \"C\";"),
        "expected strictly negative range [206..246] in LDF:\n{ldf2}"
    );
    assert!(
        !ldf2.contains("physical_value, 0,"),
        "must not emit bogus 0.. range for strictly negative signal:\n{ldf2}"
    );

    for (kind, factor, limits, expected) in [
        ("uint", 1., "min: 0.4, max: 2.6", Some("1, 2")),
        ("uint", -1., "min: -2.6, max: -0.4", Some("1, 2")),
        ("int", 1., "min: -2.6, max: -0.4", Some("254, 255")),
        ("uint", -1., "min: -2.6", Some("0, 2")),
        ("uint", 0.1, "min: 0.3, max: 0.7", Some("3, 7")),
        ("uint", 1., "min: 0.4, max: 0.6", None),
    ] {
        let dir = build_lin_project(kind, 0., 1., "%");
        let file = dir.path().join("logical/body.yaml");
        fs::write(&file, fs::read_to_string(&file).unwrap()
            .replace("factor: 1", &format!("factor: {factor}"))
            .replace("min: 0, max: 1", limits)).unwrap();
        let result = export_communication_matrix(dir.path(), MatrixExportFormat::Ldf, &MatrixExportOptions::default());
        if let Some(range) = expected {
            let text = String::from_utf8(result.unwrap()).unwrap();
            assert!(text.contains(&format!("physical_value, {range},")), "{limits}: {text}");
        } else {
            assert!(result.is_err());
        }
    }

    // 3. Unsigned 8-bit uint with negative raw bound (min=-10, offset=0, factor=1) must fail cleanly.
    let dir3 = build_lin_project("uint", -10.0, 100.0, "%");
    let m3 = derive_communication_matrix(dir3.path(), &MatrixExportOptions::default()).unwrap();
    let err = arction_core::matrix::render_communication_matrix(&m3, MatrixExportFormat::Ldf)
        .expect_err("unrepresentable negative raw bound on unsigned LIN signal must fail");
    assert!(
        err.to_string().contains("el-delta") || err.to_string().contains("range"),
        "unexpected error: {err}"
    );
}

#[test]
fn socket_omitting_network_stays_scoped_to_actual_ethernet_carriers_in_matrix_and_traceability() {
    // Gatewayed topology:
    //   node-radar --(net-canfd)--> node-zcu --(net-eth-a)--> node-gw --(net-eth-b)--> node-ccu
    // Interface `if-multi` goes node-radar -> node-zcu -> node-gw -> node-ccu.
    // `sock-seg-a` omits `network` and only spans node-zcu -> node-gw (on net-eth-a).
    // 1. Filtering matrix by `net-canfd` MUST NOT include `sock-seg-a`!
    // 2. Filtering matrix by `net-eth-b` MUST NOT include `sock-seg-a`!
    // 3. Filtering matrix by `net-eth-a` MUST include `sock-seg-a`!
    // 4. Traceability upstream of `sock-seg-a` MUST contain ONLY `net-eth-a` (NOT `net-canfd` or `net-eth-b`)!
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 2\n");
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - {id: team-net, name: Net}\ndomains:\n  - {id: domain-net, name: Net, default_owner: team-net}\n",
    );
    write_file(
        root,
        "logical/sig.yaml",
        r#"functions:
  - {id: fn-radar, name: Radar, domain: domain-net}
  - {id: fn-ccu, name: CCU, domain: domain-net}
interfaces:
  - id: if-multi
    name: Multi Segment Signal
    kind: signal
    domain: domain-net
    producer: fn-radar
    consumers: [fn-ccu]
    payload_bytes: 8
    rate_hz: 10
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"nodes:
  - {id: node-radar, name: Radar, kind: sensor, domain: domain-net}
  - {id: node-zcu, name: ZCU, kind: ecu, domain: domain-net}
  - {id: node-gw, name: GW, kind: ecu, domain: domain-net}
  - {id: node-ccu, name: CCU, kind: ecu, domain: domain-net}
"#,
    );
    write_file(
        root,
        "physical/networks/nets.yaml",
        r#"networks:
  - {id: net-canfd, name: Front CAN-FD, technology: can_fd, max_bandwidth_mbps: 5, domain: domain-net}
  - {id: net-eth-a, name: Eth Segment A, technology: ethernet, topology: switched, max_bandwidth_mbps: 1000, domain: domain-net}
  - {id: net-eth-b, name: Eth Segment B, technology: ethernet, topology: switched, max_bandwidth_mbps: 1000, domain: domain-net}
links:
  - {id: link-radar-can, name: Radar CAN, from_node: node-radar, network: net-canfd, max_bandwidth_mbps: 5, domain: domain-net}
  - {id: link-zcu-can, name: ZCU CAN, from_node: node-zcu, network: net-canfd, max_bandwidth_mbps: 5, domain: domain-net}
  - {id: link-zcu-gw, name: ZCU-GW Eth A, from_node: node-zcu, to_node: node-gw, network: net-eth-a, max_bandwidth_mbps: 1000, domain: domain-net}
  - {id: link-gw-ccu, name: GW-CCU Eth B, from_node: node-gw, to_node: node-ccu, network: net-eth-b, max_bandwidth_mbps: 1000, domain: domain-net}
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"function_allocations:
  - {id: alloc-r, function: fn-radar, node: node-radar, domain: domain-net}
  - {id: alloc-c, function: fn-ccu, node: node-ccu, domain: domain-net}
"#,
    );
    write_file(
        root,
        "communication/comm.yaml",
        r#"pdus:
  - id: pdu-multi
    name: Multi PDU
    length_kind: fixed
    length_bytes: 8
    mappings:
      - {interface: if-multi, start_bit: 0, byte_order: little_endian}
frames:
  - id: frame-radar
    name: Radar Frame
    network: net-canfd
    pdu: pdu-multi
    length_bytes: 8
    can_id: 0x101
    id_format: standard
    fd: true
    brs: true
    send_type: cyclic
    cycle_ms: 100
    transmitter: node-radar
socket_connections:
  - id: sock-seg-a
    name: Segment A UDP
    protocol: udp
    pdus: [pdu-multi]
    provider: {node: node-zcu, ip: 10.1.0.1, l4_port: dynamic}
    consumers:
      - {node: node-gw, ip: 10.1.0.2, l4_port: 5001}
  - id: sock-seg-b
    name: Segment B UDP
    protocol: udp
    pdus: [pdu-multi]
    provider: {node: node-gw, ip: 10.1.0.2, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 10.1.0.3, l4_port: 5002}
"#,
    );

    let report = arction_core::check_project(root);
    assert_eq!(report.summary.errors, 0, "problems: {:#?}", report.problems);

    let m_can = derive_communication_matrix(
        root,
        &MatrixExportOptions {
            network: Some("net-canfd".into()),
        },
    )
    .unwrap();
    assert!(
        m_can.socket_rows.is_empty(),
        "CAN-FD network filter must not include UDP sockets: {:#?}",
        m_can.socket_rows
    );

    let m_eth_a = derive_communication_matrix(
        root,
        &MatrixExportOptions {
            network: Some("net-eth-a".into()),
        },
    )
    .unwrap();
    let eth_a_ids: Vec<&str> = m_eth_a
        .socket_rows
        .iter()
        .map(|r| r.socket_id.as_str())
        .collect();
    assert_eq!(
        eth_a_ids,
        vec!["sock-seg-a"],
        "net-eth-a filter must include only sock-seg-a"
    );

    let m_eth_b = derive_communication_matrix(
        root,
        &MatrixExportOptions {
            network: Some("net-eth-b".into()),
        },
    )
    .unwrap();
    let eth_b_ids: Vec<&str> = m_eth_b
        .socket_rows
        .iter()
        .map(|r| r.socket_id.as_str())
        .collect();
    assert_eq!(
        eth_b_ids,
        vec!["sock-seg-b"],
        "net-eth-b filter must include only sock-seg-b"
    );

    let bundle = arction_core::build_pages_bundle(root).unwrap();
    assert_eq!(
        bundle.traceability["sock-seg-a"].upstream,
        vec!["net-eth-a".to_string()],
        "sock-seg-a upstream must only contain net-eth-a"
    );
    assert_eq!(
        bundle.traceability["sock-seg-b"].upstream,
        vec!["net-eth-b".to_string()],
        "sock-seg-b upstream must only contain net-eth-b"
    );
}

#[test]
fn repeated_mapping_has_distinct_dbc_signal_names_within_frame() {
    let dir = create_full_v2_fixture();
    let path = dir.path().join("communication/matrix.yaml");
    let source = fs::read_to_string(&path).unwrap();
    let mapping = "      - {element: de-radar-dist, start_bit: 0, byte_order: little_endian}";
    fs::write(
        path,
        source.replace(
            mapping,
            &format!("{mapping}\n{}", mapping.replace(": 0", ": 32")),
        ),
    )
    .unwrap();
    let dbc = export_communication_matrix(
        dir.path(),
        MatrixExportFormat::Dbc,
        &MatrixExportOptions {
            network: Some("net-canfd".into()),
        },
    )
    .unwrap();
    let dbc = String::from_utf8(dbc).unwrap();
    assert!(dbc.contains("SG_ de_radar_dist : 0|"), "{dbc}");
    assert!(dbc.contains("SG_ de_radar_dist_2 : 32|"), "{dbc}");
}

#[test]
fn matrix_uses_inherited_vlans_for_socket_and_service_rows() {
    let dir = create_full_v2_fixture();
    let path = dir.path().join("communication/matrix.yaml");
    let source = fs::read_to_string(&path).unwrap();
    fs::write(
        path,
        source
            .replace("    vlan_id: 10\n", "")
            .replace("    vlan_id: 20\n", ""),
    )
    .unwrap();
    let matrix = derive_communication_matrix(dir.path(), &Default::default()).unwrap();
    assert!(matrix
        .socket_rows
        .iter()
        .all(|row| row.vlan.starts_with("VLAN 10")));
    assert!(matrix
        .someip_rows
        .iter()
        .all(|row| row.vlan.starts_with("VLAN 20")));
    assert!(matrix
        .dds_rows
        .iter()
        .all(|row| row.vlan.starts_with("VLAN 10")));
}

#[test]
fn dbc_derives_missing_upper_bound_from_scaled_signal() {
    let project = create_full_v2_fixture();
    let path = project.path().join("logical/all.yaml");
    let yaml = fs::read_to_string(&path).unwrap();
    fs::write(&path, yaml.replacen("min: 0\n        max: 250", "min: 10", 1)).unwrap();
    let dbc = export_communication_matrix(
        project.path(),
        MatrixExportFormat::Dbc,
        &MatrixExportOptions { network: Some("net-canfd".into()) },
    ).unwrap();
    let dbc = String::from_utf8(dbc).unwrap();
    assert!(dbc.contains("[10|3276.75]"), "{dbc}");
}

#[test]
fn someip_matrix_keeps_sd_port_without_multicast_address() {
    let project = create_full_v2_fixture();
    let path = project.path().join("communication/matrix.yaml");
    let yaml = fs::read_to_string(&path).unwrap();
    fs::write(&path, yaml.replace("multicast_ip: 224.244.224.245, port: 30490, ttl_s: 3", "port: 30490")).unwrap();
    let matrix = derive_communication_matrix(project.path(), &MatrixExportOptions::default()).unwrap();
    assert_eq!(matrix.someip_rows[0].sd_summary, "port 30490");
}

#[test]
fn matrix_formats_keep_their_default_export_names() {
    use MatrixExportFormat::*;
    for (format, extension) in [(Csv, "csv"), (Xlsx, "xlsx"), (Html, "html"), (Dbc, "dbc"), (Ldf, "ldf")] {
        assert_eq!(format.as_str(), extension);
        assert_eq!(format.default_filename(), format!("communication-matrix.{extension}"));
    }
}
