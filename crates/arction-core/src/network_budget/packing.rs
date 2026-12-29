use super::sockets::segment_links_between;
use super::{BandwidthDemand, BandwidthLoad};
use crate::model::{InterfaceKind, Link, LoadedProject, SocketConnection};
use crate::problems::{ResolvedInterfaceRoute, RouteKind, UnpackedInterface};
use std::collections::{BTreeMap, BTreeSet};

pub(super) enum SignalPacking<'a> {
    Opaque {
        pdus: BTreeSet<&'a str>,
    },
    Structured {
        total_bits: u64,
        elements: Vec<(u64, BTreeSet<&'a str>)>,
    },
}

#[derive(Default)]
pub(super) struct SignalPackingIndex<'a> {
    signals: BTreeMap<&'a str, SignalPacking<'a>>,
}

impl<'a> SignalPackingIndex<'a> {
    pub fn build(project: &'a LoadedProject) -> Self {
        let signals = project.signal_index();
        let mut opaque_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();
        let mut element_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();

        for p in &project.pdus {
            for m in &p.item.mappings {
                let Some(target) = signals.resolve(m) else {
                    continue;
                };
                if let Some(element) = target.element {
                    element_pdus
                        .entry(element.id.as_str())
                        .or_default()
                        .insert(p.item.id.as_str());
                } else {
                    opaque_pdus
                        .entry(target.signal.id.as_str())
                        .or_default()
                        .insert(p.item.id.as_str());
                }
            }
        }

        let mut index = BTreeMap::new();
        for signal in &project.interfaces {
            let s = &signal.item;
            if !s.data_elements.is_empty() {
                let total_bits: u64 = s.data_elements.iter().map(|e| e.length_bits).sum();
                let elements = s
                    .data_elements
                    .iter()
                    .map(|e| {
                        (
                            e.length_bits,
                            element_pdus.remove(e.id.as_str()).unwrap_or_default(),
                        )
                    })
                    .collect();
                index.insert(
                    s.id.as_str(),
                    SignalPacking::Structured {
                        total_bits,
                        elements,
                    },
                );
            } else if let Some(pdus) = opaque_pdus.remove(s.id.as_str()) {
                index.insert(s.id.as_str(), SignalPacking::Opaque { pdus });
            }
        }

        Self { signals: index }
    }

    pub fn pdu_ids(&self, signal: &str) -> BTreeSet<&'a str> {
        match self.signals.get(signal) {
            Some(SignalPacking::Opaque { pdus }) => pdus.clone(),
            Some(SignalPacking::Structured { elements, .. }) => elements
                .iter()
                .flat_map(|(_, pdus)| pdus.iter().copied())
                .collect(),
            None => BTreeSet::new(),
        }
    }

    pub fn charge(
        &self,
        load: &mut BandwidthLoad,
        signal: &str,
        estimate: BandwidthDemand,
        mut charge_pdu: impl FnMut(&mut BandwidthLoad, &'a str) -> bool,
    ) {
        let Some(packing) = self.signals.get(signal) else {
            load.estimated = true;
            load.add(signal, estimate);
            return;
        };
        match packing {
            SignalPacking::Opaque { pdus } => {
                let mut packed = false;
                for &pdu in pdus {
                    if charge_pdu(load, pdu) {
                        packed = true;
                    }
                }
                if packed {
                    load.interfaces.insert(signal.into());
                } else {
                    load.estimated = true;
                    load.add(signal, estimate);
                }
            }
            SignalPacking::Structured {
                total_bits,
                elements,
            } => {
                let mut unpacked_bits = 0u64;
                let mut any_packed = false;
                for (bits, pdus) in elements {
                    let mut element_packed = false;
                    for &pdu in pdus {
                        if charge_pdu(load, pdu) {
                            element_packed = true;
                            any_packed = true;
                        }
                    }
                    if !element_packed {
                        unpacked_bits += *bits;
                    }
                }
                if !any_packed {
                    load.estimated = true;
                    load.add(signal, estimate);
                } else if unpacked_bits > 0 && *total_bits > 0 {
                    let fraction = unpacked_bits as f64 / *total_bits as f64;
                    load.estimated = true;
                    load.add(
                        signal,
                        BandwidthDemand {
                            avg_mbps: estimate.avg_mbps * fraction,
                            peak_mbps: estimate.peak_mbps * fraction,
                        },
                    );
                } else {
                    load.interfaces.insert(signal.into());
                }
            }
        }
    }
}

