use super::packing::SignalPackingIndex;
use super::{BandwidthDemand, BandwidthLoad};
use crate::model::{LengthKind, Link, LoadedProject, PortNetworks, SocketConnection, SocketProtocol};
use crate::problems::{Problem, Severity};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const ETH_MTU_BYTES: u64 = 1500;
const IPV4_HEADER_BYTES: u64 = 20;
const UDP_HEADER_BYTES: u64 = 8;
const TCP_HEADER_BYTES: u64 = 20;
const TCP_MSS_BYTES: u64 = ETH_MTU_BYTES - IPV4_HEADER_BYTES - TCP_HEADER_BYTES; // 1460
const ETH_L2_UNTAGGED_BYTES: u64 = 18; // 14 B MAC+EtherType + 4 B FCS
const ETH_L2_VLAN_TAG_BYTES: u64 = 4; // 802.1Q tag
const ETH_MIN_FRAME_BYTES: u64 = 64;
const IPV4_MAX_FRAG_PAYLOAD: u64 = ((ETH_MTU_BYTES - IPV4_HEADER_BYTES) / 8) * 8; // 1480

fn eth_l2_bytes(has_vlan: bool) -> u64 {
    ETH_L2_UNTAGGED_BYTES + if has_vlan { ETH_L2_VLAN_TAG_BYTES } else { 0 }
}

fn udp_wire_bytes(pdu_len: u64, has_vlan: bool) -> (f64, bool) {
    let l2 = eth_l2_bytes(has_vlan);
    let ip_payload = u128::from(pdu_len) + u128::from(UDP_HEADER_BYTES);
    let fragment_size = u128::from(IPV4_MAX_FRAG_PAYLOAD);
    if ip_payload <= fragment_size {
        let frame = (ip_payload as u64 + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES);
        (frame as f64, false)
    } else {
        let full_frags = ip_payload / fragment_size;
        let rem = (ip_payload % fragment_size) as u64;
        let full_frame = (IPV4_MAX_FRAG_PAYLOAD + IPV4_HEADER_BYTES + l2) as f64;
        let rem_frame = if rem > 0 {
            (rem + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES) as f64
        } else {
            0.0
        };
        ((full_frags as f64) * full_frame + rem_frame, true)
    }
}

fn tcp_wire_bytes(pdu_len: u64, has_vlan: bool, overhead_factor: Option<f64>) -> f64 {
    if let Some(factor) = overhead_factor.filter(|f| f.is_finite() && *f >= 1.0) {
        return (pdu_len as f64) * factor;
    }
    let l2 = eth_l2_bytes(has_vlan);
    let segments = pdu_len.div_ceil(TCP_MSS_BYTES).max(1);
    let full_segs = segments - 1;
    let last_len = pdu_len - full_segs * TCP_MSS_BYTES;
    let full_seg_bytes = (TCP_MSS_BYTES + TCP_HEADER_BYTES + IPV4_HEADER_BYTES + l2) as f64;
    let last_seg_bytes =
        (last_len + TCP_HEADER_BYTES + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES) as f64;
    let ack_bytes = (TCP_HEADER_BYTES + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES) as f64;
    let data_bytes = (full_segs as f64) * full_seg_bytes + last_seg_bytes;
    // Default 1 pure ACK per 2 segments; segment count is used only for overhead estimation.
    data_bytes + (segments as f64 * 0.5) * ack_bytes
}

pub(super) type ResourcePduEntries<'a> = BTreeMap<(&'a str, &'a str), Vec<SocketCharge<'a>>>;

pub(super) enum SocketCharge<'a> {
    Stream(&'a str),
    Fixed(&'a str, BandwidthDemand),
}

struct SocketPduCost<'a> {
    socket: &'a SocketConnection,
    unit_key: String,
    explicit_vlan: Option<u16>,
    fixed: Option<(BandwidthDemand, BandwidthDemand)>,
}

impl SocketPduCost<'_> {
    fn charge(&self, route_vlan: Option<u16>, wire: Option<&super::WireVlans>) -> SocketCharge<'_> {
        let vlan = self.explicit_vlan.or(route_vlan);
        let carries_tag = vlan.is_some() && vlan != wire.and_then(|w| w.untagged_vlan);
        match self.fixed {
            None => SocketCharge::Stream(&self.unit_key),
            Some((untagged, tagged)) => SocketCharge::Fixed(
                &self.unit_key,
                if carries_tag {
                    tagged
                } else {
                    untagged
                },
            ),
        }
    }
}

