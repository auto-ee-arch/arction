use super::CommunicationMatrix;
use flate2::write::DeflateEncoder;
use flate2::{Compression, Crc};
use std::io::Write;

#[derive(Clone, Copy)]
enum CellStyle {
    Normal = 0,
    Header = 1,
    Section = 2,
}

enum CellValue {
    Text(String),
    Number(f64),
    Empty,
}

impl CellValue {
    fn text(s: impl Into<String>) -> Self {
        let s = s.into();
        if s.is_empty() {
            Self::Empty
        } else {
            Self::Text(s)
        }
    }

    fn num(n: f64) -> Self {
        if n.is_finite() {
            Self::Number(n)
        } else {
            Self::Empty
        }
    }

    fn opt_num(n: Option<f64>) -> Self {
        n.map(Self::num).unwrap_or(Self::Empty)
    }

    fn opt_u64(n: Option<u64>) -> Self {
        n.map(|v| Self::Number(v as f64)).unwrap_or(Self::Empty)
    }
}

struct SheetRow {
    style: CellStyle,
    cells: Vec<CellValue>,
}

struct Worksheet {
    name: &'static str,
    rows: Vec<SheetRow>,
}

impl Worksheet {
    fn new(name: &'static str) -> Self {
        Self {
            name,
            rows: Vec::new(),
        }
    }

    fn push_section(&mut self, title: impl Into<String>) {
        self.rows.push(SheetRow {
            style: CellStyle::Section,
            cells: vec![CellValue::text(title)],
        });
    }

    fn push_blank(&mut self) {
        self.rows.push(SheetRow {
            style: CellStyle::Normal,
            cells: Vec::new(),
        });
    }

    fn push_headers(&mut self, headers: &[&str]) {
        self.rows.push(SheetRow {
            style: CellStyle::Header,
            cells: headers.iter().map(|h| CellValue::text(*h)).collect(),
        });
    }

    fn push_row(&mut self, cells: Vec<CellValue>) {
        self.rows.push(SheetRow {
            style: CellStyle::Normal,
            cells,
        });
    }
}

pub(crate) fn render_xlsx(matrix: &CommunicationMatrix) -> Vec<u8> {
    let sheets = vec![
        build_can_sheet(matrix),
        build_lin_sheet(matrix),
        build_socket_sheet(matrix),
        build_someip_sheet(matrix),
        build_dds_sheet(matrix),
        build_diagnostics_sheet(matrix),
    ];

    let mut files: Vec<(String, Vec<u8>)> = Vec::with_capacity(5 + sheets.len());
    files.push((
        "[Content_Types].xml".to_string(),
        build_content_types_xml(sheets.len()).into_bytes(),
    ));
    files.push(("_rels/.rels".to_string(), build_root_rels_xml().into_bytes()));
    files.push((
        "xl/workbook.xml".to_string(),
        build_workbook_xml(&sheets).into_bytes(),
    ));
    files.push((
        "xl/_rels/workbook.xml.rels".to_string(),
        build_workbook_rels_xml(sheets.len()).into_bytes(),
    ));
    files.push(("xl/styles.xml".to_string(), build_styles_xml().into_bytes()));

    for (idx, sheet) in sheets.iter().enumerate() {
        files.push((
            format!("xl/worksheets/sheet{}.xml", idx + 1),
            build_worksheet_xml(sheet).into_bytes(),
        ));
    }

    build_deterministic_zip(&files)
}

