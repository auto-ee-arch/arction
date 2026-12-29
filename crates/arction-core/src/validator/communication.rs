use super::{LoadedProject, Problem, ProblemSite, Severity};
use crate::model::{FrameFields, IdFormat, InterfaceKind, LengthKind, SendType};
use std::collections::{BTreeMap, BTreeSet};

fn error(site: ProblemSite, id: &str, code: &str, message: impl Into<String>) -> Problem {
    Problem {
        code: code.into(),
        message: message.into(),
        severity: Severity::Error,
        file: Some(site.file.into()),
        line: site.line,
        entity_id: Some(id.into()),
    }
}

pub(super) fn validate(project: &LoadedProject, problems: &mut Vec<Problem>) {
    if !project.manifest.supports_v2_packing() {
        for s in &project.interfaces {
            if !s.item.data_elements.is_empty() {
                problems.push(error(
                    ProblemSite::from_sourced(s),
                    &s.item.id,
                    "requires_schema_v2",
                    "DataElements require schema_version: 2",
                ));
            }
        }
        return;
    }
    validate_frames(project, problems);
    validate_schedules(project, problems);
    validate_socket_connections(project, problems);
    validate_service_bindings(project, problems);
    let subjects = crate::addressing::all_addressing_subjects(project);
    crate::addressing::validate_static(project, &subjects, problems);
    let signals = project.signal_index();
    let mut mapped = std::collections::BTreeSet::new();
    for p in &project.pdus {
        let pdu = &p.item;
        let problem = |code: &str, message: String| {
            error(
                ProblemSite::from_sourced(p),
                &pdu.id,
                code,
                format!("PDU '{}': {message}", pdu.id),
            )
        };
        let capacity = match (pdu.length_kind, pdu.length_bytes, pdu.max_length_bytes) {
            (LengthKind::Fixed, Some(n), None) | (LengthKind::Variable, None, Some(n)) if n > 0 => {
                Some(u128::from(n) * 8)
            }
            _ => {
                problems.push(problem(
                    "invalid_pdu_length",
                    "use only length_bytes for fixed or max_length_bytes for variable. Length must be positive.".into(),
                ));
                None
            }
        };
        let reserved: u128 = [&pdu.e2e, &pdu.secoc]
            .into_iter()
            .flatten()
            .map(|r| u128::from(r.reserved_bits))
            .sum();
        let usable = capacity.map(|cap| {
            if reserved > cap {
                problems.push(problem(
                    "invalid_pdu_length",
                    format!("{reserved} reserved bits exceed {cap} bits"),
                ));
            }
            cap.saturating_sub(reserved)
        });
        let mut ranges = Vec::new();
        for m in &pdu.mappings {
            let Some(target) = signals.resolve(m) else {
                problems.push(problem(
                    "invalid_signal_mapping",
                    format!(
                        "bit {} must reference exactly one DataElement or opaque Signal",
                        m.start_bit
                    ),
                ));
                continue;
            };
            let (id, width) = if let Some(element) = target.element {
                if !mapped.insert(element.id.as_str()) {
                    problems.push(problem(
                        "duplicate_element_mapping",
                        format!("DataElement '{}' is mapped more than once", element.id),
                    ));
                }
                (&element.id, Some(u128::from(element.length_bits)))
            } else {
                let signal = target.signal;
                (
                    &signal.id,
                    signal.payload_bytes.map(|n| u128::from(n) * 8).or(usable),
                )
            };
            let Some(width) = width else {
                continue;
            };
            let start = u128::from(m.start_bit);
            let end = start + width;
            if let Some(usable) = usable {
                if end > usable || width == 0 {
                    problems.push(problem(
                        "mapping_out_of_bounds",
                        format!("'{id}' at bits [{start}, {end}) does not fit {usable} available bits ({reserved} reserved)"),
                    ));
                }
            }
            ranges.push((start, end, id));
        }
        ranges.sort_unstable();
        let mut previous_end = 0;
        for (start, end, id) in ranges {
            if start < previous_end {
                problems.push(problem(
                    "mapping_overlap",
                    format!("'{id}' overlaps another mapping at bit {start}"),
                ));
            }
            previous_end = previous_end.max(end);
        }
    }

    for signal in &project.interfaces {
        let s = &signal.item;
        if s.data_elements.is_empty() {
            continue;
        }
        let site = ProblemSite::from_sourced(signal);
        if s.kind != InterfaceKind::Signal {
            problems.push(error(
                site,
                &s.id,
                "invalid_data_elements",
                "Only Signals can declare DataElements",
            ));
            continue;
        }
        let mut bits = 0u128;
        for e in &s.data_elements {
            bits += u128::from(e.length_bits);
            let site = ProblemSite::new(&signal.file, e.source_span.map(|sp| sp.start_line));
            if e.length_bits == 0 || e.name.trim().is_empty() || e.data_type.trim().is_empty() {
                problems.push(error(
                    site,
                    &e.id,
                    "invalid_data_elements",
                    "DataElement needs a name, type and positive length_bits",
                ));
            }
            for (field, value) in [
                ("factor", e.factor),
                ("offset", e.offset),
                ("min", e.min),
                ("max", e.max),
            ] {
                if value.is_some_and(|v| !v.is_finite()) {
                    problems.push(error(
                        site,
                        &e.id,
                        "invalid_data_elements",
                        format!("DataElement '{}' field '{field}' must be a finite number", e.id),
                    ));
                }
            }
            if let (Some(min), Some(max)) = (e.min, e.max) {
                if min.is_finite() && max.is_finite() && min > max {
                    problems.push(error(
                        site,
                        &e.id,
                        "invalid_data_elements",
                        format!("DataElement '{}' has min ({min}) greater than max ({max})", e.id),
                    ));
                }
            }
            if !mapped.contains(e.id.as_str()) {
                problems.push(error(
                    site,
                    &e.id,
                    "missing_element_mapping",
                    format!("DataElement '{}' is not mapped to any PDU", e.id),
                ));
            }
        }
        if let Some(bytes) = s.payload_bytes {
            if bits > u128::from(bytes) * 8 {
                problems.push(error(
                    site,
                    &s.id,
                    "signal_payload_exceeded",
                    format!(
                        "Signal '{}' needs {bits} bits in a {bytes}-byte payload",
                        s.id
                    ),
                ));
            }
        }
    }
}

