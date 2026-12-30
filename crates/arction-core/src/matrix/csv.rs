use super::{
    fmt_num, fmt_opt_fixed1, fmt_opt_fixed2, fmt_opt_num, format_id_name, CommunicationMatrix,
    MappedSignalFields,
};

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
    "member_or_data_element",
    "member_or_element_id",
    "signal_mapping_or_qos",
    "scaling_or_bandwidth",
    "end_to_end_consumers",
    "owner",
];

pub(crate) fn render_csv(matrix: &CommunicationMatrix) -> String {
    let mut out = String::new();
    write_csv_row(&mut out, &CSV_HEADERS);
    write_can_csv(&mut out, matrix);
    write_lin_csv(&mut out, matrix);
    write_lin_schedule_csv(&mut out, matrix);
    write_socket_csv(&mut out, matrix);
    write_someip_csv(&mut out, matrix);
    write_dds_csv(&mut out, matrix);
    write_diagnostic_node_csv(&mut out, matrix);
    write_diagnostic_can_csv(&mut out, matrix);
    write_reprogramming_csv(&mut out, matrix);
    out
}

fn write_can_csv(out: &mut String, matrix: &CommunicationMatrix) {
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
        if !r.pdu_protection.is_empty() {
            transport.push(r.pdu_protection.clone());
        }

        let layout = format_signal_mapping(&r.signal);
        let scaling = format_scaling(&r.signal);
        let pdu_label = format_id_name(&r.pdu_id, &r.pdu_name);

        write_csv_row(
            out,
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
                r.signal.signal_name.as_str(),
                r.signal.element_or_interface_id.as_str(),
                &layout,
                &scaling,
                &r.consumers.join("; "),
                r.owner.as_str(),
            ],
        );
    }
}

fn write_lin_csv(out: &mut String, matrix: &CommunicationMatrix) {
    for r in &matrix.lin_rows {
        let mut transport = vec![format!("{} B", r.length_bytes)];
        if !r.schedule_tables.is_empty() {
            transport.push(format!("schedule_tables: {}", r.schedule_tables.join("; ")));
        }
        if !r.pdu_protection.is_empty() {
            transport.push(r.pdu_protection.clone());
        }
        let lin_id = r.lin_id.to_string();
        let layout = format_signal_mapping(&r.signal);
        let scaling = format_scaling(&r.signal);
        let pdu_label = format_id_name(&r.pdu_id, &r.pdu_name);

        write_csv_row(
            out,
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
                r.signal.signal_name.as_str(),
                r.signal.element_or_interface_id.as_str(),
                &layout,
                &scaling,
                &r.consumers.join("; "),
                r.owner.as_str(),
            ],
        );
    }
}

fn write_lin_schedule_csv(out: &mut String, matrix: &CommunicationMatrix) {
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
            out,
            &[
                "LIN_SCHEDULE_TABLE",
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
}

fn write_socket_csv(out: &mut String, matrix: &CommunicationMatrix) {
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
        if !r.pdu_protection.is_empty() {
            transport.push(r.pdu_protection.clone());
        }
        let layout = format_signal_mapping(&r.signal);
        let scaling_part = format_scaling(&r.signal);
        let scaling_or_bw = match (scaling_part.is_empty(), r.bandwidth_mbps.is_empty()) {
            (true, true) => String::new(),
            (false, true) => scaling_part,
            (true, false) => r.bandwidth_mbps.clone(),
            (false, false) => format!("{scaling_part} | {}", r.bandwidth_mbps),
        };
        let pdu_label = format_id_name(&r.pdu_id, &r.pdu_name);

        write_csv_row(
            out,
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
                r.signal.signal_name.as_str(),
                r.signal.element_or_interface_id.as_str(),
                &layout,
                &scaling_or_bw,
                &r.end_to_end_consumers.join("; "),
                r.owner.as_str(),
            ],
        );
    }
}

fn write_someip_csv(out: &mut String, matrix: &CommunicationMatrix) {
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
            out,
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
}

fn write_dds_csv(out: &mut String, matrix: &CommunicationMatrix) {
    for r in &matrix.dds_rows {
        let identifier = format!("domain {}", r.domain_id);
        let transport = match r.priority {
            Some(pcp) => format!("DDS, PCP {pcp}"),
            None => "DDS".to_string(),
        };
        let topic_label = format_id_name(&r.topic_name, &r.type_name);
        let mut qos_parts = Vec::new();
        if !r.writer_qos.is_empty() {
            qos_parts.push(format!("Writer: {}", r.writer_qos));
        }
        if !r.reader_qos.is_empty() {
            qos_parts.push(format!("Readers: {}", r.reader_qos.join("; ")));
        }

        write_csv_row(
            out,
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
}

fn write_diagnostic_node_csv(out: &mut String, matrix: &CommunicationMatrix) {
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
            out,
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
}

fn write_diagnostic_can_csv(out: &mut String, matrix: &CommunicationMatrix) {
    for r in &matrix.diagnostic_can_rows {
        write_csv_row(
            out,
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
}

fn write_reprogramming_csv(out: &mut String, matrix: &CommunicationMatrix) {
    for r in &matrix.reprogramming_rows {
        let status = r.status.as_str();
        let transport = format!(
            "image={} MB, max={} min, efficiency={:.2}",
            fmt_num(r.image_mb),
            fmt_num(r.max_time_min),
            r.efficiency
        );
        let budget_summary = format!(
            "est={} min, margin={} min, util={}%, status={status}",
            fmt_opt_fixed2(r.estimated_time_min),
            fmt_opt_fixed2(r.margin_min),
            fmt_opt_fixed1(r.utilization_pct),
        );
        let cap = r
            .bottleneck_mbps
            .map(|c| format!("{} Mbps", fmt_num(c)))
            .unwrap_or_default();

        write_csv_row(
            out,
            &[
                "REPROGRAMMING_BUDGET",
                "",
                "",
                r.node_id.as_str(),
                r.node_name.as_str(),
                status,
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
}

fn format_signal_mapping(sig: &MappedSignalFields) -> String {
    let mut parts = Vec::new();
    if let Some(sb) = sig.start_bit {
        parts.push(format!("start={sb}"));
    }
    if let Some(lb) = sig.length_bits {
        parts.push(format!("len={lb}b"));
    }
    if !sig.byte_order.is_empty() {
        parts.push(sig.byte_order.clone());
    }
    if !sig.data_type.is_empty() {
        parts.push(sig.data_type.clone());
    }
    parts.join(", ")
}

fn format_scaling(sig: &MappedSignalFields) -> String {
    let mut parts = Vec::new();
    if sig.factor.is_some() || sig.offset.is_some() {
        parts.push(format!(
            "factor={}, offset={}",
            sig.factor.map(fmt_num).unwrap_or_else(|| "1".to_string()),
            sig.offset.map(fmt_num).unwrap_or_else(|| "0".to_string())
        ));
    }
    if sig.min.is_some() || sig.max.is_some() {
        parts.push(format!(
            "range=[{}..{}]",
            fmt_opt_num(sig.min),
            fmt_opt_num(sig.max)
        ));
    }
    if !sig.unit.is_empty() {
        parts.push(sig.unit.clone());
    }
    if !sig.enum_values.is_empty() {
        parts.push(format!("enum=[{}]", sig.enum_values));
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
