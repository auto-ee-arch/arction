use super::{fmt_num, fmt_opt_fixed1, fmt_opt_fixed2, fmt_opt_num, CommunicationMatrix};

const CSV_HEADERS: [&str; 16] = [
    "protocol",
    "network",
    "vlan",
    "entity_id",
    "entity_name",
    "identifier",
    "transport_details",
    "sender_provider",
    "receivers_consumers",
    "pdu_or_service",
    "member_or_signal",
    "member_or_element_id",
    "bit_layout_or_qos",
    "scaling_or_bandwidth",
    "end_to_end_consumers",
    "owner",
];

pub(crate) fn render_csv(matrix: &CommunicationMatrix) -> String {
    let mut out = String::new();
    write_csv_row(&mut out, &CSV_HEADERS);

    for r in &matrix.can_rows {
        let mut transport = vec![r.id_format.clone(), r.bus_type.clone()];
        if r.brs {
            transport.push("BRS".to_string());
        }
        if let Some(dlc) = r.dlc {
            transport.push(format!("DLC {dlc}"));
        }
        transport.push(format!("{} B", r.length_bytes));
        transport.push(match r.cycle_ms {
            Some(c) => format!("{} {} ms", r.send_type, fmt_num(c)),
            None => r.send_type.clone(),
        });

        let layout = format_bit_layout(r.start_bit, r.length_bits, &r.byte_order, &r.data_type);
        let scaling = format_scaling(r.factor, r.offset, r.min, r.max, &r.unit);
        let pdu_label = format_pair(&r.pdu_id, &r.pdu_name);

        write_csv_row(
            &mut out,
            &[
                r.bus_type.as_str(),
                r.network.as_str(),
                "",
                r.frame_id.as_str(),
                r.frame_name.as_str(),
                r.can_id_hex.as_str(),
                &transport.join(", "),
                r.transmitter.as_str(),
                &r.bus_receivers.join("; "),
                &pdu_label,
                r.signal_name.as_str(),
                r.element_or_interface_id.as_str(),
                &layout,
                &scaling,
                &r.consumers.join("; "),
                r.owner.as_str(),
            ],
        );
    }

    for r in &matrix.lin_rows {
        let mut transport = vec![format!("{} B", r.length_bytes)];
        if !r.schedule_tables.is_empty() {
            transport.push(format!("schedules: {}", r.schedule_tables.join("; ")));
        }
        let lin_id = r.lin_id.to_string();
        let layout = format_bit_layout(r.start_bit, r.length_bits, &r.byte_order, &r.data_type);
        let scaling = format_scaling(r.factor, r.offset, r.min, r.max, &r.unit);
        let pdu_label = format_pair(&r.pdu_id, &r.pdu_name);

        write_csv_row(
            &mut out,
            &[
                "LIN",
                r.network.as_str(),
                "",
                r.frame_id.as_str(),
                r.frame_name.as_str(),
                &lin_id,
                &transport.join(", "),
                r.publisher.as_str(),
                &r.bus_receivers.join("; "),
                &pdu_label,
                r.signal_name.as_str(),
                r.element_or_interface_id.as_str(),
                &layout,
                &scaling,
                &r.consumers.join("; "),
                r.owner.as_str(),
            ],
        );
    }

    for r in &matrix.lin_schedule_rows {
        let slot_id = if r.slot_index > 0 {
            format!("slot {}", r.slot_index)
        } else {
            String::new()
        };
        let transport = format!(
            "delay {} ms, cycle {} ms{}",
            fmt_num(r.delay_ms),
            fmt_num(r.cycle_ms),
            r.lin_id
                .map(|id| format!(", LIN ID {id}"))
                .unwrap_or_default()
        );
        write_csv_row(
            &mut out,
            &[
                "LIN_SCHEDULE",
                r.network.as_str(),
                "",
                r.schedule_id.as_str(),
                r.schedule_name.as_str(),
                &slot_id,
                &transport,
                "",
                "",
                r.frame_id.as_str(),
                "",
                "",
                "",
                "",
                "",
                r.owner.as_str(),
            ],
        );
    }

    for r in &matrix.socket_rows {
        let mut transport = vec![r.protocol.clone()];
        if let Some(pcp) = r.priority {
            transport.push(format!("PCP {pcp}"));
        }
        if !r.tcp_role.is_empty() {
            transport.push(format!("role={}", r.tcp_role));
        }
        if !r.tcp_connection.is_empty() {
            transport.push(format!("connection={}", r.tcp_connection));
        }
        if !r.pdu_length.is_empty() {
            transport.push(r.pdu_length.clone());
        }
        let layout = format_bit_layout(r.start_bit, r.length_bits, &r.byte_order, "");
        let pdu_label = format_pair(&r.pdu_id, &r.pdu_name);

        write_csv_row(
            &mut out,
            &[
                r.protocol.as_str(),
                r.network.as_str(),
                r.vlan.as_str(),
                r.socket_id.as_str(),
                r.socket_name.as_str(),
                r.protocol.as_str(),
                &transport.join(", "),
                r.provider.as_str(),
                &r.consumers.join("; "),
                &pdu_label,
                r.signal_name.as_str(),
                r.element_or_interface_id.as_str(),
                &layout,
                r.bandwidth_mbps.as_str(),
                &r.end_to_end_consumers.join("; "),
                r.owner.as_str(),
            ],
        );
    }

    for r in &matrix.someip_rows {
        let identifier = format!("{}/{} {}", r.service_id_hex, r.instance_id_hex, r.version);
        let mut transport = vec![r.transport.clone()];
        if let Some(pcp) = r.priority {
            transport.push(format!("PCP {pcp}"));
        }
        if !r.sd_summary.is_empty() {
            transport.push(format!("SD {}", r.sd_summary));
        }
        let member_label = if r.member_kind.is_empty() {
            String::new()
        } else {
            format!("{} {}", r.member_kind, r.member_name)
        };
        let mut detail_parts = Vec::new();
        if !r.member_detail.is_empty() {
            detail_parts.push(r.member_detail.clone());
        }
        if !r.eventgroups.is_empty() {
            detail_parts.push(format!("eventgroups: {}", r.eventgroups.join("; ")));
        }

        write_csv_row(
            &mut out,
            &[
                "SOME/IP",
                r.network.as_str(),
                r.vlan.as_str(),
                r.binding_id.as_str(),
                r.service_name.as_str(),
                &identifier,
                &transport.join(", "),
                r.provider.as_str(),
                &r.consumers.join("; "),
                r.interface_id.as_str(),
                &member_label,
                r.member_id.as_str(),
                &detail_parts.join(" | "),
                r.member_bandwidth.as_str(),
                "",
                r.owner.as_str(),
            ],
        );
    }

    for r in &matrix.dds_rows {
        let identifier = format!("domain {}", r.domain_id);
        let transport = match r.priority {
            Some(pcp) => format!("DDS, PCP {pcp}"),
            None => "DDS".to_string(),
        };
        let topic_label = format_pair(&r.topic_name, &r.type_name);
        let mut qos_parts = Vec::new();
        if !r.writer_qos.is_empty() {
            qos_parts.push(format!("Writer: {}", r.writer_qos));
        }
        if !r.reader_qos.is_empty() {
            qos_parts.push(format!("Readers: {}", r.reader_qos.join("; ")));
        }

        write_csv_row(
            &mut out,
            &[
                "DDS",
                r.network.as_str(),
                r.vlan.as_str(),
                r.binding_id.as_str(),
                r.service_name.as_str(),
                &identifier,
                &transport,
                r.provider.as_str(),
                &r.consumers.join("; "),
                r.interface_id.as_str(),
                &topic_label,
                r.topic_name.as_str(),
                &qos_parts.join(" | "),
                r.topic_bandwidth.as_str(),
                "",
                r.owner.as_str(),
            ],
        );
    }

    for r in &matrix.diagnostic_node_rows {
        let mut addr_parts = Vec::new();
        if !r.doip_logical_address.is_empty() {
            addr_parts.push(format!("DoIP {}", r.doip_logical_address));
        }
        if !r.cantp_physical_request.is_empty() {
            addr_parts.push(format!("Phys {}", r.cantp_physical_request));
        }
        if !r.cantp_functional_request.is_empty() {
            addr_parts.push(format!("Func {}", r.cantp_functional_request));
        }
        if !r.cantp_response.is_empty() {
            addr_parts.push(format!("Resp {}", r.cantp_response));
        }
        let mut transport_parts = vec![format!("role={}", r.role)];
        if !r.doip_routing_activation.is_empty() {
            transport_parts.push(format!(
                "activation={}",
                r.doip_routing_activation.join("/")
            ));
        }
        if !r.translation_nodes.is_empty() {
            transport_parts.push(format!("translation={}", r.translation_nodes.join("/")));
        }
        let mut uds_parts = Vec::new();
        if !r.uds_services.is_empty() {
            uds_parts.push(format!("services: {}", r.uds_services.join(", ")));
        }
        if !r.uds_sessions.is_empty() {
            uds_parts.push(format!("sessions: {}", r.uds_sessions.join(", ")));
        }
        if !r.uds_security_levels.is_empty() {
            uds_parts.push(format!("security: {}", r.uds_security_levels.join(", ")));
        }

        write_csv_row(
            &mut out,
            &[
                "DIAGNOSTICS_NODE",
                "",
                "",
                r.node_id.as_str(),
                r.node_name.as_str(),
                &addr_parts.join(" / "),
                &transport_parts.join(", "),
                "",
                &r.resolved_paths.join("; "),
                r.role.as_str(),
                "",
                "",
                &uds_parts.join(" | "),
                "",
                "",
                r.owner.as_str(),
            ],
        );
    }

    for r in &matrix.diagnostic_can_rows {
        write_csv_row(
            &mut out,
            &[
                "DIAGNOSTICS_CANTP",
                r.network_id.as_str(),
                "",
                r.target_node_id.as_str(),
                r.target_node_name.as_str(),
                r.can_id_hex.as_str(),
                "CAN-TP",
                "",
                "",
                "UDS",
                r.kind.as_str(),
                r.can_id_hex.as_str(),
                "",
                "",
                r.target_node_id.as_str(),
                "",
            ],
        );
    }

    for r in &matrix.reprogramming_rows {
        let transport = format!(
            "image={} MB, max={} min, efficiency={:.2}",
            fmt_num(r.image_mb),
            fmt_num(r.max_time_min),
            r.efficiency
        );
        let budget_summary = format!(
            "est={} min, margin={} min, util={}%, status={}",
            fmt_opt_fixed2(r.estimated_time_min),
            fmt_opt_fixed2(r.margin_min),
            fmt_opt_fixed1(r.utilization_pct),
            r.status
        );
        let cap = r
            .bottleneck_mbps
            .map(|c| format!("{} Mbps", fmt_num(c)))
            .unwrap_or_default();

        write_csv_row(
            &mut out,
            &[
                "REPROGRAMMING_BUDGET",
                "",
                "",
                r.node_id.as_str(),
                r.node_name.as_str(),
                r.status.as_str(),
                &transport,
                r.tester_id.as_str(),
                "",
                "Reprogramming Budget",
                r.bottleneck.as_str(),
                r.route_id.as_str(),
                &budget_summary,
                &cap,
                r.node_id.as_str(),
                "",
            ],
        );
    }

    out
}

