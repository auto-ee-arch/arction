use super::{LoadedProject, Problem, ProblemSite, Severity};
use crate::model::{Frame, FrameFields, IdFormat, InterfaceKind, LengthKind, SendType};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn error(site: ProblemSite, id: &str, code: &str, message: impl Into<String>) -> Problem {
    Problem {
        code: code.into(),
        message: message.into(),
        severity: Severity::Error,
        file: Some(site.file.into()),
        line: site.line,
        entity_id: Some(id.into()),
    }
}

pub(super) fn validate(
    project: &LoadedProject,
    budget: &crate::problems::NetworkBudgetReport,
    problems: &mut Vec<Problem>,
) {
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
    validate_frames(project, budget, problems);
    validate_schedules(project, problems);
    validate_socket_connections(project, problems);
    super::service_binding::validate_service_bindings(project, problems);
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
        let capacity = pdu.capacity_bits_u128();
        if capacity.is_none() {
            problems.push(problem(
                "invalid_pdu_length",
                "use only length_bytes for fixed or max_length_bytes for variable. Length must be positive.".into(),
            ));
        }
        let reserved = pdu.reserved_bits_u128();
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
            let id = if let Some(element) = target.element {
                if !mapped.insert(element.id.as_str()) {
                    problems.push(problem(
                        "duplicate_element_mapping",
                        format!("DataElement '{}' is mapped more than once", element.id),
                    ));
                }
                &element.id
            } else {
                &target.signal.id
            };
            let width = pdu.effective_mapping_bits_u128(target.element, Some(target.signal));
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

fn valid_bus_senders_for_route<'a>(
    producer_node: &'a str,
    bus_net_id: &'a str,
    route: &crate::problems::ResolvedInterfaceRoute,
    links_by_id: &BTreeMap<&'a str, &'a crate::model::Link>,
    port_networks: &crate::model::PortNetworks<'a>,
    attached: &BTreeSet<(&'a str, &'a str)>,
) -> BTreeSet<&'a str> {
    #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    enum Vertex<'a> {
        Node(&'a str),
        Network(&'a str),
    }

    let mut adj: BTreeMap<Vertex<'a>, Vec<Vertex<'a>>> = BTreeMap::new();
    let mut route_bus_nodes: BTreeSet<&'a str> = BTreeSet::new();

    for link_id in &route.traversed_links {
        let Some(&link) = links_by_id.get(link_id.as_str()) else {
            continue;
        };
        let eff_net = port_networks.effective(link);
        if eff_net == Some(bus_net_id) {
            route_bus_nodes.insert(link.from_node.as_str());
            if let Some(to) = link.to_node.as_deref() {
                route_bus_nodes.insert(to);
            }
            continue;
        }
        let u = Vertex::Node(link.from_node.as_str());
        let v = match (link.to_node.as_deref(), eff_net) {
            (Some(to), _) => Vertex::Node(to),
            (None, Some(net)) => Vertex::Network(net),
            (None, None) => continue,
        };
        if u != v {
            adj.entry(u).or_default().push(v);
            adj.entry(v).or_default().push(u);
        }
    }

    let mut visited_vertices: BTreeSet<Vertex<'a>> = BTreeSet::new();
    let mut visited_nodes: BTreeSet<&'a str> = BTreeSet::new();
    let mut queue = std::collections::VecDeque::new();
    let start = Vertex::Node(producer_node);
    visited_vertices.insert(start);
    visited_nodes.insert(producer_node);
    queue.push_back(start);

    while let Some(curr) = queue.pop_front() {
        if let Some(neighbors) = adj.get(&curr) {
            for &next in neighbors {
                if visited_vertices.insert(next) {
                    if let Vertex::Node(n) = next {
                        visited_nodes.insert(n);
                    }
                    queue.push_back(next);
                }
            }
        }
    }

    if !route_bus_nodes.is_empty() {
        visited_nodes
            .into_iter()
            .filter(|n| route_bus_nodes.contains(n))
            .collect()
    } else {
        visited_nodes
            .into_iter()
            .filter(|n| attached.contains(&(bus_net_id, *n)))
            .collect()
    }
}