fn validate_frames(project: &LoadedProject, problems: &mut Vec<Problem>) {
    let networks: BTreeMap<_, _> = project
        .networks
        .iter()
        .map(|n| (&n.item.id, &n.item))
        .collect();
    let pdus: BTreeMap<_, _> = project.pdus.iter().map(|p| (&p.item.id, &p.item)).collect();
    let nodes: BTreeSet<_> = project.nodes.iter().map(|n| &n.item.id).collect();
    let port_networks = project.port_networks();
    let mut attached = BTreeSet::new();
    for link in &project.links {
        if let Some(net_id) = port_networks.effective(&link.item) {
            attached.insert((net_id, link.item.from_node.as_str()));
            if let Some(to_node) = link.item.to_node.as_deref() {
                attached.insert((net_id, to_node));
            }
        }
    }
    let mut ids = BTreeMap::new();
    let mut segments = BTreeSet::new();
    for source in &project.frames {
        let f = &source.item;
        let mut fail = |code: &str, message: String| {
            problems.push(error(
                ProblemSite::from_sourced(source),
                &f.id,
                code,
                format!("Frame '{}': {message}", f.id),
            ))
        };
        match pdus.get(&f.pdu) {
            None => fail("dangling_reference", format!("unknown PDU '{}'", f.pdu)),
            Some(p) if p.length_kind != LengthKind::Fixed => fail(
                "non_fixed_frame_pdu",
                format!("PDU '{}' must be fixed", p.id),
            ),
            Some(p) if p.length_bytes != Some(f.length_bytes) => fail(
                "frame_length_mismatch",
                format!("length must match PDU '{}'", p.id),
            ),
            _ => {}
        }
        let net = networks.get(&f.network);
        let (id, sender, compatible) = match &f.fields {
            FrameFields::Can {
                can_id,
                id_format,
                fd,
                brs,
                send_type,
                cycle_ms,
                transmitter,
            } => {
                let max = if *id_format == IdFormat::Standard {
                    0x7ff
                } else {
                    0x1fff_ffff
                };
                if !(0..=max).contains(can_id) {
                    fail("invalid_can_id", format!("CAN ID must be in 0..={max}"));
                }
                if f.length_bytes > 8
                    && !(*fd && matches!(f.length_bytes, 12 | 16 | 20 | 24 | 32 | 48 | 64))
                {
                    fail(
                        "invalid_can_dlc",
                        format!("{} bytes is not a valid DLC length", f.length_bytes),
                    );
                }
                if *brs && !fd {
                    fail("invalid_can_brs", "BRS requires FD".into());
                }
                if cycle_ms.map_or(*send_type != SendType::Event, |ms| {
                    !ms.is_finite() || ms <= 0.
                }) {
                    fail(
                        "invalid_frame_timing",
                        "cycle_ms must be positive and may only be omitted for event frames".into(),
                    );
                }
                (
                    *can_id,
                    transmitter,
                    net.is_some_and(|n| n.supports_can_frame(*fd)),
                )
            }
            FrameFields::Lin {
                frame_id,
                publisher,
            } => {
                if !(0..=63).contains(frame_id) {
                    fail("invalid_lin_id", "LIN frame_id must be in 0..=63".into());
                }
                if !(1..=8).contains(&f.length_bytes) {
                    fail(
                        "invalid_lin_length",
                        "LIN length_bytes must be in 1..=8".into(),
                    );
                }
                (*frame_id, publisher, net.is_some_and(|n| n.is_lin_bus()))
            }
        };
        if !nodes.contains(sender) {
            fail(
                "dangling_reference",
                format!("unknown sending Node '{sender}'"),
            );
        }
        if net.is_none() {
            fail(
                "dangling_reference",
                format!("unknown Network '{}'", f.network),
            );
        } else if !compatible {
            fail(
                "invalid_frame_network",
                format!("incompatible bus '{}'", f.network),
            );
        } else if nodes.contains(sender)
            && !attached.contains(&(f.network.as_str(), sender.as_str()))
        {
            fail(
                "invalid_frame_sender",
                format!(
                    "sending Node '{sender}' is not attached to Network '{}'",
                    f.network
                ),
            );
        }
        if let Some(first) = ids.insert((&f.network, id), &f.id) {
            fail(
                "duplicate_frame_id",
                format!("ID {id} already used by '{first}' on '{}'", f.network),
            );
        }
        if !segments.insert((&f.network, &f.pdu)) {
            fail(
                "duplicate_frame_segment",
                format!("PDU '{}' already has a Frame on '{}'", f.pdu, f.network),
            );
        }
    }
}