fn build_can_sheet(matrix: &CommunicationMatrix) -> Worksheet {
    let mut ws = Worksheet::new("CAN and CAN-FD");
    ws.push_headers(&[
        "Network",
        "CAN ID",
        "ID Format",
        "Bus Type",
        "BRS",
        "DLC",
        "Length (B)",
        "Send Type",
        "Cycle (ms)",
        "Frame ID",
        "Frame Name",
        "Transmitter",
        "Bus Receivers",
        "PDU ID",
        "PDU Name",
        "PDU Protection",
        "Signal / DataElement",
        "Element / Interface ID",
        "Data Type",
        "Start Bit",
        "Length (bits)",
        "Byte Order",
        "Factor",
        "Offset",
        "Min",
        "Max",
        "Unit",
        "Enum Values",
        "Consumers",
        "Owner",
    ]);

    for r in &matrix.can_rows {
        ws.push_row(vec![
            CellValue::text(&r.network),
            CellValue::text(&r.can_id_hex),
            CellValue::text(&r.id_format),
            CellValue::text(&r.bus_type),
            CellValue::text(if r.brs { "yes" } else { "no" }),
            r.dlc.map(|d| CellValue::num(d as f64)).unwrap_or(CellValue::Empty),
            CellValue::num(r.length_bytes as f64),
            CellValue::text(&r.send_type),
            CellValue::opt_num(r.cycle_ms),
            CellValue::text(&r.frame_id),
            CellValue::text(&r.frame_name),
            CellValue::text(&r.transmitter),
            CellValue::text(r.bus_receivers.join(", ")),
            CellValue::text(&r.pdu_id),
            CellValue::text(&r.pdu_name),
            CellValue::text(&r.pdu_protection),
            CellValue::text(&r.signal.signal_name),
            CellValue::text(&r.signal.element_or_interface_id),
            CellValue::text(&r.signal.data_type),
            CellValue::opt_u64(r.signal.start_bit),
            CellValue::opt_u64(r.signal.length_bits),
            CellValue::text(&r.signal.byte_order),
            CellValue::opt_num(r.signal.factor),
            CellValue::opt_num(r.signal.offset),
            CellValue::opt_num(r.signal.min),
            CellValue::opt_num(r.signal.max),
            CellValue::text(&r.signal.unit),
            CellValue::text(&r.signal.enum_values),
            CellValue::text(r.consumers.join(", ")),
            CellValue::text(&r.owner),
        ]);
    }
    ws
}

fn build_lin_sheet(matrix: &CommunicationMatrix) -> Worksheet {
    let mut ws = Worksheet::new("LIN");
    ws.push_headers(&[
        "Network",
        "LIN ID",
        "Length (B)",
        "Frame ID",
        "Frame Name",
        "Publisher",
        "Bus Receivers",
        "PDU ID",
        "PDU Name",
        "PDU Protection",
        "Signal / DataElement",
        "Element / Interface ID",
        "Data Type",
        "Start Bit",
        "Length (bits)",
        "Byte Order",
        "Factor",
        "Offset",
        "Min",
        "Max",
        "Unit",
        "Enum Values",
        "Consumers",
        "ScheduleTables",
        "Owner",
    ]);

    for r in &matrix.lin_rows {
        ws.push_row(vec![
            CellValue::text(&r.network),
            CellValue::num(r.lin_id as f64),
            CellValue::num(r.length_bytes as f64),
            CellValue::text(&r.frame_id),
            CellValue::text(&r.frame_name),
            CellValue::text(&r.publisher),
            CellValue::text(r.bus_receivers.join(", ")),
            CellValue::text(&r.pdu_id),
            CellValue::text(&r.pdu_name),
            CellValue::text(&r.pdu_protection),
            CellValue::text(&r.signal.signal_name),
            CellValue::text(&r.signal.element_or_interface_id),
            CellValue::text(&r.signal.data_type),
            CellValue::opt_u64(r.signal.start_bit),
            CellValue::opt_u64(r.signal.length_bits),
            CellValue::text(&r.signal.byte_order),
            CellValue::opt_num(r.signal.factor),
            CellValue::opt_num(r.signal.offset),
            CellValue::opt_num(r.signal.min),
            CellValue::opt_num(r.signal.max),
            CellValue::text(&r.signal.unit),
            CellValue::text(&r.signal.enum_values),
            CellValue::text(r.consumers.join(", ")),
            CellValue::text(r.schedule_tables.join("; ")),
            CellValue::text(&r.owner),
        ]);
    }

    ws.push_blank();
    ws.push_section("LIN ScheduleTables");
    ws.push_headers(&[
        "Network",
        "ScheduleTable ID",
        "ScheduleTable Name",
        "Cycle (ms)",
        "Slot Index",
        "Frame ID",
        "LIN ID",
        "Delay (ms)",
        "Owner",
    ]);

    for r in &matrix.lin_schedule_rows {
        ws.push_row(vec![
            CellValue::text(&r.network),
            CellValue::text(&r.schedule_id),
            CellValue::text(&r.schedule_name),
            CellValue::num(r.cycle_ms),
            if r.slot_index > 0 {
                CellValue::num(r.slot_index as f64)
            } else {
                CellValue::Empty
            },
            CellValue::text(&r.frame_id),
            r.lin_id
                .map(|id| CellValue::num(id as f64))
                .unwrap_or(CellValue::Empty),
            CellValue::num(r.delay_ms),
            CellValue::text(&r.owner),
        ]);
    }

    ws
}

