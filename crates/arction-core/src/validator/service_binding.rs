use super::communication::{error, validate_ethernet_carrier_attrs};
use super::{LoadedProject, Problem, ProblemSite};
use crate::model::{
    DdsConfig, DdsHistory, DdsQos, Interface, InterfaceKind, Network, ServiceBinding,
    ServiceProtocol, SocketProtocol, SomeIpConfig, SomeIpTransport,
};
use std::collections::{BTreeMap, BTreeSet};

fn validate_dds_qos(qos: &DdsQos, label: &str, fail: &mut impl FnMut(&str, String)) {
    if let Some(history) = qos.history {
        match (history, qos.depth) {
            (DdsHistory::KeepLast, Some(0)) => {
                fail(
                    "invalid_dds_qos",
                    format!("{label} history 'keep_last' requires depth >= 1"),
                );
            }
            (DdsHistory::KeepAll, Some(_)) => {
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

fn validate_member_bandwidths(
    members: &[(&str, Option<f64>, Option<f64>)],
    iface: Option<&Interface>,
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
    let Some((parent_avg, parent_peak)) = crate::network_budget::service_interface_bandwidth(parent)
    else {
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

fn validate_someip_config<'a>(
    sb: &'a ServiceBinding,
    someip: &'a SomeIpConfig,
    target_iface: Option<&Interface>,
    someip_instances: &mut BTreeMap<(u16, u16), &'a str>,
    fail: &mut impl FnMut(&str, String),
) {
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

    let transport_allows = |proto: SocketProtocol| match someip.transport {
        SomeIpTransport::Udp => proto == SocketProtocol::Udp,
        SomeIpTransport::Tcp => proto == SocketProtocol::Tcp,
        SomeIpTransport::Both => true,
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
        if field.getter_id.is_none() && field.setter_id.is_none() && field.notifier_id.is_none() {
            fail(
                "invalid_someip_field",
                format!(
                    "field '{}' must declare at least one of getter_id, setter_id, or notifier_id",
                    field.name
                ),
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
                    format!("eventgroup '{}' references unknown event 0x{:04X}", eg.name, ev_id),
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

    validate_member_bandwidths(&bw_entries, target_iface, fail);
}

fn validate_dds_config(
    sb: &ServiceBinding,
    dds: &DdsConfig,
    target_iface: Option<&Interface>,
    fail: &mut impl FnMut(&str, String),
) {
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

    let consumer_nodes: BTreeSet<&str> = sb.consumers.iter().map(|c| c.node.as_str()).collect();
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
        validate_dds_qos(&topic.qos, &writer_label, fail);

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
            let reader_label = format!("DDS topic '{}' reader '{}' QoS", topic.name, reader.node);
            validate_dds_qos(&reader.qos, &reader_label, fail);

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

    validate_member_bandwidths(&bw_entries, target_iface, fail);
}

pub(super) fn validate_service_bindings(project: &LoadedProject, problems: &mut Vec<Problem>) {
    let ifaces: BTreeMap<&str, &Interface> = project
        .interfaces
        .iter()
        .map(|i| (i.item.id.as_str(), &i.item))
        .collect();
    let networks: BTreeMap<&str, &Network> = project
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
                    if sb.provider.node != p_node {
                        fail(
                            "invalid_service_provider",
                            format!(
                                "Service '{}' is produced on '{p_node}', not '{}'",
                                iface.id, sb.provider.node
                            ),
                        );
                    }
                    let mut saw_same = false;
                    let mut expected_remote_consumers: BTreeSet<&str> = BTreeSet::new();
                    for c_fn in &iface.consumers {
                        if let Some(&c_node) = fn_to_node.get(c_fn.as_str()) {
                            if c_node == p_node {
                                saw_same = true;
                            } else {
                                expected_remote_consumers.insert(c_node);
                            }
                        }
                    }
                    if saw_same && expected_remote_consumers.is_empty() {
                        fail(
                            "intra_node_service_binding",
                            format!(
                                "Service Interface '{}' is intra-Node on '{}' and does not cross Nodes",
                                iface.id, p_node
                            ),
                        );
                    } else if !expected_remote_consumers.is_empty() {
                        let bound_consumers: BTreeSet<&str> =
                            sb.consumers.iter().map(|c| c.node.as_str()).collect();
                        let unexpected: Vec<_> = bound_consumers
                            .difference(&expected_remote_consumers)
                            .copied()
                            .filter(|&node| !saw_same || node != p_node)
                            .collect();
                        if !unexpected.is_empty() {
                            fail(
                                "unexpected_service_consumer",
                                format!("unexpected consumer Node(s) for '{}': {}",
                                    iface.id, unexpected.join(", ")),
                            );
                        }
                        let missing: Vec<&str> = expected_remote_consumers
                            .into_iter()
                            .filter(|n| !bound_consumers.contains(n))
                            .collect();
                        if !missing.is_empty() {
                            fail(
                                "missing_service_consumer",
                                format!(
                                    "missing consumer endpoint(s) for remote Interface '{}' consumer Node(s): {}",
                                    iface.id,
                                    missing.join(", ")
                                ),
                            );
                        }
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

        validate_ethernet_carrier_attrs(
            &networks,
            sb.network.as_deref(),
            sb.vlan_id,
            sb.priority,
            "invalid_service_network",
            &mut fail,
        );

        let both_blocks = sb.someip.is_some() && sb.dds.is_some();
        if both_blocks {
            fail(
                "conflicting_service_binding_protocol",
                "cannot declare both 'someip' and 'dds' configuration on the same ServiceBinding"
                    .into(),
            );
        }

        match sb.protocol {
            ServiceProtocol::Someip => {
                if !both_blocks && sb.dds.is_some() {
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
                validate_someip_config(sb, someip, target_iface, &mut someip_instances, &mut fail);
            }
            ServiceProtocol::Dds => {
                if !both_blocks && sb.someip.is_some() {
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
                validate_dds_config(sb, dds, target_iface, &mut fail);
            }
        }
    }
}