fn format_pair(id: &str, name: &str) -> String {
    match (id.is_empty(), name.is_empty()) {
        (true, true) => String::new(),
        (false, true) => id.to_string(),
        (true, false) => name.to_string(),
        (false, false) if id == name => id.to_string(),
        (false, false) => format!("{id} ({name})"),
    }
}

fn format_bit_layout(
    start_bit: Option<u64>,
    length_bits: Option<u64>,
    byte_order: &str,
    data_type: &str,
) -> String {
    let mut parts = Vec::new();
    if let Some(sb) = start_bit {
        parts.push(format!("start={sb}"));
    }
    if let Some(lb) = length_bits {
        parts.push(format!("len={lb}b"));
    }
    if !byte_order.is_empty() {
        parts.push(byte_order.to_string());
    }
    if !data_type.is_empty() {
        parts.push(data_type.to_string());
    }
    parts.join(", ")
}

fn format_scaling(
    factor: Option<f64>,
    offset: Option<f64>,
    min: Option<f64>,
    max: Option<f64>,
    unit: &str,
) -> String {
    let mut parts = Vec::new();
    if factor.is_some() || offset.is_some() {
        parts.push(format!(
            "factor={}, offset={}",
            factor.map(fmt_num).unwrap_or_else(|| "1".to_string()),
            offset.map(fmt_num).unwrap_or_else(|| "0".to_string())
        ));
    }
    if min.is_some() || max.is_some() {
        parts.push(format!(
            "range=[{}..{}]",
            fmt_opt_num(min),
            fmt_opt_num(max)
        ));
    }
    if !unit.is_empty() {
        parts.push(unit.to_string());
    }
    parts.join(" ")
}

fn write_csv_row(out: &mut String, fields: &[&str]) {
    for (idx, field) in fields.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_csv_field(out, field);
    }
    out.push('\n');
}

fn write_csv_field(out: &mut String, field: &str) {
    let needs_quotes = field
        .bytes()
        .any(|b| matches!(b, b',' | b'"' | b'\n' | b'\r'));
    if !needs_quotes {
        out.push_str(field);
        return;
    }
    out.push('"');
    for ch in field.chars() {
        if ch == '"' {
            out.push('"');
        }
        out.push(ch);
    }
    out.push('"');
}