fn build_socket_sheet(matrix: &CommunicationMatrix) -> Worksheet {
    let mut ws = Worksheet::new("Ethernet UDP-TCP");
    ws.push_headers(&[
        "Socket ID",
        "Socket Name",
        "Protocol",
        "Network",
        "VLAN",
        "Priority (PCP)",
        "Provider",
        "Consumers",
        "TCP Role",
        "TCP Connection",
        "PDU ID",
        "PDU Name",
        "PDU Length",
        "PDU Protection",
        "Signal / DataElement",
        "Element / Interface ID",
        "Data Type",
        "Start Bit",
        "Length (bits)",
        "Byte Order",
        "Factor",
        "Offset",
        "Min",
        "Max",
        "Unit",
        "Enum Values",
        "Bandwidth (Mbps)",
        "End-to-End Consumers",
        "Owner",
    ]);

    for r in &matrix.socket_rows {
        ws.push_row(vec![
            CellValue::text(&r.socket_id),
            CellValue::text(&r.socket_name),
            CellValue::text(&r.protocol),
            CellValue::text(&r.network),
            CellValue::text(&r.vlan),
            r.priority
                .map(|p| CellValue::num(p as f64))
                .unwrap_or(CellValue::Empty),
            CellValue::text(&r.provider),
            CellValue::text(r.consumers.join("; ")),
            CellValue::text(&r.tcp_role),
            CellValue::text(&r.tcp_connection),
            CellValue::text(&r.pdu_id),
            CellValue::text(&r.pdu_name),
            CellValue::text(&r.pdu_length),
            CellValue::text(&r.pdu_protection),
            CellValue::text(&r.signal.signal_name),
            CellValue::text(&r.signal.element_or_interface_id),
            CellValue::text(&r.signal.data_type),
            CellValue::opt_u64(r.signal.start_bit),
            CellValue::opt_u64(r.signal.length_bits),
            CellValue::text(&r.signal.byte_order),
            CellValue::opt_num(r.signal.factor),
            CellValue::opt_num(r.signal.offset),
            CellValue::opt_num(r.signal.min),
            CellValue::opt_num(r.signal.max),
            CellValue::text(&r.signal.unit),
            CellValue::text(&r.signal.enum_values),
            CellValue::text(&r.bandwidth_mbps),
            CellValue::text(r.end_to_end_consumers.join(", ")),
            CellValue::text(&r.owner),
        ]);
    }

    ws
}