fn validate_schedules(project: &LoadedProject, problems: &mut Vec<Problem>) {
    let frames: BTreeMap<_, _> = project
        .frames
        .iter()
        .map(|s| (&s.item.id, &s.item))
        .collect();
    let pdus: BTreeMap<_, _> = project.pdus.iter().map(|s| (&s.item.id, &s.item)).collect();
    let signals = project.signal_index();
    let mut scheduled = BTreeSet::new();
    for source in &project.schedule_tables {
        let t = &source.item;
        let mut fail = |code: &str, message: String| {
            problems.push(error(
                ProblemSite::from_sourced(source),
                &t.id,
                code,
                format!("ScheduleTable '{}': {message}", t.id),
            ))
        };
        let speed = project
            .networks
            .iter()
            .map(|n| &n.item)
            .find(|n| n.id == t.network && n.is_lin_bus())
            .and_then(|n| n.capacity_mbps())
            .filter(|v| v.is_finite() && *v > 0.);
        if speed.is_none() {
            fail(
                "invalid_schedule_network",
                format!(
                    "'{}' must be a LIN Network with positive max_bandwidth_mbps",
                    t.network
                ),
            );
        }
        if t.slots.is_empty() {
            fail("empty_schedule", "at least one slot is required".into());
        }
        let mut starts: BTreeMap<_, Vec<f64>> = BTreeMap::new();
        let mut time = 0.;
        for (i, slot) in t.slots.iter().enumerate() {
            let start = time;
            time += slot.delay_ms;
            let Some(frame) = frames
                .get(&slot.frame)
                .filter(|f| f.network == t.network && matches!(f.fields, FrameFields::Lin { .. }))
            else {
                fail(
                    "invalid_schedule_frame",
                    format!(
                        "slot {} must reference a LIN Frame on '{}'",
                        i + 1,
                        t.network
                    ),
                );
                continue;
            };
            scheduled.insert(&frame.id);
            starts.entry(&frame.id).or_default().push(start);
            if let Some(speed) = speed {
                let min = frame.lin_bits() * 1.4 / (speed * 1000.);
                if !slot.delay_ms.is_finite() || slot.delay_ms + 1e-10 < min {
                    fail(
                        "lin_slot_too_short",
                        format!(
                            "slot {} for '{}' needs at least {min:.4} ms",
                            i + 1,
                            frame.id
                        ),
                    );
                }
            }
        }
        for (id, mut times) in starts {
            times.push(time + times[0]);
            let gap = times.windows(2).map(|w| w[1] - w[0]).fold(0., f64::max);
            if let Some(pdu) = pdus.get(&frames[id].pdu) {
                let mut checked = BTreeSet::new();
                for target in pdu.mappings.iter().filter_map(|m| signals.resolve(m)) {
                    let signal = target.signal;
                    let (_, peak_hz) = signal.pdu_rate_hz(pdu.length_bytes);
                    if checked.insert(&signal.id) && peak_hz > 0.0 && gap * peak_hz > 1000. + 1e-8 {
                        fail(
                            "lin_rate_violation",
                            format!(
                                "Frame '{id}' gap {gap:.4} ms exceeds Interface '{}' period",
                                signal.id
                            ),
                        );
                    }
                }
            }
        }
    }
    for f in &project.frames {
        if matches!(f.item.fields, FrameFields::Lin { .. }) && !scheduled.contains(&f.item.id) {
            problems.push(error(
                ProblemSite::from_sourced(f),
                &f.item.id,
                "unscheduled_lin_frame",
                format!("LIN Frame '{}' has no slot", f.item.id),
            ));
        }
    }
}

