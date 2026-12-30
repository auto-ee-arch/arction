use super::{
    fmt_num, fmt_opt_fixed1, fmt_opt_fixed2, fmt_opt_num, format_id_name, CommunicationMatrix,
};
use crate::problems::CheckStatus;
use std::fmt::Write;

const INLINE_CSS: &str = r#"
:root {
  --bg: #0f172a;
  --surface: #1e293b;
  --surface-alt: #162033;
  --border: #334155;
  --text: #e2e8f0;
  --muted: #94a3b8;
  --accent: #38bdf8;
  --ok: #34d399;
  --warn: #fbbf24;
  --err: #f87171;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px 28px 48px;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.45;
  font-size: 13px;
}
h1 { margin: 0 0 6px; font-size: 22px; }
h2 { margin: 28px 0 10px; font-size: 17px; color: var(--accent); border-bottom: 1px solid var(--border); padding-bottom: 6px; }
h3 { margin: 18px 0 8px; font-size: 14px; color: var(--text); }
.meta { color: var(--muted); margin-bottom: 16px; }
.nav { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0 20px; }
.nav a {
  color: var(--accent);
  text-decoration: none;
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  font-weight: 500;
}
.nav a:hover { border-color: var(--accent); }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 20px; }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
}
.card .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
.card .value { font-size: 20px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; margin-bottom: 16px; }
table { width: 100%; border-collapse: collapse; text-align: left; font-variant-numeric: tabular-nums; }
th, td { padding: 7px 10px; border-bottom: 1px solid var(--border); vertical-align: top; white-space: nowrap; }
th { background: var(--surface); color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; position: sticky; top: 0; }
tbody tr:nth-child(even) { background: var(--surface-alt); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.pill { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--border); }
.pill-ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.45); }
.pill-warning { color: var(--warn); border-color: rgba(251, 191, 36, 0.45); }
.pill-error { color: var(--err); border-color: rgba(248, 113, 113, 0.45); }
.empty { color: var(--muted); font-style: italic; margin: 6px 0 14px; }
@media print {
  body { background: #ffffff; color: #0f172a; padding: 12px; }
  .nav { display: none; }
  th { background: #f1f5f9; color: #0f172a; }
  tbody tr:nth-child(even) { background: #f8fafc; }
  .card { background: #ffffff; border-color: #cbd5e1; }
  th, td, .table-wrap, h2 { border-color: #cbd5e1; }
}
"#;

pub(crate) fn render_html(matrix: &CommunicationMatrix) -> String {
    let mut out = String::new();
    let title = format!("{} — Communication Matrix", matrix.project_name);
    let _ = write!(
        out,
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{}</title>\n<style>{}</style>\n</head>\n<body>\n",
        html_escape(&title),
        INLINE_CSS
    );

    let _ = writeln!(out, "<header>");
    let _ = writeln!(out, "<h1>{} — Communication Matrix</h1>", html_escape(&matrix.project_name));
    let filter_note = matrix
        .network_filter
        .as_deref()
        .map(|n| format!(" · Network filter: <span class=\"mono\">{}</span>", html_escape(n)))
        .unwrap_or_default();
    let _ = writeln!(
        out,
        "<p class=\"meta\">Project ID: <span class=\"mono\">{}</span> · Schema v{}{filter_note} · Derived export-only deliverable</p>",
        html_escape(&matrix.project_id),
        matrix.schema_version
    );

    let _ = writeln!(out, "<div class=\"summary\">");
    write_card(&mut out, "CAN / CAN-FD Rows", matrix.can_rows.len());
    write_card(&mut out, "LIN Frame Rows", matrix.lin_rows.len());
    write_card(&mut out, "LIN ScheduleTable Slots", matrix.lin_schedule_rows.len());
    write_card(&mut out, "SocketConnection Rows", matrix.socket_rows.len());
    write_card(&mut out, "SOME/IP Rows", matrix.someip_rows.len());
    write_card(&mut out, "DDS Rows", matrix.dds_rows.len());
    write_card(&mut out, "Diagnostic Nodes", matrix.diagnostic_node_rows.len());
    write_card(&mut out, "Reprogramming Targets", matrix.reprogramming_rows.len());
    let _ = writeln!(out, "</div>");

    let _ = writeln!(
        out,
        "<nav class=\"nav\" aria-label=\"Protocol sections\">\
        <a href=\"#can\">CAN / CAN-FD</a>\
        <a href=\"#lin\">LIN</a>\
        <a href=\"#sockets\">Ethernet UDP / TCP</a>\
        <a href=\"#someip\">SOME/IP</a>\
        <a href=\"#dds\">DDS</a>\
        <a href=\"#diagnostics\">Diagnostics</a>\
        </nav>"
    );
    let _ = writeln!(out, "</header>");

    render_can_section(&mut out, matrix);
    render_lin_section(&mut out, matrix);
    render_socket_section(&mut out, matrix);
    render_someip_section(&mut out, matrix);
    render_dds_section(&mut out, matrix);
    render_diagnostics_section(&mut out, matrix);

    out.push_str("</body>\n</html>\n");
    out
}

fn write_card(out: &mut String, label: &str, count: usize) {
    let _ = writeln!(
        out,
        "<div class=\"card\"><div class=\"label\">{}</div><div class=\"value\">{count}</div></div>",
        html_escape(label)
    );
}

fn render_can_section(out: &mut String, matrix: &CommunicationMatrix) {
    out.push_str("<section id=\"can\">\n<h2>CAN / CAN-FD</h2>\n");
    if matrix.can_rows.is_empty() {
        out.push_str("<p class=\"empty\">No CAN / CAN-FD frames.</p>\n</section>\n");
        return;
    }
    start_table(
        out,
        &[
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
            "PDU",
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
        ],
    );
    for r in &matrix.can_rows {
        let pdu = format_id_name(&r.pdu_id, &r.pdu_name);
        let dlc = r.dlc.map(|d| d.to_string()).unwrap_or_default();
        let len_b = r.length_bytes.to_string();
        let cyc = fmt_opt_num(r.cycle_ms);
        let receivers = r.bus_receivers.join(", ");
        let start = r.signal.start_bit.map(|v| v.to_string()).unwrap_or_default();
        let bits = r.signal.length_bits.map(|v| v.to_string()).unwrap_or_default();
        let factor = fmt_opt_num(r.signal.factor);
        let offset = fmt_opt_num(r.signal.offset);
        let min = fmt_opt_num(r.signal.min);
        let max = fmt_opt_num(r.signal.max);
        let consumers = r.consumers.join(", ");
        write_tr(
            out,
            &[
                (&r.network, true),
                (&r.can_id_hex, true),
                (&r.id_format, false),
                (&r.bus_type, false),
                (if r.brs { "yes" } else { "no" }, false),
                (&dlc, true),
                (&len_b, true),
                (&r.send_type, false),
                (&cyc, true),
                (&r.frame_id, true),
                (&r.frame_name, false),
                (&r.transmitter, true),
                (&receivers, true),
                (&pdu, false),
                (&r.pdu_protection, false),
                (&r.signal.signal_name, false),
                (&r.signal.element_or_interface_id, true),
                (&r.signal.data_type, false),
                (&start, true),
                (&bits, true),
                (&r.signal.byte_order, false),
                (&factor, true),
                (&offset, true),
                (&min, true),
                (&max, true),
                (&r.signal.unit, false),
                (&r.signal.enum_values, false),
                (&consumers, false),
                (&r.owner, true),
            ],
        );
    }
    end_table(out);
    out.push_str("</section>\n");
}

fn render_lin_section(out: &mut String, matrix: &CommunicationMatrix) {
    out.push_str("<section id=\"lin\">\n<h2>LIN</h2>\n");
    if matrix.lin_rows.is_empty() {
        out.push_str("<p class=\"empty\">No LIN frames.</p>\n");
    } else {
        start_table(
            out,
            &[
                "Network",
                "LIN ID",
                "Length (B)",
                "Frame ID",
                "Frame Name",
                "Publisher",
                "Bus Receivers",
                "PDU",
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
            ],
        );
        for r in &matrix.lin_rows {
            let lin_id = r.lin_id.to_string();
            let len_b = r.length_bytes.to_string();
            let receivers = r.bus_receivers.join(", ");
            let pdu = format_id_name(&r.pdu_id, &r.pdu_name);
            let start = r.signal.start_bit.map(|v| v.to_string()).unwrap_or_default();
            let bits = r.signal.length_bits.map(|v| v.to_string()).unwrap_or_default();
            let factor = fmt_opt_num(r.signal.factor);
            let offset = fmt_opt_num(r.signal.offset);
            let min = fmt_opt_num(r.signal.min);
            let max = fmt_opt_num(r.signal.max);
            let consumers = r.consumers.join(", ");
            let schedules = r.schedule_tables.join("; ");
            write_tr(
                out,
                &[
                    (&r.network, true),
                    (&lin_id, true),
                    (&len_b, true),
                    (&r.frame_id, true),
                    (&r.frame_name, false),
                    (&r.publisher, true),
                    (&receivers, true),
                    (&pdu, false),
                    (&r.pdu_protection, false),
                    (&r.signal.signal_name, false),
                    (&r.signal.element_or_interface_id, true),
                    (&r.signal.data_type, false),
                    (&start, true),
                    (&bits, true),
                    (&r.signal.byte_order, false),
                    (&factor, true),
                    (&offset, true),
                    (&min, true),
                    (&max, true),
                    (&r.signal.unit, false),
                    (&r.signal.enum_values, false),
                    (&consumers, false),
                    (&schedules, false),
                    (&r.owner, true),
                ],
            );
        }
        end_table(out);
    }

    out.push_str("<h3>LIN ScheduleTables</h3>\n");
    if matrix.lin_schedule_rows.is_empty() {
        out.push_str("<p class=\"empty\">No LIN ScheduleTables.</p>\n");
    } else {
        start_table(
            out,
            &[
                "Network",
                "ScheduleTable ID",
                "ScheduleTable Name",
                "Cycle (ms)",
                "Slot",
                "Frame ID",
                "LIN ID",
                "Delay (ms)",
                "Owner",
            ],
        );
        for r in &matrix.lin_schedule_rows {
            let cyc = fmt_num(r.cycle_ms);
            let slot = if r.slot_index > 0 {
                r.slot_index.to_string()
            } else {
                String::new()
            };
            let lin_id = r.lin_id.map(|id| id.to_string()).unwrap_or_default();
            let delay = fmt_num(r.delay_ms);
            write_tr(
                out,
                &[
                    (&r.network, true),
                    (&r.schedule_id, true),
                    (&r.schedule_name, false),
                    (&cyc, true),
                    (&slot, true),
                    (&r.frame_id, true),
                    (&lin_id, true),
                    (&delay, true),
                    (&r.owner, true),
                ],
            );
        }
        end_table(out);
    }
    out.push_str("</section>\n");
}

fn render_socket_section(out: &mut String, matrix: &CommunicationMatrix) {
    out.push_str("<section id=\"sockets\">\n<h2>Ethernet UDP / TCP (SocketConnections)</h2>\n");
    if matrix.socket_rows.is_empty() {
        out.push_str("<p class=\"empty\">No SocketConnections.</p>\n</section>\n");
        return;
    }
    start_table(
        out,
        &[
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
            "PDU",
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
        ],
    );
    for r in &matrix.socket_rows {
        let pcp = r.priority.map(|p| p.to_string()).unwrap_or_default();
        let consumers = r.consumers.join("; ");
        let pdu = format_id_name(&r.pdu_id, &r.pdu_name);
        let start = r.signal.start_bit.map(|v| v.to_string()).unwrap_or_default();
        let bits = r.signal.length_bits.map(|v| v.to_string()).unwrap_or_default();
        let factor = fmt_opt_num(r.signal.factor);
        let offset = fmt_opt_num(r.signal.offset);
        let min = fmt_opt_num(r.signal.min);
        let max = fmt_opt_num(r.signal.max);
        let e2e = r.end_to_end_consumers.join(", ");
        write_tr(
            out,
            &[
                (&r.socket_id, true),
                (&r.socket_name, false),
                (&r.protocol, true),
                (&r.network, true),
                (&r.vlan, false),
                (&pcp, true),
                (&r.provider, true),
                (&consumers, true),
                (&r.tcp_role, false),
                (&r.tcp_connection, false),
                (&pdu, false),
                (&r.pdu_length, false),
                (&r.pdu_protection, false),
                (&r.signal.signal_name, false),
                (&r.signal.element_or_interface_id, true),
                (&r.signal.data_type, false),
                (&start, true),
                (&bits, true),
                (&r.signal.byte_order, false),
                (&factor, true),
                (&offset, true),
                (&min, true),
                (&max, true),
                (&r.signal.unit, false),
                (&r.signal.enum_values, false),
                (&r.bandwidth_mbps, true),
                (&e2e, false),
                (&r.owner, true),
            ],
        );
    }
    end_table(out);
    out.push_str("</section>\n");
}

fn render_someip_section(out: &mut String, matrix: &CommunicationMatrix) {
    out.push_str("<section id=\"someip\">\n<h2>SOME/IP</h2>\n");
    if matrix.someip_rows.is_empty() {
        out.push_str("<p class=\"empty\">No SOME/IP ServiceBindings.</p>\n</section>\n");
        return;
    }
    start_table(
        out,
        &[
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
        ],
    );
    for r in &matrix.someip_rows {
        let pcp = r.priority.map(|p| p.to_string()).unwrap_or_default();
        let consumers = r.consumers.join("; ");
        let eventgroups = r.eventgroups.join("; ");
        write_tr(
            out,
            &[
                (&r.binding_id, true),
                (&r.service_name, false),
                (&r.interface_id, true),
                (&r.service_id_hex, true),
                (&r.instance_id_hex, true),
                (&r.version, true),
                (&r.transport, false),
                (&r.network, true),
                (&r.vlan, false),
                (&pcp, true),
                (&r.provider, true),
                (&consumers, true),
                (&r.sd_summary, false),
                (&r.member_kind, false),
                (&r.member_id, true),
                (&r.member_name, false),
                (&r.member_detail, false),
                (&r.member_bandwidth, true),
                (&eventgroups, false),
                (&r.owner, true),
            ],
        );
    }
    end_table(out);
    out.push_str("</section>\n");
}

fn render_dds_section(out: &mut String, matrix: &CommunicationMatrix) {
    out.push_str("<section id=\"dds\">\n<h2>DDS</h2>\n");
    if matrix.dds_rows.is_empty() {
        out.push_str("<p class=\"empty\">No DDS ServiceBindings.</p>\n</section>\n");
        return;
    }
    start_table(
        out,
        &[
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
        ],
    );
    for r in &matrix.dds_rows {
        let domain_id = r.domain_id.to_string();
        let pcp = r.priority.map(|p| p.to_string()).unwrap_or_default();
        let consumers = r.consumers.join("; ");
        let reader_qos = r.reader_qos.join("; ");
        write_tr(
            out,
            &[
                (&r.binding_id, true),
                (&r.service_name, false),
                (&r.interface_id, true),
                (&domain_id, true),
                (&r.topic_name, true),
                (&r.type_name, true),
                (&r.network, true),
                (&r.vlan, false),
                (&pcp, true),
                (&r.provider, true),
                (&consumers, true),
                (&r.writer_qos, false),
                (&reader_qos, false),
                (&r.topic_bandwidth, true),
                (&r.owner, true),
            ],
        );
    }
    end_table(out);
    out.push_str("</section>\n");
}

fn render_diagnostics_section(out: &mut String, matrix: &CommunicationMatrix) {
    out.push_str("<section id=\"diagnostics\">\n<h2>Diagnostics</h2>\n");
    out.push_str("<h3>Diagnostic Nodes &amp; Resolved Paths</h3>\n");
    if matrix.diagnostic_node_rows.is_empty() {
        out.push_str("<p class=\"empty\">No diagnostic Nodes.</p>\n");
    } else {
        start_table(
            out,
            &[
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
            ],
        );
        for r in &matrix.diagnostic_node_rows {
            let act = r.doip_routing_activation.join(", ");
            let svcs = r.uds_services.join(", ");
            let sess = r.uds_sessions.join(", ");
            let sec = r.uds_security_levels.join(", ");
            let paths = r.resolved_paths.join("; ");
            let trans = r.translation_nodes.join(", ");
            write_tr(
                out,
                &[
                    (&r.node_id, true),
                    (&r.node_name, false),
                    (&r.role, false),
                    (&r.doip_logical_address, true),
                    (&act, false),
                    (&r.cantp_physical_request, true),
                    (&r.cantp_functional_request, true),
                    (&r.cantp_response, true),
                    (&svcs, true),
                    (&sess, false),
                    (&sec, false),
                    (&paths, false),
                    (&trans, true),
                    (&r.owner, true),
                ],
            );
        }
        end_table(out);
    }

    out.push_str("<h3>Derived UDS CAN-TP Rows</h3>\n");
    if matrix.diagnostic_can_rows.is_empty() {
        out.push_str("<p class=\"empty\">No derived UDS CAN-TP rows.</p>\n");
    } else {
        start_table(
            out,
            &["CAN ID", "Kind", "Network", "Target Node ID", "Target Node Name"],
        );
        for r in &matrix.diagnostic_can_rows {
            write_tr(
                out,
                &[
                    (&r.can_id_hex, true),
                    (&r.kind, false),
                    (&r.network_id, true),
                    (&r.target_node_id, true),
                    (&r.target_node_name, false),
                ],
            );
        }
        end_table(out);
    }

    let _ = writeln!(
        out,
        "<h3>Reprogramming Budget Summary</h3>\n<p class=\"meta\">Efficiency: {:.2} · Warning threshold: &gt; {:.1}% · Error threshold: &gt; {:.1}%</p>",
        matrix.reprogramming_efficiency,
        matrix.reprogramming_warning_pct,
        matrix.reprogramming_error_pct
    );
    if matrix.reprogramming_rows.is_empty() {
        out.push_str("<p class=\"empty\">No Reprogramming Budget targets declared.</p>\n");
    } else {
        start_table(
            out,
            &[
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
            ],
        );
        for r in &matrix.reprogramming_rows {
            let img = fmt_num(r.image_mb);
            let max_t = fmt_num(r.max_time_min);
            let eff = format!("{:.2}", r.efficiency);
            let bn_cap = fmt_opt_num(r.bottleneck_mbps);
            let est = fmt_opt_fixed2(r.estimated_time_min);
            let margin = fmt_opt_fixed2(r.margin_min);
            let util = fmt_opt_fixed1(r.utilization_pct);
            let pill_cls = match r.status {
                CheckStatus::Ok => "pill pill-ok",
                CheckStatus::Warning => "pill pill-warning",
                CheckStatus::Error => "pill pill-error",
            };
            out.push_str("<tr>");
            for (val, mono) in [
                (&r.node_id, true),
                (&r.node_name, false),
                (&r.tester_id, true),
                (&r.route_id, true),
                (&img, true),
                (&max_t, true),
                (&eff, true),
                (&r.bottleneck, false),
                (&bn_cap, true),
                (&est, true),
                (&margin, true),
                (&util, true),
            ] {
                write_td(out, val, mono);
            }
            let _ = writeln!(
                out,
                "<td><span class=\"{pill_cls}\">{}</span></td></tr>",
                html_escape(r.status.as_str())
            );
        }
        end_table(out);
    }
    out.push_str("</section>\n");
}

fn start_table(out: &mut String, headers: &[&str]) {
    out.push_str("<div class=\"table-wrap\"><table><thead><tr>");
    for h in headers {
        let _ = write!(out, "<th>{}</th>", html_escape(h));
    }
    out.push_str("</tr></thead><tbody>\n");
}

fn end_table(out: &mut String) {
    out.push_str("</tbody></table></div>\n");
}

fn write_tr(out: &mut String, cells: &[(&str, bool)]) {
    out.push_str("<tr>");
    for &(val, mono) in cells {
        write_td(out, val, mono);
    }
    out.push_str("</tr>\n");
}

fn write_td(out: &mut String, value: &str, mono: bool) {
    if value.is_empty() {
        out.push_str("<td>—</td>");
    } else if mono {
        let _ = write!(out, "<td class=\"mono\">{}</td>", html_escape(value));
    } else {
        let _ = write!(out, "<td>{}</td>", html_escape(value));
    }
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}