pub(crate) fn compute_unpacked_interfaces(
    project: &LoadedProject,
    routes: &BTreeMap<String, ResolvedInterfaceRoute>,
) -> Vec<UnpackedInterface> {
    if !project.manifest.supports_v2_packing() {
        return Vec::new();
    }

    let function_ids: BTreeSet<&str> = project
        .functions
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();
    let node_ids: BTreeSet<&str> = project.nodes.iter().map(|s| s.item.id.as_str()).collect();
    let mut fn_to_node: BTreeMap<&str, &str> = BTreeMap::new();
    for s in &project.function_allocations {
        let alloc = &s.item;
        if function_ids.contains(alloc.function.as_str()) && node_ids.contains(alloc.node.as_str())
        {
            fn_to_node
                .entry(alloc.function.as_str())
                .or_insert(alloc.node.as_str());
        }
    }

    let bus_networks: BTreeSet<&str> = project
        .networks
        .iter()
        .filter(|n| n.item.bus_protocol().is_some())
        .map(|n| n.item.id.as_str())
        .collect();
    let eth_networks: BTreeSet<&str> = project
        .networks
        .iter()
        .filter(|n| n.item.is_ethernet())
        .map(|n| n.item.id.as_str())
        .collect();
    let links: BTreeMap<&str, &Link> = project
        .links
        .iter()
        .map(|l| (l.item.id.as_str(), &l.item))
        .collect();
    let port_tech: BTreeMap<(&str, &str), bool> = project
        .nodes
        .iter()
        .flat_map(|node| {
            node.item.ports.iter().map(move |p| {
                let is_eth = p.ethernet.is_some()
                    || p.technology
                        .as_deref()
                        .is_some_and(crate::model::is_ethernet);
                ((node.item.id.as_str(), p.id.as_str()), is_eth)
            })
        })
        .collect();
    let bindings = project.port_networks();
    let mut eth_links: BTreeSet<&str> = BTreeSet::new();
    for (&id, link) in &links {
        let is_eth_link = match bindings.effective(link) {
            Some(net_id) => eth_networks.contains(net_id),
            None => {
                let from_eth = link
                    .from_port
                    .as_deref()
                    .and_then(|p| port_tech.get(&(link.from_node.as_str(), p)).copied())
                    .unwrap_or(false);
                let to_eth = link
                    .to_node
                    .as_deref()
                    .zip(link.to_port.as_deref())
                    .and_then(|key| port_tech.get(&key).copied())
                    .unwrap_or(false);
                link.ethernet.is_some() || from_eth || to_eth
            }
        };
        if is_eth_link {
            eth_links.insert(id);
        }
    }

    let signals = project.signal_index();
    let signal_packing = SignalPackingIndex::build(project);
    let mut mapped_elements: BTreeSet<&str> = BTreeSet::new();
    for pdu in &project.pdus {
        for m in &pdu.item.mappings {
            if let Some(target) = signals.resolve(m) {
                if let Some(elem) = target.element {
                    mapped_elements.insert(elem.id.as_str());
                }
            }
        }
    }

    let framed_segments: BTreeSet<(&str, &str)> = project
        .frames
        .iter()
        .map(|f| (f.item.pdu.as_str(), f.item.network.as_str()))
        .collect();
    let bound_services: BTreeSet<&str> = project
        .service_bindings
        .iter()
        .map(|sb| sb.item.interface.as_str())
        .collect();
    let mut sockets_by_pdu: BTreeMap<&str, Vec<&SocketConnection>> = BTreeMap::new();
    for sc in &project.socket_connections {
        for pdu_id in &sc.item.pdus {
            sockets_by_pdu
                .entry(pdu_id.as_str())
                .or_default()
                .push(&sc.item);
        }
    }

    let mut result = Vec::new();
    let mut seen_interfaces: BTreeSet<&str> = BTreeSet::new();

    for sourced in &project.interfaces {
        let iface = &sourced.item;
        if !seen_interfaces.insert(iface.id.as_str()) {
            continue;
        }
        let Some(p_node) = iface.producer_id().and_then(|p| fn_to_node.get(p).copied()) else {
            continue;
        };
        let has_remote_consumer = iface
            .consumers
            .iter()
            .any(|c| fn_to_node.get(c.as_str()).is_some_and(|&cn| cn != p_node));
        if !has_remote_consumer {
            continue;
        }

        let mut reasons = Vec::new();
        match iface.kind {
            InterfaceKind::Service => {
                if !bound_services.contains(iface.id.as_str()) {
                    reasons.push("missing ServiceBinding".to_string());
                }
            }
            InterfaceKind::Signal => {
                if !iface.data_elements.is_empty() {
                    let unmapped: Vec<&str> = iface
                        .data_elements
                        .iter()
                        .filter(|e| !mapped_elements.contains(e.id.as_str()))
                        .map(|e| e.id.as_str())
                        .collect();
                    if !unmapped.is_empty() {
                        reasons.push(format!("unmapped DataElement(s): {}", unmapped.join(", ")));
                    }
                } else if signal_packing.pdu_ids(&iface.id).is_empty() {
                    reasons.push("not mapped to any PDU".to_string());
                }

                let pdu_ids = signal_packing.pdu_ids(&iface.id);
                if !pdu_ids.is_empty() {
                    if let Some(route) = routes.get(&iface.id).filter(|r| r.kind != RouteKind::Unrouted)
                    {
                        let traversed_link_set: BTreeSet<&str> =
                            route.traversed_links.iter().map(String::as_str).collect();
                        let traversed_net_set: BTreeSet<&str> =
                            route.traversed_networks.iter().map(String::as_str).collect();
                        let route_eth_links: BTreeSet<&str> = traversed_link_set
                            .iter()
                            .copied()
                            .filter(|id| eth_links.contains(id))
                            .collect();

                        for pdu_id in &pdu_ids {
                            for net_id in &route.traversed_networks {
                                if bus_networks.contains(net_id.as_str())
                                    && !framed_segments.contains(&(pdu_id, net_id.as_str()))
                                {
                                    reasons.push(format!(
                                        "PDU '{pdu_id}' is missing a Frame on bus Network '{net_id}'"
                                    ));
                                }
                            }

                            if !route_eth_links.is_empty() {
                                let mut covered_eth_links: BTreeSet<&str> = BTreeSet::new();
                                if let Some(sockets) = sockets_by_pdu.get(pdu_id) {
                                    for sc in sockets {
                                        if sc
                                            .network
                                            .as_deref()
                                            .is_some_and(|n| !traversed_net_set.contains(n))
                                        {
                                            continue;
                                        }
                                        for consumer in &sc.consumers {
                                            if let Some(path_links) = segment_links_between(
                                                sc.provider.node.as_str(),
                                                consumer.node.as_str(),
                                                &traversed_link_set,
                                                &links,
                                            ) {
                                                covered_eth_links.extend(
                                                    path_links
                                                        .into_iter()
                                                        .filter(|id| eth_links.contains(id)),
                                                );
                                            }
                                        }
                                    }
                                }
                                let uncovered: Vec<&str> = route_eth_links
                                    .difference(&covered_eth_links)
                                    .copied()
                                    .collect();
                                if !uncovered.is_empty() {
                                    reasons.push(format!(
                                        "PDU '{pdu_id}' is missing a SocketConnection on Ethernet segment ({})",
                                        uncovered.join(", ")
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }

        if !reasons.is_empty() {
            result.push(UnpackedInterface {
                interface_id: iface.id.clone(),
                name: iface.name.clone(),
                reasons,
            });
        }
    }

    result
}