#[derive(Default)]
pub(super) struct SocketPacking<'a> {
    signals: SignalPackingIndex<'a>,
    by_pdu: BTreeMap<&'a str, Vec<SocketPduCost<'a>>>,
}

pub(crate) struct SocketTopologyContext<'a> {
    pub links: &'a BTreeMap<&'a str, &'a Link>,
    pub bindings: &'a PortNetworks<'a>,
    pub eth_links: &'a BTreeSet<&'a str>,
    pub wires: Option<&'a BTreeMap<&'a str, super::WireVlans>>,
}

impl SocketTopologyContext<'_> {
    // A gateway can send UDP downstream, but cannot receive it from a node
    // reachable only through that same gateway. Keep redundant paths intact.
    pub(crate) fn reversed_udp<'a>(
        &self,
        sc: &SocketConnection,
        producer: &str,
        route_links: impl Iterator<Item = &'a str>,
    ) -> bool {
        if sc.protocol != SocketProtocol::Udp || sc.provider.node == producer {
            return false;
        }
        let links: BTreeSet<_> = route_links.collect();
        sc.consumers.iter().any(|ep| {
            if ep.node == producer {
                return true;
            }
            let upstream = links
                .iter()
                .copied()
                .filter(|id| {
                    self.links.get(id).is_some_and(|link| {
                        link.from_node != ep.node && link.to_node.as_ref() != Some(&ep.node)
                    })
                })
                .collect();
            segment_links_between(producer, &sc.provider.node, &upstream, self.links).is_none()
                && segment_links_between(producer, &sc.provider.node, &links, self.links).is_some()
        })
    }

    pub(crate) fn service_reachable<'a>(
        &self,
        route: &crate::problems::ResolvedInterfaceRoute,
        network: Option<&str>,
        provider: &str,
        mut consumers: impl Iterator<Item = &'a str>,
    ) -> bool {
        let links = route
            .traversed_links
            .iter()
            .filter_map(|id| self.eth_links.get(id.as_str()).copied())
            .filter(|id| {
                network.is_none_or(|net| {
                    self.bindings
                        .effective(self.links[id])
                        .is_none_or(|n| n == net)
                })
            })
            .collect();
        consumers.all(|node| segment_links_between(provider, node, &links, self.links).is_some())
    }
}

/// A switch can terminate a carried signal only when it hosts one of its functions.
pub(super) fn forwarding_endpoints(project: &LoadedProject) -> BTreeMap<(&str, &str), &str> {
    let switches: BTreeSet<_> = project.nodes.iter()
        .filter(|n| n.item.kind == crate::model::NodeKind::Switch)
        .map(|n| n.item.id.as_str())
        .collect();
    let mut invalid = BTreeMap::new();
    if switches.is_empty() || project.socket_connections.is_empty() {
        return invalid;
    }
    let hosts: BTreeMap<_, _> = project.function_allocations.iter()
        .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
        .collect();
    let pdus: BTreeMap<_, _> = project.pdus.iter()
        .map(|p| (p.item.id.as_str(), &p.item))
        .collect();
    let signals = project.signal_index();
    for source in &project.socket_connections {
        let sc = &source.item;
        for ep in std::iter::once(&sc.provider).chain(&sc.consumers) {
            let node = ep.node.as_str();
            if !switches.contains(node) {
                continue;
            }
            for id in &sc.pdus {
                let Some(pdu) = pdus.get(id.as_str()) else { continue };
                if signals.pdu_interfaces(pdu).into_iter().any(|iface| {
                    !iface.producer_id().into_iter()
                        .chain(iface.consumers.iter().map(String::as_str))
                        .any(|f| hosts.get(f) == Some(&node))
                }) {
                    invalid.insert((sc.id.as_str(), id.as_str()), node);
                }
            }
        }
    }
    invalid
}