fn validate_socket_connections(project: &LoadedProject, problems: &mut Vec<Problem>) {
    let pdus: BTreeMap<&str, &crate::model::Pdu> = project
        .pdus
        .iter()
        .map(|p| (p.item.id.as_str(), &p.item))
        .collect();
    let signals = project.signal_index();
    let networks: BTreeMap<&str, &crate::model::Network> = project
        .networks
        .iter()
        .map(|n| (n.item.id.as_str(), &n.item))
        .collect();

    for source in &project.socket_connections {
        let sc = &source.item;
        let site = ProblemSite::from_sourced(source);
        let mut fail = |code: &str, message: String| {
            problems.push(error(
                site,
                &sc.id,
                code,
                format!("SocketConnection '{}': {message}", sc.id),
            ));
        };

        if sc.pdus.is_empty() {
            fail(
                "invalid_socket_connection",
                "at least one PDU is required".into(),
            );
        }
        let mut seen_pdus = BTreeSet::new();
        for pdu_id in &sc.pdus {
            if !pdus.contains_key(pdu_id.as_str()) {
                fail("dangling_reference", format!("unknown PDU '{pdu_id}'"));
            }
            if !seen_pdus.insert(pdu_id.as_str()) {
                fail(
                    "invalid_socket_connection",
                    format!("PDU '{pdu_id}' is listed more than once"),
                );
            }
        }

        if sc.consumers.is_empty() {
            fail(
                "invalid_socket_connection",
                "at least one consumer endpoint is required".into(),
            );
        }

        if let Some(vid) = sc.vlan_id {
            if !(1..=4094).contains(&vid) {
                fail("invalid_protocol", format!("vlan_id {vid} must be in 1..4094"));
            }
        }
        if let Some(pcp) = sc.priority {
            if pcp > 7 {
                fail("invalid_protocol", format!("priority {pcp} must be in 0..7"));
            }
        }

        if let Some(net_id) = sc.network.as_deref() {
            match networks.get(net_id) {
                None => fail("dangling_reference", format!("unknown Network '{net_id}'")),
                Some(net) if !net.is_ethernet() => fail(
                    "invalid_socket_network",
                    format!("Network '{net_id}' must be an Ethernet Network"),
                ),
                Some(net) => {
                    if let Some(pcp) = sc.priority {
                        let mut iface_vlans = BTreeSet::new();
                        for pdu_id in &sc.pdus {
                            if let Some(pdu) = pdus.get(pdu_id.as_str()) {
                                for signal in signals.pdu_interfaces(pdu) {
                                    if let Some(vid) = signal.vlan_id {
                                        iface_vlans.insert(vid);
                                    }
                                }
                            }
                        }
                        let effective_vlan = sc.vlan_id.or_else(|| {
                            if iface_vlans.len() == 1 {
                                iface_vlans.iter().next().copied()
                            } else {
                                None
                            }
                        });
                        if let Some(eth) = &net.ethernet {
                            if !eth.queues.is_empty()
                                && !eth.queues.iter().any(|q| {
                                    q.id == pcp && q.vlan_id.is_none_or(|v| effective_vlan == Some(v))
                                })
                            {
                                fail(
                                    "undeclared_queue",
                                    format!(
                                        "no matching queue for priority {pcp} on Ethernet Network '{net_id}'"
                                    ),
                                );
                            }
                        }
                    }
                }
            }
        }

        if let Some(tcp) = &sc.tcp {
            if sc.protocol != crate::model::SocketProtocol::Tcp {
                fail(
                    "invalid_socket_connection",
                    "'tcp' options are only valid when protocol is 'tcp'".into(),
                );
            }
            if let Some(factor) = tcp.overhead_factor {
                if !factor.is_finite() || factor < 1.0 {
                    fail(
                        "invalid_numeric_value",
                        format!("tcp.overhead_factor must be a finite number >= 1.0 (got {factor})"),
                    );
                }
            }
        }
    }
}

fn validate_dds_qos(
    qos: &crate::model::DdsQos,
    label: &str,
    fail: &mut impl FnMut(&str, String),
) {
    if let Some(history) = qos.history {
        match (history, qos.depth) {
            (crate::model::DdsHistory::KeepLast, Some(0)) => {
                fail(
                    "invalid_dds_qos",
                    format!("{label} history 'keep_last' requires depth >= 1"),
                );
            }
            (crate::model::DdsHistory::KeepAll, Some(_)) => {
                fail(
                    "invalid_dds_qos",
                    format!("{label} history 'keep_all' cannot specify 'depth'"),
                );
            }
            _ => {}
        }
    } else if qos.depth == Some(0) {
        fail("invalid_dds_qos", format!("{label} depth must be >= 1"));
    }
    if let Some(deadline) = qos.deadline_ms {
        if !deadline.is_finite() || deadline <= 0.0 {
            fail(
                "invalid_dds_qos",
                format!("{label} deadline_ms must be a finite positive number (got {deadline})"),
            );
        }
    }
    if let Some(budget) = qos.latency_budget_ms {
        if !budget.is_finite() || budget < 0.0 {
            fail(
                "invalid_dds_qos",
                format!("{label} latency_budget_ms must be a finite non-negative number (got {budget})"),
            );
        }
    }
}

fn service_interface_bandwidth(iface: &crate::model::Interface) -> Option<(f64, f64)> {
    if let Some(bw) = iface.bandwidth_mbps {
        if bw.is_finite() && bw >= 0.0 {
            return Some((bw, bw));
        }
        return None;
    }
    match (iface.avg_mbps, iface.peak_mbps) {
        (Some(avg), Some(peak)) if avg.is_finite() && peak.is_finite() && avg >= 0.0 && peak >= avg => {
            Some((avg, peak))
        }
        (Some(avg), None) if avg.is_finite() && avg >= 0.0 => Some((avg, avg)),
        (None, Some(peak)) if peak.is_finite() && peak >= 0.0 => Some((peak, peak)),
        (None, None) => Some((0.0, 0.0)),
        _ => None,
    }
}