fn validate_frames(
    project: &LoadedProject,
    budget: &crate::problems::NetworkBudgetReport,
    problems: &mut Vec<Problem>,
) {
    let networks: BTreeMap<_, _> = project
        .networks
        .iter()
        .map(|n| (&n.item.id, &n.item))
        .collect();
    let pdus: BTreeMap<_, _> = project.pdus.iter().map(|p| (&p.item.id, &p.item)).collect();
    let nodes: BTreeSet<_> = project.nodes.iter().map(|n| &n.item.id).collect();
    let fn_to_node: BTreeMap<&str, &str> = project
        .function_allocations
        .iter()
        .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
        .collect();
    let links_by_id: BTreeMap<&str, &crate::model::Link> = project
        .links
        .iter()
        .map(|l| (l.item.id.as_str(), &l.item))
        .collect();
    let signals = project.signal_index();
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
                if !Frame::is_valid_can_length(f.length_bytes, *fd) {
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
        } else if nodes.contains(sender) {
            if let Some(pdu) = pdus.get(&f.pdu) {
                let mut checked_ifaces = BTreeSet::new();
                for signal in signals.pdu_interfaces(pdu) {
                    if !checked_ifaces.insert(signal.id.as_str()) {
                        continue;
                    }
                    let Some(prod_node) = signal
                        .producer_id()
                        .and_then(|p| fn_to_node.get(p).copied())
                    else {
                        continue;
                    };
                    let Some(route) = budget.routes.get(&signal.id) else {
                        continue;
                    };
                    if route.kind == crate::problems::RouteKind::Unrouted
                        || !route.traversed_networks.iter().any(|n| n == &f.network)
                    {
                        continue;
                    }
                    let valid_senders = valid_bus_senders_for_route(
                        prod_node,
                        f.network.as_str(),
                        route,
                        &links_by_id,
                        &port_networks,
                        &attached,
                    );
                    if !valid_senders.is_empty() && !valid_senders.contains(sender.as_str()) {
                        let expected = valid_senders.into_iter().collect::<Vec<_>>().join(", ");
                        fail(
                            "invalid_frame_sender",
                            format!(
                                "sending Node '{sender}' is not the producer or upstream gateway for Interface '{}' on Network '{}' (expected {expected})",
                                signal.id, f.network
                            ),
                        );
                    }
                }
            }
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
                let min = frame.min_lin_slot_ms(speed);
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
        validate_ethernet_carrier_attrs(
            &networks,
            sc.network.as_deref(),
            sc.vlan_id,
            effective_vlan,
            sc.priority,
            "invalid_socket_network",
            &mut fail,
        );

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

pub(super) fn validate_ethernet_carrier_attrs(
    networks: &BTreeMap<&str, &crate::model::Network>,
    network_id: Option<&str>,
    explicit_vlan_id: Option<u16>,
    effective_vlan_id: Option<u16>,
    priority: Option<u8>,
    non_ethernet_code: &str,
    fail: &mut impl FnMut(&str, String),
) {
    if let Some(vid) = explicit_vlan_id {
        if !(1..=4094).contains(&vid) {
            fail("invalid_protocol", format!("vlan_id {vid} must be in 1..4094"));
        }
    }
    if let Some(pcp) = priority {
        if pcp > 7 {
            fail("invalid_protocol", format!("priority {pcp} must be in 0..7"));
        }
    }
    if let Some(net_id) = network_id {
        match networks.get(net_id) {
            None => fail("dangling_reference", format!("unknown Network '{net_id}'")),
            Some(net) if !net.is_ethernet() => fail(
                non_ethernet_code,
                format!("Network '{net_id}' must be an Ethernet Network"),
            ),
            Some(net) => {
                if let Some(pcp) = priority {
                    if let Some(eth) = &net.ethernet {
                        if !eth.queues.is_empty()
                            && !eth.queues.iter().any(|q| {
                                q.id == pcp && q.vlan_id.is_none_or(|v| effective_vlan_id == Some(v))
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
}