impl<'a> SocketPacking<'a> {
    pub fn new(
        project: &'a LoadedProject,
        problems: &mut Vec<Problem>,
    ) -> Self {
        let mut result = Self::default();
        if !project.manifest.supports_v2_packing() || project.socket_connections.is_empty() {
            return result;
        }
        result.signals = SignalPackingIndex::build(project);
        let signals = project.signal_index();
        let pdus_by_id: BTreeMap<&'a str, &'a crate::model::Pdu> = project
            .pdus
            .iter()
            .map(|p| (p.item.id.as_str(), &p.item))
            .collect();

        let mut pdu_rates: BTreeMap<&'a str, (f64, f64)> = BTreeMap::new();
        let mut pdu_vlans = BTreeMap::new();

        for p in &project.pdus {
            let pdu = &p.item;
            let mut avg_hz = 0.0f64;
            let mut peak_hz = 0.0f64;
            let mut vlan = None;

            for m in &pdu.mappings {
                let Some(target) = signals.resolve(m) else {
                    continue;
                };
                vlan = vlan.or(target.signal.vlan_id);
                if pdu.length_kind == LengthKind::Fixed {
                    let (sig_avg, sig_peak) = target.signal.pdu_rate_hz(pdu.length_bytes);
                    avg_hz = avg_hz.max(sig_avg);
                    peak_hz = peak_hz.max(sig_peak);
                }
            }
            pdu_rates.insert(pdu.id.as_str(), (avg_hz, peak_hz));
            pdu_vlans.insert(pdu.id.as_str(), vlan);
        }

        let frag_severity =
            crate::validator::rule_severity(project, "udp_fragmentation", Severity::Warning);

        let invalid = forwarding_endpoints(project);
        for sourced in &project.socket_connections {
            let sc = &sourced.item;
            if let Some(node) = sc.pdus.iter().find_map(|id| invalid.get(&(sc.id.as_str(), id.as_str()))) {
                problems.push(Problem {
                    code: "invalid_socket_endpoint".into(),
                    severity: Severity::Error,
                    entity_id: Some(sc.id.clone()),
                    file: Some(sourced.file.clone()),
                    line: sourced.span.map(|s| s.start_line),
                    message: format!(
                        "SocketConnection '{}' must span forwarding switch '{node}' without terminating there",
                        sc.id
                    ),
                });
            }
            for pdu_id in &sc.pdus {
                if invalid.contains_key(&(sc.id.as_str(), pdu_id.as_str())) {
                    continue;
                }
                let Some(&pdu) = pdus_by_id.get(pdu_id.as_str()) else {
                    continue;
                };
                let explicit_vlan = sc.vlan_id.or(pdu_vlans[pdu.id.as_str()]);

                let fixed = match pdu.length_kind {
                    LengthKind::Variable => None,
                    LengthKind::Fixed => {
                        let Some(len) = pdu.length_bytes.filter(|&n| n > 0) else {
                            continue;
                        };
                        let (avg_hz, peak_hz) = pdu_rates
                            .get(pdu.id.as_str())
                            .copied()
                            .unwrap_or((0.0, 0.0));
                        let (bytes_untagged, bytes_tagged) = match sc.protocol {
                            SocketProtocol::Udp => {
                                let (untagged, fragmented) = udp_wire_bytes(len, false);
                                let (tagged, _) = udp_wire_bytes(len, true);
                                if fragmented {
                                    if let Some(severity) = frag_severity {
                                        let datagram_bytes = u128::from(len)
                                            + u128::from(UDP_HEADER_BYTES + IPV4_HEADER_BYTES);
                                        problems.push(Problem {
                                            code: "udp_fragmentation".into(),
                                            severity,
                                            message: format!(
                                                "SocketConnection '{}' UDP PDU '{}' ({datagram_bytes} B IP datagram) exceeds {ETH_MTU_BYTES} B MTU and requires IP fragmentation",
                                                sc.id, pdu.id
                                            ),
                                            file: Some(sourced.file.clone()),
                                            line: sourced.span.map(|sp| sp.start_line),
                                            entity_id: Some(sc.id.clone()),
                                        });
                                    }
                                }
                                (untagged, tagged)
                            }
                            SocketProtocol::Tcp => {
                                let factor = sc.tcp.as_ref().and_then(|t| t.overhead_factor);
                                (
                                    tcp_wire_bytes(len, false, factor),
                                    tcp_wire_bytes(len, true, factor),
                                )
                            }
                        };
                        let to_demand = |wire_bytes: f64| BandwidthDemand {
                            avg_mbps: wire_bytes * 8.0 * avg_hz / 1_000_000.0,
                            peak_mbps: wire_bytes * 8.0 * peak_hz / 1_000_000.0,
                        };
                        let d_untagged = to_demand(bytes_untagged);
                        let d_tagged = to_demand(bytes_tagged);
                        if !d_untagged.avg_mbps.is_finite()
                            || !d_untagged.peak_mbps.is_finite()
                            || !d_tagged.avg_mbps.is_finite()
                            || !d_tagged.peak_mbps.is_finite()
                        {
                            continue;
                        }
                        Some((d_untagged, d_tagged))
                    }
                };

                result
                    .by_pdu
                    .entry(pdu.id.as_str())
                    .or_default()
                    .push(SocketPduCost {
                        socket: sc,
                        unit_key: format!("{}:{}", sc.id, pdu.id),
                        explicit_vlan,
                        fixed,
                    });
            }
        }

        result
    }