fn validate_member_bandwidths(
    members: &[(&str, Option<f64>, Option<f64>)],
    iface: Option<&crate::model::Interface>,
    fail: &mut impl FnMut(&str, String),
) {
    let mut has_any_avg = false;
    let mut has_any_peak = false;
    let mut sum_avg = 0.0f64;
    let mut sum_peak = 0.0f64;
    let mut valid_numbers = true;

    for &(label, avg_opt, peak_opt) in members {
        if let Some(avg) = avg_opt {
            has_any_avg = true;
            if !avg.is_finite() || avg < 0.0 {
                valid_numbers = false;
                fail(
                    "invalid_numeric_value",
                    format!("{label} avg_mbps must be a finite non-negative number (got {avg})"),
                );
            } else {
                sum_avg += avg;
            }
        }
        if let Some(peak) = peak_opt {
            has_any_peak = true;
            if !peak.is_finite() || peak < 0.0 {
                valid_numbers = false;
                fail(
                    "invalid_numeric_value",
                    format!("{label} peak_mbps must be a finite non-negative number (got {peak})"),
                );
            } else {
                sum_peak += peak;
            }
        }
        if let (Some(avg), Some(peak)) = (avg_opt, peak_opt) {
            if avg.is_finite() && peak.is_finite() && avg >= 0.0 && peak >= 0.0 && peak < avg {
                valid_numbers = false;
                fail(
                    "invalid_service_member_bandwidth",
                    format!("{label} has peak_mbps ({peak}) less than avg_mbps ({avg})"),
                );
            }
        }
    }

    if !valid_numbers || (!has_any_avg && !has_any_peak) {
        return;
    }
    let Some(parent) = iface else {
        return;
    };
    let Some((parent_avg, parent_peak)) = service_interface_bandwidth(parent) else {
        return;
    };
    if has_any_avg {
        let tol = 1e-6 * parent_avg.max(1.0);
        if (sum_avg - parent_avg).abs() > tol {
            fail(
                "service_bandwidth_sum_mismatch",
                format!(
                    "member avg_mbps sum ({sum_avg}) does not match parent Interface '{}' avg bandwidth ({parent_avg})",
                    parent.id
                ),
            );
        }
    }
    if has_any_peak {
        let tol = 1e-6 * parent_peak.max(1.0);
        if (sum_peak - parent_peak).abs() > tol {
            fail(
                "service_bandwidth_sum_mismatch",
                format!(
                    "member peak_mbps sum ({sum_peak}) does not match parent Interface '{}' peak bandwidth ({parent_peak})",
                    parent.id
                ),
            );
        }
    }
}