fn build_someip_sheet(matrix: &CommunicationMatrix) -> Worksheet {
    let mut ws = Worksheet::new("SOME-IP");
    ws.push_headers(&[
        "ServiceBinding ID",
        "Service Name",
        "Interface ID",
        "Service ID",
        "Instance ID",
        "Version",
        "Transport",
        "Network",
        "VLAN",
        "Priority (PCP)",
        "Provider",
        "Consumers",
        "SD Config",
        "Member Kind",
        "Member ID",
        "Member Name",
        "Member Detail",
        "Member Bandwidth",
        "Eventgroups",
        "Owner",
    ]);

    for r in &matrix.someip_rows {
        ws.push_row(vec![
            CellValue::text(&r.binding_id),
            CellValue::text(&r.service_name),
            CellValue::text(&r.interface_id),
            CellValue::text(&r.service_id_hex),
            CellValue::text(&r.instance_id_hex),
            CellValue::text(&r.version),
            CellValue::text(&r.transport),
            CellValue::text(&r.network),
            CellValue::text(&r.vlan),
            r.priority
                .map(|p| CellValue::num(p as f64))
                .unwrap_or(CellValue::Empty),
            CellValue::text(&r.provider),
            CellValue::text(r.consumers.join("; ")),
            CellValue::text(&r.sd_summary),
            CellValue::text(&r.member_kind),
            CellValue::text(&r.member_id),
            CellValue::text(&r.member_name),
            CellValue::text(&r.member_detail),
            CellValue::text(&r.member_bandwidth),
            CellValue::text(r.eventgroups.join("; ")),
            CellValue::text(&r.owner),
        ]);
    }

    ws
}

fn build_dds_sheet(matrix: &CommunicationMatrix) -> Worksheet {
    let mut ws = Worksheet::new("DDS");
    ws.push_headers(&[
        "ServiceBinding ID",
        "Service Name",
        "Interface ID",
        "DDS Domain ID",
        "Topic Name",
        "Type Name",
        "Network",
        "VLAN",
        "Priority (PCP)",
        "Provider",
        "Consumers",
        "Writer QoS",
        "Reader QoS",
        "Topic Bandwidth",
        "Owner",
    ]);

    for r in &matrix.dds_rows {
        ws.push_row(vec![
            CellValue::text(&r.binding_id),
            CellValue::text(&r.service_name),
            CellValue::text(&r.interface_id),
            CellValue::num(r.domain_id as f64),
            CellValue::text(&r.topic_name),
            CellValue::text(&r.type_name),
            CellValue::text(&r.network),
            CellValue::text(&r.vlan),
            r.priority
                .map(|p| CellValue::num(p as f64))
                .unwrap_or(CellValue::Empty),
            CellValue::text(&r.provider),
            CellValue::text(r.consumers.join("; ")),
            CellValue::text(&r.writer_qos),
            CellValue::text(r.reader_qos.join("; ")),
            CellValue::text(&r.topic_bandwidth),
            CellValue::text(&r.owner),
        ]);
    }

    ws
}