    pub fn plan_interface(
        &'a self,
        iface: &'a crate::model::Interface,
        producer: Option<&str>,
        route_vlan: Option<u16>,
        traversed_links: &BTreeSet<&'a str>,
        traversed_networks: &BTreeSet<&'a str>,
        topo: &SocketTopologyContext<'a>,
    ) -> InterfaceSocketPlan<'a> {
        let mut plan = InterfaceSocketPlan::default();
        let pdu_ids = self.signals.pdu_ids(&iface.id);
        if pdu_ids.is_empty() {
            return plan;
        }
        let route_eth_links: BTreeSet<&'a str> = traversed_links
            .iter()
            .copied()
            .filter(|id| topo.eth_links.contains(id))
            .collect();
        if route_eth_links.is_empty() {
            return plan;
        }

        for pdu_id in pdu_ids {
            let Some(entries) = self.by_pdu.get(pdu_id) else {
                continue;
            };
            for entry in entries {
                if producer.is_some_and(|node| {
                    topo.reversed_udp(entry.socket, node, traversed_links.iter().copied())
                }) {
                    plan.reversed.insert(&entry.socket.id);
                    continue;
                }
                let seg_links = socket_covered_eth_links(
                    entry.socket,
                    iface.vlan_id,
                    route_vlan,
                    traversed_networks,
                    &route_eth_links,
                    topo,
                );
                if seg_links.is_empty() {
                    continue;
                }
                let mut seg_nets: BTreeSet<&'a str> = BTreeSet::new();
                for &link_id in &seg_links {
                    if let Some(link) = topo.links.get(link_id) {
                        if let Some(net_id) = topo.bindings.effective(link) {
                            seg_nets.insert(net_id);
                        }
                    }
                }
                if let Some(net_id) = entry.socket.network.as_deref() {
                    if traversed_networks.contains(net_id) {
                        seg_nets.insert(net_id);
                    }
                }
                for link_id in seg_links {
                    let wire = topo.wires.and_then(|wires| wires.get(link_id));
                    plan.link_entries
                        .entry((link_id, pdu_id))
                        .or_default()
                        .push(entry.charge(route_vlan, wire));
                }
                for net_id in seg_nets {
                    plan.network_entries
                        .entry((net_id, pdu_id))
                        .or_default()
                        .push(entry.charge(route_vlan, None));
                }
            }
        }
        plan
    }

    pub fn charge_resource(
        &self,
        load: &mut BandwidthLoad,
        resource_id: &str,
        signal: &str,
        estimate: BandwidthDemand,
        entries: &ResourcePduEntries<'_>,
    ) {
        self.signals.charge(load, signal, estimate, |load, pdu| {
            let Some(items) = entries.get(&(resource_id, pdu)) else {
                return false;
            };
            for item in items {
                match item {
                    SocketCharge::Stream(key) => {
                        load.sockets.insert((*key).to_owned());
                        load.add(signal, estimate);
                    }
                    SocketCharge::Fixed(key, demand) => load.add_socket(key, *demand),
                }
            }
            true
        });
    }
}

#[derive(Default)]
pub(super) struct InterfaceSocketPlan<'a> {
    pub reversed: BTreeSet<&'a str>,
    pub network_entries: ResourcePduEntries<'a>,
    pub link_entries: ResourcePduEntries<'a>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum SegVertex<'a> {
    Node(&'a str),
    Network(&'a str),
}

pub(crate) fn segment_vertices(link: &Link) -> Option<[SegVertex<'_>; 2]> {
    let end = match link.to_node.as_deref() {
        Some(to) => SegVertex::Node(to),
        None => SegVertex::Network(link.network.as_deref()?),
    };
    Some([SegVertex::Node(&link.from_node), end])
}

/// Find all Ethernet links along `route_eth_links` covered by `sc` between its provider and
/// consumers, excluding non-Ethernet links, links belonging to a different Ethernet Network
/// when `sc.network` is specified, and links that do not permit the connection's VLAN (or when
/// `sc.vlan_id` conflicts with a declared `Interface.vlan_id` hard constraint).
pub(crate) fn socket_covered_eth_links<'a>(
    sc: &SocketConnection,
    iface_vlan: Option<u16>,
    route_vlan: Option<u16>,
    traversed_networks: &BTreeSet<&str>,
    route_eth_links: &BTreeSet<&'a str>,
    topo: &SocketTopologyContext<'a>,
) -> BTreeSet<&'a str> {
    if let (Some(sc_vid), Some(if_vid)) = (sc.vlan_id, iface_vlan) {
        if sc_vid != if_vid {
            return BTreeSet::new();
        }
    }
    if let Some(net_id) = sc.network.as_deref() {
        if !traversed_networks.contains(net_id) {
            return BTreeSet::new();
        }
    }
    let effective_vlan = sc.vlan_id.or(route_vlan);
    let allowed_eth_links: BTreeSet<&'a str> = route_eth_links
        .iter()
        .copied()
        .filter(|link_id| {
            if let Some(net_id) = sc.network.as_deref() {
                if topo
                    .links
                    .get(link_id)
                    .and_then(|link| topo.bindings.effective(link))
                    .is_some_and(|eff| eff != net_id)
                {
                    return false;
                }
            }
            if let (Some(wires), Some(vid)) = (topo.wires, effective_vlan) {
                if wires.get(link_id).is_some_and(|w| !w.permits(Some(vid))) {
                    return false;
                }
            }
            true
        })
        .collect();
    let mut covered = BTreeSet::new();
    for consumer in &sc.consumers {
        if let Some(path_links) = segment_links_between(
            sc.provider.node.as_str(),
            consumer.node.as_str(),
            &allowed_eth_links,
            topo.links,
        ) {
            covered.extend(path_links);
        }
    }
    covered
}