fn validate_service_bindings(project: &LoadedProject, problems: &mut Vec<Problem>) {
    let ifaces: BTreeMap<&str, &crate::model::Interface> = project
        .interfaces
        .iter()
        .map(|i| (i.item.id.as_str(), &i.item))
        .collect();
    let networks: BTreeMap<&str, &crate::model::Network> = project
        .networks
        .iter()
        .map(|n| (n.item.id.as_str(), &n.item))
        .collect();
    let fn_to_node: BTreeMap<&str, &str> = project
        .function_allocations
        .iter()
        .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
        .collect();

    let mut bound_interfaces: BTreeMap<&str, &str> = BTreeMap::new();
    let mut someip_instances: BTreeMap<(u16, u16), &str> = BTreeMap::new();

    for source in &project.service_bindings {
        let sb = &source.item;
        let site = ProblemSite::from_sourced(source);
        let mut fail = |code: &str, message: String| {
            problems.push(error(
                site,
                &sb.id,
                code,
                format!("ServiceBinding '{}': {message}", sb.id),
            ));
        };

        let target_iface = ifaces.get(sb.interface.as_str()).copied();
        match target_iface {
            None => fail(
                "dangling_reference",
                format!("unknown Interface '{}'", sb.interface),
            ),
            Some(iface) if iface.kind != InterfaceKind::Service => fail(
                "invalid_service_binding_interface",
                format!(
                    "Interface '{}' is a Signal; ServiceBindings only apply to Service Interfaces",
                    iface.id
                ),
            ),
            Some(iface) => {
                if let Some(&first_sb) = bound_interfaces.get(iface.id.as_str()) {
                    fail(
                        "duplicate_service_binding",
                        format!(
                            "Service Interface '{}' is already bound by '{}' (at most one SOME/IP or DDS binding per Service)",
                            iface.id, first_sb
                        ),
                    );
                } else {
                    bound_interfaces.insert(iface.id.as_str(), sb.id.as_str());
                }

                if let Some(p_node) = iface.producer_id().and_then(|p| fn_to_node.get(p).copied()) {
                    let mut saw_same = false;
                    let mut saw_remote = false;
                    for c_fn in &iface.consumers {
                        if let Some(&c_node) = fn_to_node.get(c_fn.as_str()) {
                            if c_node == p_node {
                                saw_same = true;
                            } else {
                                saw_remote = true;
                            }
                        }
                    }
                    if saw_same && !saw_remote {
                        fail(
                            "intra_node_service_binding",
                            format!(
                                "Service Interface '{}' is intra-Node on '{}' and does not cross Nodes",
                                iface.id, p_node
                            ),
                        );
                    }
                }
            }
        }

        if sb.consumers.is_empty() {
            fail(
                "invalid_service_binding",
                "at least one consumer endpoint is required".into(),
            );
        }

        if let Some(vid) = sb.vlan_id {
            if !(1..=4094).contains(&vid) {
                fail("invalid_protocol", format!("vlan_id {vid} must be in 1..4094"));
            }
        }
        if let Some(pcp) = sb.priority {
            if pcp > 7 {
                fail("invalid_protocol", format!("priority {pcp} must be in 0..7"));
            }
        }

        if let Some(net_id) = sb.network.as_deref() {
            match networks.get(net_id) {
                None => fail("dangling_reference", format!("unknown Network '{net_id}'")),
                Some(net) if !net.is_ethernet() => fail(
                    "invalid_socket_network",
                    format!("Network '{net_id}' must be an Ethernet Network"),
                ),
                Some(net) => {
                    if let Some(pcp) = sb.priority {
                        let effective_vlan =
                            sb.vlan_id.or_else(|| target_iface.and_then(|i| i.vlan_id));
                        if let Some(eth) = &net.ethernet {
                            if !eth.queues.is_empty()
                                && !eth.queues.iter().any(|q| {
                                    q.id == pcp && q.vlan_id.is_none_or(|v| effective_vlan == Some(v))
                                })
                            {
                                fail(
                                    "undeclared_queue",
                                    format!(
                                        "no matching queue for priority {pcp} on Ethernet Network '{net_id}'"
                                    ),
                                );
                            }
                        }
                    }
                }
            }
        }

        if sb.someip.is_some() && sb.dds.is_some() {
            fail(
                "conflicting_service_binding_protocol",
                "cannot declare both 'someip' and 'dds' configuration on the same ServiceBinding"
                    .into(),
            );
        }

        match sb.protocol {
            crate::model::ServiceProtocol::Someip => {
                if sb.dds.is_some() {
                    fail(
                        "conflicting_service_binding_protocol",
                        "'dds' configuration is forbidden when protocol is 'someip'".into(),
                    );
                }
                let Some(someip) = &sb.someip else {
                    fail(
                        "invalid_service_binding",
                        "protocol 'someip' requires a 'someip' configuration block".into(),
                    );
                    continue;
                };

                let key = (someip.service_id, someip.instance_id);
                if let Some(&first_sb) = someip_instances.get(&key) {
                    fail(
                        "duplicate_someip_service_instance",
                        format!(
                            "SOME/IP (service_id=0x{:04X}, instance_id=0x{:04X}) is already used by '{}'",
                            someip.service_id, someip.instance_id, first_sb
                        ),
                    );
                } else {
                    someip_instances.insert(key, sb.id.as_str());
                }

                let transport_allows = |proto: crate::model::SocketProtocol| match someip.transport {
                    crate::model::SomeIpTransport::Udp => proto == crate::model::SocketProtocol::Udp,
                    crate::model::SomeIpTransport::Tcp => proto == crate::model::SocketProtocol::Tcp,
                    crate::model::SomeIpTransport::Both => true,
                };
                if !transport_allows(sb.provider.l4_protocol) {
                    fail(
                        "someip_transport_mismatch",
                        format!(
                            "provider endpoint l4_protocol '{:?}' conflicts with SOME/IP transport '{:?}'",
                            sb.provider.l4_protocol, someip.transport
                        ),
                    );
                }
                for consumer in &sb.consumers {
                    if !transport_allows(consumer.l4_protocol) {
                        fail(
                            "someip_transport_mismatch",
                            format!(
                                "consumer endpoint on Node '{}' l4_protocol '{:?}' conflicts with SOME/IP transport '{:?}'",
                                consumer.node, consumer.l4_protocol, someip.transport
                            ),
                        );
                    }
                }

                if let Some(prov_major) = sb.provider.major_version {
                    if prov_major != someip.major_version {
                        fail(
                            "someip_major_version_mismatch",
                            format!(
                                "provider major_version ({prov_major}) does not match SOME/IP major_version ({})",
                                someip.major_version
                            ),
                        );
                    }
                }
                for consumer in &sb.consumers {
                    if let Some(cons_major) = consumer.major_version {
                        if cons_major != someip.major_version {
                            fail(
                                "someip_major_version_mismatch",
                                format!(
                                    "consumer Node '{}' major_version ({cons_major}) does not match provider major_version ({})",
                                    consumer.node, someip.major_version
                                ),
                            );
                        }
                    }
                }

                if let Some(sd) = &someip.sd {
                    if let Some(raw_ip) = sd.multicast_ip.as_deref() {
                        match crate::addressing::parse_ip(raw_ip) {
                            Err(msg) => fail("invalid_ip_address", format!("SD {msg}")),
                            Ok(ip) if !ip.is_multicast() => fail(
                                "invalid_someip_sd",
                                format!("SD multicast_ip '{ip}' must be an IPv4 multicast address (224.0.0.0/4)"),
                            ),
                            Ok(_) => {}
                        }
                    }
                    if sd.port == Some(0) {
                        fail("invalid_someip_sd", "SD port must be in 1..=65535".into());
                    }
                    if let Some(d) = sd.initial_delay_ms {
                        if !d.is_finite() || d < 0.0 {
                            fail(
                                "invalid_someip_sd",
                                format!("SD initial_delay_ms must be >= 0 (got {d})"),
                            );
                        }
                    }
                    if let Some(c) = sd.cyclic_offer_ms {
                        if !c.is_finite() || c <= 0.0 {
                            fail(
                                "invalid_someip_sd",
                                format!("SD cyclic_offer_ms must be > 0 (got {c})"),
                            );
                        }
                    }
                }

                let mut member_ids: BTreeSet<u16> = BTreeSet::new();
                let mut valid_event_ids: BTreeSet<u16> = BTreeSet::new();
                let mut bw_entries: Vec<(&str, Option<f64>, Option<f64>)> = Vec::new();

                for m in &someip.methods {
                    if m.name.trim().is_empty() {
                        fail("invalid_name", format!("SOME/IP method 0x{:04X} must have a non-empty name", m.id));
                    }
                    if m.id >= 0x8000 {
                        fail(
                            "invalid_someip_method_id",
                            format!("method '{}' ID 0x{:04X} must be < 0x8000", m.name, m.id),
                        );
                    }
                    if !member_ids.insert(m.id) {
                        fail(
                            "duplicate_someip_member_id",
                            format!("member ID 0x{:04X} ('{}') is duplicated in service", m.id, m.name),
                        );
                    }
                    bw_entries.push((m.name.as_str(), m.avg_mbps, m.peak_mbps));
                }

                for ev in &someip.events {
                    if ev.name.trim().is_empty() {
                        fail("invalid_name", format!("SOME/IP event 0x{:04X} must have a non-empty name", ev.id));
                    }
                    if ev.id < 0x8000 {
                        fail(
                            "invalid_someip_event_id",
                            format!("event '{}' ID 0x{:04X} must be >= 0x8000", ev.name, ev.id),
                        );
                    } else {
                        valid_event_ids.insert(ev.id);
                    }
                    if !member_ids.insert(ev.id) {
                        fail(
                            "duplicate_someip_member_id",
                            format!("member ID 0x{:04X} ('{}') is duplicated in service", ev.id, ev.name),
                        );
                    }
                    bw_entries.push((ev.name.as_str(), ev.avg_mbps, ev.peak_mbps));
                }

                for field in &someip.fields {
                    if field.name.trim().is_empty() {
                        fail("invalid_name", "SOME/IP field must have a non-empty name".into());
                    }
                    if field.getter_id.is_none()
                        && field.setter_id.is_none()
                        && field.notifier_id.is_none()
                    {
                        fail(
                            "invalid_someip_field",
                            format!("field '{}' must declare at least one of getter_id, setter_id, or notifier_id", field.name),
                        );
                    }
                    for (role, id_opt) in [("getter_id", field.getter_id), ("setter_id", field.setter_id)] {
                        if let Some(id) = id_opt {
                            if id >= 0x8000 {
                                fail(
                                    "invalid_someip_method_id",
                                    format!("field '{}' {role} 0x{:04X} must be < 0x8000", field.name, id),
                                );
                            }
                            if !member_ids.insert(id) {
                                fail(
                                    "duplicate_someip_member_id",
                                    format!("member ID 0x{:04X} on field '{}' is duplicated in service", id, field.name),
                                );
                            }
                        }
                    }
                    if let Some(nid) = field.notifier_id {
                        if nid < 0x8000 {
                            fail(
                                "invalid_someip_event_id",
                                format!("field '{}' notifier_id 0x{:04X} must be >= 0x8000", field.name, nid),
                            );
                        } else {
                            valid_event_ids.insert(nid);
                        }
                        if !member_ids.insert(nid) {
                            fail(
                                "duplicate_someip_member_id",
                                format!("member ID 0x{:04X} on field '{}' is duplicated in service", nid, field.name),
                            );
                        }
                    }
                    bw_entries.push((field.name.as_str(), field.avg_mbps, field.peak_mbps));
                }

                let mut seen_eventgroups: BTreeSet<u16> = BTreeSet::new();
                for eg in &someip.eventgroups {
                    if eg.name.trim().is_empty() {
                        fail("invalid_name", format!("SOME/IP eventgroup 0x{:04X} must have a non-empty name", eg.id));
                    }
                    if !seen_eventgroups.insert(eg.id) {
                        fail(
                            "duplicate_someip_eventgroup_id",
                            format!("eventgroup ID 0x{:04X} ('{}') is duplicated in service", eg.id, eg.name),
                        );
                    }
                    if eg.events.is_empty() {
                        fail(
                            "invalid_someip_eventgroup",
                            format!("eventgroup '{}' must reference at least one event", eg.name),
                        );
                    }
                    let mut seen_eg_events = BTreeSet::new();
                    for &ev_id in &eg.events {
                        if !seen_eg_events.insert(ev_id) {
                            fail(
                                "invalid_someip_eventgroup",
                                format!("eventgroup '{}' lists event 0x{:04X} more than once", eg.name, ev_id),
                            );
                        }
                        if !valid_event_ids.contains(&ev_id) {
                            fail(
                                "unknown_someip_event_reference",
                                format!(
                                    "eventgroup '{}' references unknown event 0x{:04X}",
                                    eg.name, ev_id
                                ),
                            );
                        }
                    }
                    if let Some(raw_ip) = eg.multicast_ip.as_deref() {
                        match crate::addressing::parse_ip(raw_ip) {
                            Err(msg) => fail("invalid_ip_address", format!("eventgroup '{}' {msg}", eg.name)),
                            Ok(ip) if !ip.is_multicast() => fail(
                                "invalid_someip_eventgroup",
                                format!(
                                    "eventgroup '{}' multicast_ip '{ip}' must be an IPv4 multicast address (224.0.0.0/4)",
                                    eg.name
                                ),
                            ),
                            Ok(_) => {}
                        }
                        if eg.multicast_port == Some(0) {
                            fail(
                                "invalid_someip_eventgroup",
                                format!("eventgroup '{}' multicast_port must be in 1..=65535", eg.name),
                            );
                        }
                    } else if eg.multicast_port.is_some() {
                        fail(
                            "invalid_someip_eventgroup",
                            format!("eventgroup '{}' cannot declare multicast_port without multicast_ip", eg.name),
                        );
                    }
                }

                validate_member_bandwidths(&bw_entries, target_iface, &mut fail);
            }
            crate::model::ServiceProtocol::Dds => {
                if sb.someip.is_some() {
                    fail(
                        "conflicting_service_binding_protocol",
                        "'someip' configuration is forbidden when protocol is 'dds'".into(),
                    );
                }
                if sb.provider.major_version.is_some()
                    || sb.consumers.iter().any(|c| c.major_version.is_some())
                {
                    fail(
                        "invalid_service_binding",
                        "endpoint 'major_version' is only valid for SOME/IP bindings".into(),
                    );
                }
                let Some(dds) = &sb.dds else {
                    fail(
                        "invalid_service_binding",
                        "protocol 'dds' requires a 'dds' configuration block".into(),
                    );
                    continue;
                };
                if dds.domain_id > 232 {
                    fail(
                        "invalid_dds_domain_id",
                        format!("DDS domain_id {} must be in 0..=232", dds.domain_id),
                    );
                }
                if dds.topics.is_empty() {
                    fail(
                        "invalid_service_binding",
                        "DDS binding must declare at least one topic".into(),
                    );
                }

                let consumer_nodes: BTreeSet<&str> =
                    sb.consumers.iter().map(|c| c.node.as_str()).collect();
                let mut topic_names: BTreeSet<&str> = BTreeSet::new();
                let mut bw_entries: Vec<(&str, Option<f64>, Option<f64>)> = Vec::new();

                for topic in &dds.topics {
                    if topic.name.trim().is_empty() || topic.type_name.trim().is_empty() {
                        fail(
                            "invalid_dds_topic",
                            "DDS topic must declare non-empty 'name' and 'type_name'".into(),
                        );
                    }
                    if !topic_names.insert(topic.name.as_str()) {
                        fail(
                            "duplicate_dds_topic",
                            format!("DDS topic '{}' is declared more than once", topic.name),
                        );
                    }
                    let writer_label = format!("DDS topic '{}' writer QoS", topic.name);
                    validate_dds_qos(&topic.qos, &writer_label, &mut fail);

                    let mut seen_readers: BTreeSet<&str> = BTreeSet::new();
                    for reader in &topic.readers {
                        if !consumer_nodes.contains(reader.node.as_str()) {
                            fail(
                                "unknown_dds_reader_node",
                                format!(
                                    "DDS topic '{}' reader Node '{}' is not listed in binding consumers",
                                    topic.name, reader.node
                                ),
                            );
                        }
                        if !seen_readers.insert(reader.node.as_str()) {
                            fail(
                                "duplicate_dds_reader",
                                format!(
                                    "DDS topic '{}' declares duplicate reader QoS for Node '{}'",
                                    topic.name, reader.node
                                ),
                            );
                        }
                        let reader_label =
                            format!("DDS topic '{}' reader '{}' QoS", topic.name, reader.node);
                        validate_dds_qos(&reader.qos, &reader_label, &mut fail);

                        // OMG DDS RxO (Request vs Offered) compatibility checks
                        if topic.qos.reliability < reader.qos.reliability {
                            fail(
                                "dds_rxo_reliability_incompatible",
                                format!(
                                    "DDS topic '{}': DataWriter offers {:?} reliability, incompatible with DataReader '{}' requesting {:?}",
                                    topic.name, topic.qos.reliability, reader.node, reader.qos.reliability
                                ),
                            );
                        }
                        if topic.qos.durability < reader.qos.durability {
                            fail(
                                "dds_rxo_durability_incompatible",
                                format!(
                                    "DDS topic '{}': DataWriter offers {:?} durability, incompatible with DataReader '{}' requesting {:?}",
                                    topic.name, topic.qos.durability, reader.node, reader.qos.durability
                                ),
                            );
                        }
                        if let Some(req_deadline) = reader.qos.deadline_ms {
                            match topic.qos.deadline_ms {
                                None => fail(
                                    "dds_rxo_deadline_incompatible",
                                    format!(
                                        "DDS topic '{}': DataWriter offers infinite deadline, incompatible with DataReader '{}' requesting {req_deadline} ms",
                                        topic.name, reader.node
                                    ),
                                ),
                                Some(off_deadline) if off_deadline > req_deadline => fail(
                                    "dds_rxo_deadline_incompatible",
                                    format!(
                                        "DDS topic '{}': DataWriter offered deadline ({off_deadline} ms) exceeds DataReader '{}' requested deadline ({req_deadline} ms)",
                                        topic.name, reader.node
                                    ),
                                ),
                                _ => {}
                            }
                        }
                    }

                    bw_entries.push((topic.name.as_str(), topic.avg_mbps, topic.peak_mbps));
                }

                validate_member_bandwidths(&bw_entries, target_iface, &mut fail);
            }
        }
    }
}