fn build_diagnostics_sheet(matrix: &CommunicationMatrix) -> Worksheet {
    let mut ws = Worksheet::new("Diagnostics");
    ws.push_section("Diagnostic Nodes and Resolved Paths");
    ws.push_headers(&[
        "Node ID",
        "Node Name",
        "Diagnostic Role",
        "DoIP Logical Address",
        "DoIP Routing Activation",
        "CAN-TP Physical Req",
        "CAN-TP Functional Req",
        "CAN-TP Response",
        "UDS Services",
        "UDS Sessions",
        "UDS Security Levels",
        "Resolved Tester -> Target Paths",
        "Translation Nodes",
        "Owner",
    ]);

    for r in &matrix.diagnostic_node_rows {
        ws.push_row(vec![
            CellValue::text(&r.node_id),
            CellValue::text(&r.node_name),
            CellValue::text(&r.role),
            CellValue::text(&r.doip_logical_address),
            CellValue::text(r.doip_routing_activation.join(", ")),
            CellValue::text(&r.cantp_physical_request),
            CellValue::text(&r.cantp_functional_request),
            CellValue::text(&r.cantp_response),
            CellValue::text(r.uds_services.join(", ")),
            CellValue::text(r.uds_sessions.join(", ")),
            CellValue::text(r.uds_security_levels.join(", ")),
            CellValue::text(r.resolved_paths.join("; ")),
            CellValue::text(r.translation_nodes.join(", ")),
            CellValue::text(&r.owner),
        ]);
    }

    ws.push_blank();
    ws.push_section("Derived UDS CAN-TP Rows");
    ws.push_headers(&[
        "CAN ID",
        "Kind",
        "Network",
        "Target Node ID",
        "Target Node Name",
    ]);

    for r in &matrix.diagnostic_can_rows {
        ws.push_row(vec![
            CellValue::text(&r.can_id_hex),
            CellValue::text(&r.kind),
            CellValue::text(&r.network_id),
            CellValue::text(&r.target_node_id),
            CellValue::text(&r.target_node_name),
        ]);
    }

    ws.push_blank();
    ws.push_section(format!(
        "Reprogramming Budget Summary (efficiency {:.2}, warn > {:.1}%, error > {:.1}%)",
        matrix.reprogramming_efficiency,
        matrix.reprogramming_warning_pct,
        matrix.reprogramming_error_pct
    ));
    ws.push_headers(&[
        "Node ID",
        "Node Name",
        "Tester ID",
        "Route ID",
        "Image (MB)",
        "Max Time (min)",
        "Efficiency",
        "Bottleneck",
        "Bottleneck Capacity (Mbps)",
        "Estimated Time (min)",
        "Margin (min)",
        "Utilization (%)",
        "Status",
    ]);

    for r in &matrix.reprogramming_rows {
        ws.push_row(vec![
            CellValue::text(&r.node_id),
            CellValue::text(&r.node_name),
            CellValue::text(&r.tester_id),
            CellValue::text(&r.route_id),
            CellValue::num(r.image_mb),
            CellValue::num(r.max_time_min),
            CellValue::num(r.efficiency),
            CellValue::text(&r.bottleneck),
            CellValue::opt_num(r.bottleneck_mbps),
            CellValue::opt_num(r.estimated_time_min),
            CellValue::opt_num(r.margin_min),
            CellValue::opt_num(r.utilization_pct),
            CellValue::text(r.status.as_str()),
        ]);
    }

    ws
}

fn build_content_types_xml(sheet_count: usize) -> String {
    let mut xml = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
"#,
    );
    for idx in 1..=sheet_count {
        xml.push_str(&format!(
            r#"  <Override PartName="/xl/worksheets/sheet{idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
"#
        ));
    }
    xml.push_str("</Types>\n");
    xml
}

fn build_root_rels_xml() -> String {
    String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>
"#,
    )
}

fn build_workbook_xml(sheets: &[Worksheet]) -> String {
    let mut xml = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
"#,
    );
    for (idx, sheet) in sheets.iter().enumerate() {
        let id = idx + 1;
        xml.push_str(&format!(
            r#"    <sheet name="{}" sheetId="{id}" r:id="rId{id}"/>
"#,
            xml_escape(sheet.name)
        ));
    }
    xml.push_str("  </sheets>\n</workbook>\n");
    xml
}

fn build_workbook_rels_xml(sheet_count: usize) -> String {
    let mut xml = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
"#,
    );
    for idx in 1..=sheet_count {
        xml.push_str(&format!(
            r#"  <Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{idx}.xml"/>
"#
        ));
    }
    xml.push_str(&format!(
        r#"  <Relationship Id="rId{}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>
"#,
        sheet_count + 1
    ));
    xml
}

fn build_styles_xml() -> String {
    String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="3">
    <font><sz val="10"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF0369A1"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
</styleSheet>
"#,
    )
}