/// Find all traversed links lying on paths connecting `from_node` to `to_node` within
/// `allowed_links`, supporting both point-to-point (`from_node -> to_node`) and shared-network
/// (`from_node -> network`) links as well as parallel/redundant traversed paths.
fn segment_links_between<'a>(
    from_node: &str,
    to_node: &str,
    allowed_links: &BTreeSet<&'a str>,
    links: &BTreeMap<&'a str, &'a Link>,
) -> Option<BTreeSet<&'a str>> {
    if from_node == to_node {
        return Some(BTreeSet::new());
    }
    let mut adj: BTreeMap<SegVertex<'a>, Vec<(SegVertex<'a>, &'a str)>> = BTreeMap::new();
    for &link_id in allowed_links {
        let Some(link) = links.get(link_id) else {
            continue;
        };
        let Some([u, v]) = segment_vertices(link) else {
            continue;
        };
        if u == v {
            continue;
        }
        adj.entry(u).or_default().push((v, link_id));
        adj.entry(v).or_default().push((u, link_id));
    }

    let start = SegVertex::Node(from_node);
    let target = SegVertex::Node(to_node);
    if !adj.contains_key(&start) || !adj.contains_key(&target) {
        return None;
    }

    // Prune dead-end branches (degree-1 vertices other than start/target) so unrelated consumer
    // branches in `allowed_links` are excluded while preserving all parallel/redundant paths.
    let mut degree: BTreeMap<SegVertex<'a>, usize> =
        adj.iter().map(|(&v, edges)| (v, edges.len())).collect();
    let mut removed_vertices: BTreeSet<SegVertex<'a>> = BTreeSet::new();
    let mut removed_links: BTreeSet<&'a str> = BTreeSet::new();
    let mut leaves: VecDeque<SegVertex<'a>> = degree
        .iter()
        .filter(|&(&v, &d)| v != start && v != target && d <= 1)
        .map(|(&v, _)| v)
        .collect();
    while let Some(leaf) = leaves.pop_front() {
        if !removed_vertices.insert(leaf) {
            continue;
        }
        if let Some(edges) = adj.get(&leaf) {
            for &(nbr, link_id) in edges {
                if removed_links.insert(link_id) {
                    if let Some(d) = degree.get_mut(&nbr) {
                        *d = d.saturating_sub(1);
                        if nbr != start && nbr != target && *d <= 1 && !removed_vertices.contains(&nbr)
                        {
                            leaves.push_back(nbr);
                        }
                    }
                }
            }
        }
    }

    // Collect edges in the remaining connected component containing both `start` and `target`.
    let mut visited: BTreeSet<SegVertex<'_>> = BTreeSet::new();
    let mut queue: VecDeque<SegVertex<'_>> = VecDeque::new();
    let mut component_links: BTreeSet<&'a str> = BTreeSet::new();
    visited.insert(start);
    queue.push_back(start);
    while let Some(curr) = queue.pop_front() {
        if let Some(edges) = adj.get(&curr) {
            for &(nbr, link_id) in edges {
                if removed_links.contains(link_id) || removed_vertices.contains(&nbr) {
                    continue;
                }
                component_links.insert(link_id);
                if visited.insert(nbr) {
                    queue.push_back(nbr);
                }
            }
        }
    }
    if visited.contains(&target) {
        Some(component_links)
    } else {
        None
    }
}
