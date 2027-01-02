use super::sockets::{socket_covered_eth_links, SocketTopologyContext};
use super::{BandwidthDemand, BandwidthLoad};
use crate::model::{
    Interface, InterfaceKind, LoadedProject, ServiceBinding, SocketConnection, Sourced,
};
use crate::problems::{Problem, ResolvedInterfaceRoute, RouteKind, Severity, UnpackedInterface};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

pub(super) enum SignalPacking<'a> {
    Opaque {
        pdus: BTreeSet<&'a str>,
    },
    Structured {
        total_bits: u128,
        elements: Vec<(u64, BTreeSet<&'a str>)>,
    },
}

#[derive(Default)]
pub(crate) struct SignalPackingIndex<'a> {
    signals: BTreeMap<&'a str, SignalPacking<'a>>,
    fixed_bytes: BTreeMap<&'a str, u128>,
}

impl<'a> SignalPackingIndex<'a> {
    pub fn build(project: &'a LoadedProject) -> Self {
        let signals = project.signal_index();
        let mut opaque_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();
        let mut element_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();

        let mut fixed_bytes = BTreeMap::new();
        for p in &project.pdus {
            let mut counted = BTreeSet::new();
            for m in &p.item.mappings {
                let Some(target) = signals.resolve(m) else {
                    continue;
                };
                // Multiple elements from one signal in this PDU share its payload.
                if counted.insert(target.signal.id.as_str()) {
                    *fixed_bytes.entry(target.signal.id.as_str()).or_default() +=
                        u128::from(p.item.length_bytes.unwrap_or_default());
                }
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
                let total_bits: u128 = s
                    .data_elements
                    .iter()
                    .map(|e| u128::from(e.length_bits))
                    .sum();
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

        Self { signals: index, fixed_bytes }
    }

    pub fn rate_hz(&self, signal: &Interface) -> (f64, f64) {
        signal.pdu_rate_hz(self.fixed_bytes.get(signal.id.as_str()).copied())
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

    pub(super) fn charge(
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
                let mut unpacked_bits = 0u128;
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
                        unpacked_bits += u128::from(*bits);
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

pub(crate) struct PackingCompletenessIndex<'a> {
    bus_networks: BTreeSet<&'a str>,
    signal_packing: SignalPackingIndex<'a>,
    mapped_elements: BTreeSet<&'a str>,
    framed_segments: BTreeMap<String, BTreeSet<String>>,
    bound_services: BTreeMap<&'a str, &'a Sourced<ServiceBinding>>,
    sockets_by_pdu: BTreeMap<String, Vec<Cow<'a, SocketConnection>>>,
}

impl<'a> PackingCompletenessIndex<'a> {
    pub(crate) fn build(project: &'a LoadedProject) -> Self {
        let bus_networks = project
            .networks
            .iter()
            .filter(|n| n.item.bus_protocol().is_some())
            .map(|n| n.item.id.as_str())
            .collect();
        let signals = project.signal_index();
        let signal_packing = SignalPackingIndex::build(project);
        let mut mapped_elements = BTreeSet::new();
        for pdu in &project.pdus {
            for m in &pdu.item.mappings {
                if let Some(target) = signals.resolve(m) {
                    if let Some(elem) = target.element {
                        mapped_elements.insert(elem.id.as_str());
                    }
                }
            }
        }
        let mut framed_segments = BTreeMap::<String, BTreeSet<String>>::new();
        for f in &project.frames {
            framed_segments
                .entry(f.item.pdu.clone())
                .or_default()
                .insert(f.item.network.clone());
        }
        let mut bound_services: BTreeMap<&'a str, &'a Sourced<ServiceBinding>> = BTreeMap::new();
        for sb in &project.service_bindings {
            bound_services
                .entry(sb.item.interface.as_str())
                .or_insert(sb);
        }
        let mut sockets_by_pdu: BTreeMap<String, Vec<Cow<'a, SocketConnection>>> = BTreeMap::new();
        let invalid = super::sockets::forwarding_endpoints(project);
        for sc in &project.socket_connections {
            for pdu_id in &sc.item.pdus {
                if invalid.contains_key(&(sc.item.id.as_str(), pdu_id.as_str())) {
                    continue;
                }
                sockets_by_pdu
                    .entry(pdu_id.clone())
                    .or_default()
                    .push(Cow::Borrowed(&sc.item));
            }
        }

        Self {
            bus_networks,
            signal_packing,
            mapped_elements,
            framed_segments,
            bound_services,
            sockets_by_pdu,
        }
    }

    pub(crate) fn pdu_ids(&self, signal: &str) -> BTreeSet<&'a str> {
        self.signal_packing.pdu_ids(signal)
    }

    pub(crate) fn is_mapped(&self, element: &str) -> bool {
        self.mapped_elements.contains(element)
    }

    pub(crate) fn has_frame(&self, pdu: &str, network: &str) -> bool {
        self.framed_segments
            .get(pdu)
            .is_some_and(|nets| nets.contains(network))
    }

    pub(crate) fn add_frame(&mut self, pdu: &str, network: &str) {
        self.framed_segments
            .entry(pdu.into())
            .or_default()
            .insert(network.into());
    }

    pub(crate) fn add_socket(&mut self, socket: &SocketConnection) {
        for pdu in &socket.pdus {
            self.sockets_by_pdu
                .entry(pdu.clone())
                .or_default()
                .push(Cow::Owned(socket.clone()));
        }
    }

    pub(crate) fn uncovered_eth_links<'t>(
        &self,
        pdu: &str,
        producer: &str,
        iface_vlan: Option<u16>,
        route: &ResolvedInterfaceRoute,
        topo: &SocketTopologyContext<'t>,
    ) -> BTreeSet<&'t str> {
        let traversed_net_set: BTreeSet<&str> = route
            .traversed_networks
            .iter()
            .map(String::as_str)
            .collect();
        let route_eth_links: BTreeSet<&'t str> = route
            .traversed_links
            .iter()
            .filter_map(|id| topo.eth_links.get(id.as_str()).copied())
            .collect();

        let mut remaining = route_eth_links.clone();
        if let Some(sockets) = self.sockets_by_pdu.get(pdu) {
            for sc in sockets {
                if topo.reversed_udp(
                    sc,
                    producer,
                    route.traversed_links.iter().map(String::as_str),
                ) {
                    continue;
                }
                for link in socket_covered_eth_links(
                    sc,
                    iface_vlan,
                    route.vlan_id,
                    &traversed_net_set,
                    &route_eth_links,
                    topo,
                ) {
                    remaining.remove(link);
                }
            }
        }
        remaining
    }

    fn check_service_packing(
        &self,
        iface: &Interface,
        producer_node: &str,
        consumers: &BTreeSet<&str>,
        route: Option<&ResolvedInterfaceRoute>,
        topo: &SocketTopologyContext<'_>,
        problems: &mut Vec<Problem>,
    ) -> Vec<String> {
        let Some(source) = self.bound_services.get(iface.id.as_str()) else {
            return vec!["missing ServiceBinding".to_string()];
        };
        let sb = &source.item;
        let sb_id = &sb.id;
        let mut reasons = Vec::new();
        if sb.provider.node != producer_node {
            reasons.push(format!(
                "ServiceBinding '{sb_id}' needs provider '{producer_node}'"
            ));
        }
        let bound: BTreeSet<_> = sb.consumers.iter().map(|ep| ep.node.as_str()).collect();
        let unexpected: Vec<_> = bound.difference(consumers).copied().collect();
        if !unexpected.is_empty() {
            reasons.push(format!(
                "ServiceBinding '{sb_id}' has unexpected consumer Node(s): {}",
                unexpected.join(", ")
            ));
        }
        let missing: Vec<_> = consumers.difference(&bound).copied()
            .filter(|&node| node != producer_node).collect();
        if !missing.is_empty() {
            reasons.push(format!(
                "ServiceBinding '{sb_id}' is missing consumer endpoint(s) for Node(s): {}",
                missing.join(", ")
            ));
        }
        if !route.is_some_and(|route| {
            topo.service_reachable(
                route,
                sb.network.as_deref(),
                sb.vlan_id,
                producer_node,
                consumers.iter().copied(),
            )
        }) {
            let message =
                format!("ServiceBinding '{sb_id}' needs an Ethernet path to every consumer");
            problems.push(Problem {
                code: "invalid_service_route".into(),
                severity: Severity::Error,
                message: message.clone(),
                entity_id: Some(sb.id.clone()),
                file: Some(source.file.clone()),
                line: source.span.map(|s| s.start_line),
            });
            reasons.push(message);
        }
        reasons
    }

    fn check_signal_packing(
        &self,
        iface: &Interface,
        producer: &str,
        routes: &BTreeMap<String, ResolvedInterfaceRoute>,
        topo: &SocketTopologyContext<'a>,
    ) -> Vec<String> {
        let mut reasons = Vec::new();
        let pdu_ids = self.signal_packing.pdu_ids(&iface.id);

        if !iface.data_elements.is_empty() {
            let unmapped: Vec<&str> = iface
                .data_elements
                .iter()
                .filter(|e| !self.is_mapped(&e.id))
                .map(|e| e.id.as_str())
                .collect();
            if !unmapped.is_empty() {
                reasons.push(format!("unmapped DataElement(s): {}", unmapped.join(", ")));
            }
        } else if pdu_ids.is_empty() {
            reasons.push("not mapped to any PDU".to_string());
        }

        if pdu_ids.is_empty() {
            return reasons;
        }
        let Some(route) = routes
            .get(&iface.id)
            .filter(|r| r.kind != RouteKind::Unrouted)
        else {
            reasons.push("unresolved route between allocated Nodes".into());
            return reasons;
        };

        for pdu_id in &pdu_ids {
            for net_id in &route.traversed_networks {
                if self.bus_networks.contains(net_id.as_str()) && !self.has_frame(pdu_id, net_id) {
                    reasons.push(format!(
                        "PDU '{pdu_id}' is missing a Frame on bus Network '{net_id}'"
                    ));
                }
            }

            let uncovered = self.uncovered_eth_links(pdu_id, producer, iface.vlan_id, route, topo);
            if !uncovered.is_empty() {
                reasons.push(format!(
                    "PDU '{pdu_id}' is missing a SocketConnection on Ethernet segment ({})",
                    uncovered.into_iter().collect::<Vec<_>>().join(", ")
                ));
            }
        }

        reasons
    }
}

pub(super) fn compute_unpacked_interfaces<'a>(
    project: &'a LoadedProject,
    routes: &BTreeMap<String, ResolvedInterfaceRoute>,
    fn_to_node: &BTreeMap<&'a str, &'a str>,
    topo: &SocketTopologyContext<'a>,
    problems: &mut Vec<Problem>,
) -> Vec<UnpackedInterface> {
    if !project.manifest.supports_v2_packing() {
        return Vec::new();
    }

    let index = PackingCompletenessIndex::build(project);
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
        let consumer_nodes: BTreeSet<_> = iface
            .consumers
            .iter()
            .filter_map(|c| fn_to_node.get(c.as_str()).copied())
            .collect();
        if consumer_nodes.iter().all(|&node| node == p_node) {
            continue;
        }

        let reasons = match iface.kind {
            InterfaceKind::Service => index.check_service_packing(
                iface,
                p_node,
                &consumer_nodes,
                routes.get(&iface.id),
                topo,
                problems,
            ),
            InterfaceKind::Signal => index.check_signal_packing(iface, p_node, routes, topo),
        };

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