fn build_worksheet_xml(sheet: &Worksheet) -> String {
    let mut xml = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
"#,
    );
    for (r_idx, row) in sheet.rows.iter().enumerate() {
        let row_num = r_idx + 1;
        let style_id = row.style as u8;
        xml.push_str(&format!(r#"    <row r="{row_num}">"#));
        for (c_idx, cell) in row.cells.iter().enumerate() {
            match cell {
                CellValue::Empty => {}
                CellValue::Number(n) => {
                    let col_ref = format!("{}{}", col_letters(c_idx), row_num);
                    let normalized = if *n == 0.0 { 0.0 } else { *n };
                    xml.push_str(&format!(
                        r#"<c r="{col_ref}" s="{style_id}"><v>{normalized}</v></c>"#
                    ));
                }
                CellValue::Text(s) => {
                    let col_ref = format!("{}{}", col_letters(c_idx), row_num);
                    let escaped = xml_escape(s);
                    let space_attr = if s.starts_with(char::is_whitespace)
                        || s.ends_with(char::is_whitespace)
                        || s.contains('\n')
                        || s.contains('\t')
                    {
                        r#" xml:space="preserve""#
                    } else {
                        ""
                    };
                    xml.push_str(&format!(
                        r#"<c r="{col_ref}" s="{style_id}" t="inlineStr"><is><t{space_attr}>{escaped}</t></is></c>"#
                    ));
                }
            }
        }
        xml.push_str("</row>\n");
    }
    xml.push_str("  </sheetData>\n</worksheet>\n");
    xml
}

fn col_letters(mut index: usize) -> String {
    let mut chars = Vec::new();
    loop {
        chars.push((b'A' + (index % 26) as u8) as char);
        if index < 26 {
            break;
        }
        index = index / 26 - 1;
    }
    chars.into_iter().rev().collect()
}

fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' | '\r' => out.push(ch),
            '\u{FFFE}' | '\u{FFFF}' => {}
            c if (c as u32) < 0x20 => {}
            other => out.push(other),
        }
    }
    out
}

/// Deterministic PKZIP 2.0 archive writer using raw deflate (method 8) and fixed DOS timestamps.
fn build_deterministic_zip(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    const DOS_TIME: u16 = 0x0000; // 00:00:00
    const DOS_DATE: u16 = 0x0021; // 1980-01-01

    struct CentralRecord {
        name: Vec<u8>,
        crc: u32,
        comp_size: u32,
        uncomp_size: u32,
        local_offset: u32,
    }

    let mut out = Vec::new();
    let mut records = Vec::with_capacity(entries.len());

    for (name, data) in entries {
        let local_offset = out.len() as u32;
        let name_bytes = name.as_bytes().to_vec();

        let mut crc = Crc::new();
        crc.update(data);
        let crc_sum = crc.sum();

        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        encoder
            .write_all(data)
            .expect("deflate write into memory buffer");
        let compressed = encoder.finish().expect("finish deflate stream");

        let comp_size = compressed.len() as u32;
        let uncomp_size = data.len() as u32;

        // Local file header
        out.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // general purpose flags
        out.extend_from_slice(&8u16.to_le_bytes()); // compression method: deflate
        out.extend_from_slice(&DOS_TIME.to_le_bytes());
        out.extend_from_slice(&DOS_DATE.to_le_bytes());
        out.extend_from_slice(&crc_sum.to_le_bytes());
        out.extend_from_slice(&comp_size.to_le_bytes());
        out.extend_from_slice(&uncomp_size.to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra field length
        out.extend_from_slice(&name_bytes);
        out.extend_from_slice(&compressed);

        records.push(CentralRecord {
            name: name_bytes,
            crc: crc_sum,
            comp_size,
            uncomp_size,
            local_offset,
        });
    }

    let cd_offset = out.len() as u32;
    for rec in &records {
        out.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version made by
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&8u16.to_le_bytes()); // deflate
        out.extend_from_slice(&DOS_TIME.to_le_bytes());
        out.extend_from_slice(&DOS_DATE.to_le_bytes());
        out.extend_from_slice(&rec.crc.to_le_bytes());
        out.extend_from_slice(&rec.comp_size.to_le_bytes());
        out.extend_from_slice(&rec.uncomp_size.to_le_bytes());
        out.extend_from_slice(&(rec.name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(&0u16.to_le_bytes()); // comment len
        out.extend_from_slice(&0u16.to_le_bytes()); // disk start
        out.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        out.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        out.extend_from_slice(&rec.local_offset.to_le_bytes());
        out.extend_from_slice(&rec.name);
    }

    let cd_size = (out.len() as u32) - cd_offset;
    let count = records.len() as u16;

    // End of central directory record
    out.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // disk number
    out.extend_from_slice(&0u16.to_le_bytes()); // cd start disk
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment len

    out
}
