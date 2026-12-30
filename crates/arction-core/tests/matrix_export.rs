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
        "LIN_SCHEDULE",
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
