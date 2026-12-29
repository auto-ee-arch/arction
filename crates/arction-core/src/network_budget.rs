mod frames;
mod packing;
mod sockets;
pub(crate) use packing::PackingCompletenessIndex;
pub(crate) use sockets::{segment_vertices, SegVertex, SocketTopologyContext};
use crate::budget_common::{
    resolve_utilization_breach, resolve_zero_capacity_breach, severity_to_status, BudgetThresholds,
};
use crate::problems::{
    BandwidthUtilization, CheckStatus, NetworkBudgetReport, Problem, ResolvedInterfaceRoute,
    RouteKind, Severity, UnpackedInterface,
};
use crate::model::{
    EthernetQueue, Interface, InterfaceKind, InterfaceRoute, Link, LoadedProject, PortNetworks,
    Sourced,
};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

#[derive(Debug, Clone, Copy)]
struct BandwidthDemand {
    avg_mbps: f64,
    peak_mbps: f64,
}

#[derive(Debug, Default, Clone)]
struct BandwidthLoad {
    avg_mbps: f64,
    peak_mbps: f64,
    interfaces: BTreeSet<String>,
    frames: BTreeSet<String>,
    sockets: BTreeSet<String>,
    services: BTreeSet<String>,
    estimated: bool,
}

impl BandwidthLoad {
    fn add(&mut self, iface_id: &str, demand: BandwidthDemand) {
        self.avg_mbps += demand.avg_mbps;
        self.peak_mbps += demand.peak_mbps;
        self.interfaces.insert(iface_id.to_string());
    }

    pub(super) fn add_frame(&mut self, frame_id: &str, demand: BandwidthDemand) {
        if self.frames.insert(frame_id.to_string()) {
            self.avg_mbps += demand.avg_mbps;
            self.peak_mbps += demand.peak_mbps;
        }
    }

    pub(super) fn add_socket(&mut self, socket_unit: &str, demand: BandwidthDemand) {
        if self.sockets.insert(socket_unit.to_string()) {
            self.avg_mbps += demand.avg_mbps;
            self.peak_mbps += demand.peak_mbps;
        }
    }

    pub(super) fn add_service(
        &mut self,
        binding_id: &str,
        iface_id: &str,
        demand: BandwidthDemand,
    ) {
        if self.services.insert(binding_id.to_string()) {
            self.avg_mbps += demand.avg_mbps;
            self.peak_mbps += demand.peak_mbps;
            self.interfaces.insert(iface_id.to_string());
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum BandwidthResourceKind {
    Network,
    Link,
}

impl BandwidthResourceKind {
    fn label(self) -> &'static str {
        match self {
            Self::Network => "Network",
            Self::Link => "Link",
        }
    }

    fn warn_code(self) -> &'static str {
        match self {
            Self::Network => "network_budget_warning",
            Self::Link => "link_budget_warning",
        }
    }

    fn err_code(self) -> &'static str {
        match self {
            Self::Network => "network_budget_exceeded",
            Self::Link => "link_budget_exceeded",
        }
    }
}

struct ResourceSpec<'a> {
    kind: BandwidthResourceKind,
    id: &'a str,
    file: &'a str,
    line: Option<usize>,
    max_bandwidth_mbps: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Vertex<'a> {
    Node(&'a str),
    Network(&'a str),
}

impl std::fmt::Display for Vertex<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Vertex::Node(id) => write!(f, "Node '{id}'"),
            Vertex::Network(id) => write!(f, "Network '{id}'"),
        }
    }
}

#[derive(Debug, Clone)]
struct GraphEdge<'a> {
    link_id: &'a str,
    network_id: Option<&'a str>,
    from: Vertex<'a>,
    to: Vertex<'a>,
    /// Logical half-hop weight: 1 for Node<->Network attachment (so Node->Net->Node = 2),
    /// 2 for direct Node<->Node point-to-point Link (so 1 p2p hop == 1 shared-Network hop).
    weight: usize,
}

impl<'a> GraphEdge<'a> {
    fn other(&self, v: Vertex<'a>) -> Option<Vertex<'a>> {
        if self.from == v {
            Some(self.to)
        } else if self.to == v {
            Some(self.from)
        } else {
            None
        }
    }
}

struct TopologyGraph<'a> {
    node_ids: BTreeSet<&'a str>,
    network_ids: BTreeSet<&'a str>,
    link_ids: BTreeSet<&'a str>,
    edges: Vec<GraphEdge<'a>>,
    adj: BTreeMap<Vertex<'a>, Vec<usize>>,
    edge_by_link: BTreeMap<&'a str, usize>,
}

impl<'a> TopologyGraph<'a> {
    fn build(project: &'a LoadedProject) -> Self {
        let node_ids: BTreeSet<&str> = project.nodes.iter().map(|s| s.item.id.as_str()).collect();
        let network_ids: BTreeSet<&str> = project
            .networks
            .iter()
            .map(|s| s.item.id.as_str())
            .collect();
        let link_ids: BTreeSet<&str> = project.links.iter().map(|s| s.item.id.as_str()).collect();

        let port_networks = project.port_networks();
        let mut edges = Vec::new();
        let mut adj: BTreeMap<Vertex<'a>, Vec<usize>> = BTreeMap::new();
        let mut edge_by_link: BTreeMap<&'a str, usize> = BTreeMap::new();

        for s in &project.links {
            let link = &s.item;
            if edge_by_link.contains_key(link.id.as_str()) {
                continue;
            }
            if !node_ids.contains(link.from_node.as_str()) {
                continue;
            }
            let edge = if let Some(to_node) = link.to_node.as_deref() {
                if !node_ids.contains(to_node) || to_node == link.from_node.as_str() {
                    continue;
                }
                let net_opt = port_networks
                    .effective(link)
                    .filter(|n| network_ids.contains(*n));
                GraphEdge {
                    link_id: link.id.as_str(),
                    network_id: net_opt,
                    from: Vertex::Node(link.from_node.as_str()),
                    to: Vertex::Node(to_node),
                    weight: 2,
                }
            } else if let Some(net) = link.network.as_deref() {
                if !network_ids.contains(net) {
                    continue;
                }
                GraphEdge {
                    link_id: link.id.as_str(),
                    network_id: None,
                    from: Vertex::Node(link.from_node.as_str()),
                    to: Vertex::Network(net),
                    weight: 1,
                }
            } else {
                continue;
            };

            let idx = edges.len();
            adj.entry(edge.from).or_default().push(idx);
            adj.entry(edge.to).or_default().push(idx);
            edge_by_link.insert(edge.link_id, idx);
            edges.push(edge);
        }

        Self {
            node_ids,
            network_ids,
            link_ids,
            edges,
            adj,
            edge_by_link,
        }
    }

    fn attachment_links(&self, node_id: &'a str, network_id: &'a str) -> Vec<usize> {
        let Some(indices) = self.adj.get(&Vertex::Node(node_id)) else {
            return Vec::new();
        };
        indices
            .iter()
            .copied()
            .filter(|&idx| {
                self.edges[idx].other(Vertex::Node(node_id)) == Some(Vertex::Network(network_id))
            })
            .collect()
    }

    fn resolve_unique_attachment(
        &self,
        route_id: &str,
        node_id: &'a str,
        network_id: &'a str,
        used_links: &mut BTreeSet<&'a str>,
        not_connected_msg: String,
    ) -> Result<(), String> {
        let attach = self.attachment_links(node_id, network_id);
        match attach.as_slice() {
            [edge_idx] => {
                let edge = &self.edges[*edge_idx];
                if !used_links.insert(edge.link_id) {
                    return Err(format!(
                        "explicit InterfaceRoute '{route_id}' repeats Link '{}' along its path",
                        edge.link_id
                    ));
                }
                Ok(())
            }
            [] => Err(not_connected_msg),
            _ => Err(format!(
                "Node '{node_id}' has multiple parallel Links to Network '{network_id}'; specify the Link explicitly in InterfaceRoute '{route_id}'"
            )),
        }
    }

    fn has_vlan_path(
        &self,
        from_node: &'a str,
        to_node: &'a str,
        wires: &BTreeMap<&str, WireVlans>,
        eth_links: &BTreeSet<&str>,
        link_network: impl Fn(&str) -> Option<&'a str>,
        (network, vlan_id): (Option<&str>, Option<u16>),
    ) -> bool {
        let on_network = |id: &str| {
            eth_links.contains(id) && network.is_none_or(|net| link_network(id) == Some(net))
        };
        if let Some(vid) = vlan_id {
            return !matches!(
                self.shortest_path(from_node, to_node, |id| {
                    on_network(id) && wires[id].permits(Some(vid))
                })
                .1,
                PathResult::Unreachable
            );
        }
        let candidates: BTreeSet<Option<u16>> = std::iter::once(None)
            .chain(
                wires
                    .iter()
                    .filter(|(id, _)| on_network(id))
                    .filter_map(|(_, w)| w.allowed.as_ref())
                    .flatten()
                    .copied()
                    .map(Some),
            )
            .collect();
        candidates.into_iter().any(|vid| {
            !matches!(
                self.shortest_path(from_node, to_node, |id| {
                    on_network(id) && wires[id].permits(vid)
                })
                .1,
                PathResult::Unreachable
            )
        })
    }

    fn shortest_path(
        &self,
        from_node: &'a str,
        to_node: &'a str,
        permits: impl Fn(&str) -> bool,
    ) -> (usize, PathResult<'a>) {
        let start = Vertex::Node(from_node);
        let goal = Vertex::Node(to_node);

        let mut dist: BTreeMap<Vertex<'a>, usize> = BTreeMap::new();
        let mut path_count: BTreeMap<Vertex<'a>, usize> = BTreeMap::new();
        let mut parent: BTreeMap<Vertex<'a>, (Vertex<'a>, usize)> = BTreeMap::new();
        let mut heap: BinaryHeap<Reverse<(usize, Vertex<'a>)>> = BinaryHeap::new();

        dist.insert(start, 0);
        path_count.insert(start, 1);
        heap.push(Reverse((0, start)));

        while let Some(Reverse((d, u))) = heap.pop() {
            if dist.get(&u).copied().unwrap_or(usize::MAX) != d {
                continue;
            }
            if let Some(&goal_dist) = dist.get(&goal) {
                if d >= goal_dist {
                    continue;
                }
            }
            let count_u = path_count[&u];
            if let Some(edge_indices) = self.adj.get(&u) {
                for &edge_idx in edge_indices {
                    let edge = &self.edges[edge_idx];
                    if !permits(edge.link_id) {
                        continue;
                    }
                    let Some(v) = edge.other(u) else {
                        continue;
                    };
                    let next_d = d + edge.weight;
                    match dist.get(&v) {
                        None => {
                            dist.insert(v, next_d);
                            path_count.insert(v, count_u);
                            parent.insert(v, (u, edge_idx));
                            heap.push(Reverse((next_d, v)));
                        }
                        Some(&existing_d) if next_d < existing_d => {
                            dist.insert(v, next_d);
                            path_count.insert(v, count_u);
                            parent.insert(v, (u, edge_idx));
                            heap.push(Reverse((next_d, v)));
                        }
                        Some(&existing_d) if existing_d == next_d => {
                            let entry = path_count.entry(v).or_insert(0);
                            *entry = (*entry + count_u).min(2);
                        }
                        Some(_) => {}
                    }
                }
            }
        }

        let path = match path_count.get(&goal).copied().unwrap_or(0) {
            0 => PathResult::Unreachable,
            1 => {
                let mut networks = BTreeSet::new();
                let mut links = BTreeSet::new();
                let mut cur = goal;
                while cur != start {
                    let (prev, edge_idx) = parent[&cur];
                    let edge = &self.edges[edge_idx];
                    links.insert(edge.link_id);
                    if let Some(net) = edge.network_id {
                        networks.insert(net);
                    }
                    if let Vertex::Network(net) = cur {
                        networks.insert(net);
                    }
                    if let Vertex::Network(net) = prev {
                        networks.insert(net);
                    }
                    cur = prev;
                }
                PathResult::Unique { networks, links }
            }
            _ => PathResult::Ambiguous,
        };
        (dist.get(&goal).copied().unwrap_or_default(), path)
    }

    // One VID must work for all consumers, including the paths pinned by the user.
    fn vlan_paths(
        &self,
        start: &'a str,
        targets: &[&'a str],
        pinned: &BTreeSet<&str>,
        wires: &BTreeMap<&str, WireVlans>,
        declared: Option<u16>,
    ) -> (Vec<PathResult<'a>>, bool) {
        if targets.is_empty() {
            return (vec![], false);
        }
        let physical: Vec<_> = targets
            .iter()
            .map(|end| self.shortest_path(start, end, |_| true).1)
            .collect();
        let candidates = if let Some(vid) = declared {
            BTreeSet::from([Some(vid)])
        } else {
            // None covers paths that run entirely over unconstrained Links.
            std::iter::once(None)
                .chain(
                    wires
                        .values()
                        .filter_map(|w| w.allowed.as_ref())
                        .flatten()
                        .copied()
                        .map(Some),
                )
                .collect()
        };
        // A unique physical minimum that already works cannot be improved by filtering.
        if candidates.iter().any(|&vid| {
            let permits = |id: &&str| wires[id].permits(vid);
            pinned.iter().all(permits)
                && physical.iter().all(|path| match path {
                    PathResult::Unique { links, .. } => links.iter().all(permits),
                    PathResult::Unreachable => true,
                    PathResult::Ambiguous => false,
                })
        }) {
            return (physical, false);
        }
        let mut best = Vec::new();
        let mut best_cost = usize::MAX;
        for vid in candidates {
            let permits = |id: &str| wires[id].permits(vid);
            if !pinned.iter().all(|id| permits(id)) {
                continue;
            }
            let mut cost = 0;
            let mut paths = Vec::new();
            for (end, original) in targets.iter().zip(&physical) {
                let (distance, path) = self.shortest_path(start, end, permits);
                if matches!(path, PathResult::Unreachable)
                    && !matches!(original, PathResult::Unreachable)
                {
                    break;
                }
                cost += distance;
                paths.push(path);
            }
            if paths.len() != targets.len() {
                continue;
            }
            if cost < best_cost {
                best = paths;
                best_cost = cost;
            } else if cost == best_cost {
                for (prev, next) in best.iter_mut().zip(paths) {
                    if *prev != next {
                        *prev = PathResult::Ambiguous;
                    }
                }
            }
        }
        // Keep physical evidence for problems only. Never charge a rejected auto route.
        if best.is_empty() {
            (physical, true)
        } else {
            (best, false)
        }
    }

    fn validate_explicit_route(
        &self,
        sourced_route: &'a Sourced<InterfaceRoute>,
        iface_id: &str,
        producer_node: &'a str,
        remote_consumer_nodes: &BTreeSet<&'a str>,
    ) -> ExplicitRouteOutcome<'a> {
        let route = &sourced_route.item;
        if route.path.is_empty() {
            return ExplicitRouteOutcome::Invalid(format!(
                "explicit InterfaceRoute '{}' for Interface '{}' must declare at least one Network or Link hop",
                route.id, iface_id
            ));
        }

        for hop in &route.path {
            if !self.network_ids.contains(hop.as_str()) && !self.link_ids.contains(hop.as_str()) {
                return ExplicitRouteOutcome::SkippedDangling;
            }
        }

        let mut current = Vertex::Node(producer_node);
        let mut last_edge_network: Option<&'a str> = None;
        let mut used_networks: BTreeSet<&'a str> = BTreeSet::new();
        let mut used_links: BTreeSet<&'a str> = BTreeSet::new();
        let mut saw_any_link = false;

        for hop in &route.path {
            let hop_str = hop.as_str();
            if let Some(&link_id) = self.link_ids.get(hop_str) {
                saw_any_link = true;
                let Some(&edge_idx) = self.edge_by_link.get(link_id) else {
                    return ExplicitRouteOutcome::SkippedDangling;
                };
                if !used_links.insert(link_id) {
                    return ExplicitRouteOutcome::Invalid(format!(
                        "explicit InterfaceRoute '{}' repeats Link '{}' along its path",
                        route.id, link_id
                    ));
                }
                let edge = &self.edges[edge_idx];
                let Some(next) = edge.other(current) else {
                    return ExplicitRouteOutcome::Invalid(format!(
                        "hop Link '{}' in InterfaceRoute '{}' is not connected to {}",
                        link_id, route.id, current
                    ));
                };
                if let Some(net) = edge.network_id {
                    used_networks.insert(net);
                }
                if let Vertex::Network(net) = next {
                    used_networks.insert(net);
                }
                last_edge_network = edge.network_id;
                current = next;
            } else if let Some(&net_id) = self.network_ids.get(hop_str) {
                match current {
                    Vertex::Network(cur_net) if cur_net == net_id => {
                        used_networks.insert(net_id);
                    }
                    Vertex::Node(_) if last_edge_network == Some(net_id) => {
                        // Confirms the Network declared on the immediately preceding p2p Link.
                        used_networks.insert(net_id);
                        last_edge_network = None;
                    }
                    Vertex::Node(cur_node) => {
                        if let Err(msg) = self.resolve_unique_attachment(
                            &route.id,
                            cur_node,
                            net_id,
                            &mut used_links,
                            format!(
                                "hop Network '{}' in InterfaceRoute '{}' is not directly connected to Node '{}'",
                                net_id, route.id, cur_node
                            ),
                        ) {
                            return ExplicitRouteOutcome::Invalid(msg);
                        }
                        used_networks.insert(net_id);
                        last_edge_network = None;
                        current = Vertex::Network(net_id);
                    }
                    Vertex::Network(cur_net) => {
                        return ExplicitRouteOutcome::Invalid(format!(
                            "hop Network '{}' in InterfaceRoute '{}' is not directly connected to Network '{}' without gateway Links",
                            net_id, route.id, cur_net
                        ));
                    }
                }
            }
        }

        let dest_nodes = match current {
            Vertex::Node(node_id) => {
                if !remote_consumer_nodes.contains(node_id) {
                    return ExplicitRouteOutcome::Invalid(format!(
                        "InterfaceRoute '{}' ends at Node '{}' which is not a remote consumer Node of Interface '{}'",
                        route.id, node_id, iface_id
                    ));
                }
                vec![node_id]
            }
            Vertex::Network(net_id) if !saw_any_link => {
                let mut targets = Vec::with_capacity(remote_consumer_nodes.len());
                for &target_node in remote_consumer_nodes {
                    if let Err(msg) = self.resolve_unique_attachment(
                        &route.id,
                        target_node,
                        net_id,
                        &mut used_links,
                        format!(
                            "InterfaceRoute '{}' ends at Network '{}' which is not connected to consumer Node '{}'",
                            route.id, net_id, target_node
                        ),
                    ) {
                        return ExplicitRouteOutcome::Invalid(msg);
                    }
                    targets.push(target_node);
                }
                targets
            }
            Vertex::Network(net_id) => {
                return ExplicitRouteOutcome::Invalid(format!(
                    "InterfaceRoute '{}' ends at Network '{}' instead of reaching a consumer Node",
                    route.id, net_id
                ));
            }
        };

        ExplicitRouteOutcome::Valid {
            dest_nodes,
            networks: used_networks,
            links: used_links,
        }
    }
}

#[derive(PartialEq, Eq)]
enum PathResult<'a> {
    Unique {
        networks: BTreeSet<&'a str>,
        links: BTreeSet<&'a str>,
    },
    Ambiguous,
    Unreachable,
}

enum ExplicitRouteOutcome<'a> {
    Valid {
        dest_nodes: Vec<&'a str>,
        networks: BTreeSet<&'a str>,
        links: BTreeSet<&'a str>,
    },
    Invalid(String),
    SkippedDangling,
}

pub struct NetworkBudgetOutput {
    pub report: NetworkBudgetReport,
    pub problems: Vec<Problem>,
    pub unpacked_interfaces: Option<Vec<UnpackedInterface>>,
}

fn check_ethernet(
    iface: &Sourced<Interface>,
    vlan_id: Option<u16>,
    permits_vlan: impl FnOnce(u16) -> bool,
    queues: &[EthernetQueue],
    kind: &str,
    id: &str,
    problems: &mut Vec<Problem>,
) {
    let mut fail = |code: &str, problem: String| {
        problems.push(Problem {
            code: code.into(),
            severity: Severity::Error,
            message: format!(
                "Interface '{}' {problem} on Ethernet {kind} '{id}'",
                iface.item.id
            ),
            file: Some(iface.file.clone()),
            line: iface.span.map(|s| s.start_line),
            entity_id: Some(iface.item.id.clone()),
        })
    };
    let iface = &iface.item;
    if let Some(vlan) = vlan_id {
        if !permits_vlan(vlan) {
            fail("undeclared_vlan", format!("uses undeclared VLAN {vlan}"));
            return;
        }
    }
    if let Some(priority) = iface.priority {
        if !queues.is_empty()
            && !queues
                .iter()
                .any(|q| q.id == priority && q.vlan_id.is_none_or(|v| vlan_id == Some(v)))
        {
            fail(
                "undeclared_queue",
                format!(
                    "has no matching queue for priority {priority} and VLAN {}",
                    vlan_id.map_or("untagged".into(), |v| v.to_string())
                ),
            );
        }
    }
}

#[derive(Default)]
struct WireVlans {
    // None leaves the wire unconstrained. An empty set blocks every VID.
    allowed: Option<BTreeSet<u16>>,
    mismatches: BTreeMap<u16, String>,
    empty_catalog: bool,
}

impl WireVlans {
    fn permits(&self, vid: Option<u16>) -> bool {
        match vid {
            None => self.allowed.is_none(),
            Some(id) => {
                !self.empty_catalog
                    && self.allowed.as_ref().is_none_or(|ids| ids.contains(&id))
                    && !self.mismatches.contains_key(&id)
            }
        }
    }

    fn restrict(&mut self, ids: impl Iterator<Item = u16>) {
        let ids: BTreeSet<_> = ids.collect();
        if let Some(current) = &mut self.allowed {
            current.retain(|v| ids.contains(v));
        } else {
            self.allowed = Some(ids);
        }
    }
}

fn resolve_vlan(
    iface: &Sourced<Interface>,
    wires: &BTreeMap<&str, WireVlans>,
    links: &BTreeSet<&str>,
    problems: &mut Vec<Problem>,
) -> Option<u16> {
    let declared = iface.item.vlan_id;
    let mut report = |code: &str, severity, problem: String| {
        problems.push(Problem {
            code: code.into(),
            severity,
            message: format!("Interface '{}' {problem}", iface.item.id),
            file: Some(iface.file.clone()),
            line: iface.span.map(|s| s.start_line),
            entity_id: Some(iface.item.id.clone()),
        })
    };
    let mut common = WireVlans::default();
    for id in links {
        let wire = &wires[id];
        if let Some(ids) = &wire.allowed {
            common.restrict(ids.iter().copied());
        }
        common.empty_catalog |= wire.empty_catalog;
    }
    let mut usable = common.allowed.unwrap_or_default();
    if common.empty_catalog {
        usable.clear();
    }
    let disjoint = usable.is_empty();
    for id in links {
        usable.retain(|vid| wires[id].permits(Some(*vid)));
    }
    if declared.is_some() || usable.is_empty() {
        for id in links {
            let wire = &wires[id];
            for (vid, ends) in &wire.mismatches {
                let relevant = match declared {
                    Some(v) => v == *vid,
                    None => wire.allowed.as_ref().is_some_and(|ids| ids.contains(vid)),
                };
                if relevant {
                    report(
                        "vlan_tag_mismatch",
                        Severity::Error,
                        format!("has incompatible VLAN {vid} tagging across Link '{id}' ({ends})"),
                    );
                }
            }
        }
    }
    // Declared VIDs receive per-resource problems from check_ethernet.
    if declared.is_some() {
        return declared;
    }
    if disjoint && links.iter().any(|id| wires[id].allowed.is_some()) {
        let details = links
            .iter()
            .filter_map(|id| {
                let wire = &wires[id];
                if wire.empty_catalog {
                    return Some(format!("{id} (empty VLAN catalog)"));
                }
                wire.allowed.as_ref().map(|ids| format!("{id} {ids:?}"))
            })
            .collect::<Vec<_>>()
            .join(", ");
        report(
            "vlan_unreachable",
            Severity::Error,
            format!("has no common VLAN across Links {details}"),
        );
    }
    if usable.len() > 1 {
        report(
            "ambiguous_vlan",
            Severity::Warning,
            format!("can use multiple VLANs {usable:?}. Specify vlan_id."),
        );
        return None;
    }
    usable.first().copied()
}

fn build_fn_to_node<'a>(
    project: &'a LoadedProject,
    node_ids: &BTreeSet<&'a str>,
) -> BTreeMap<&'a str, &'a str> {
    let function_ids: BTreeSet<&str> = project
        .functions
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();
    let mut fn_to_node: BTreeMap<&str, &str> = BTreeMap::new();
    for s in &project.function_allocations {
        let alloc = &s.item;
        if function_ids.contains(alloc.function.as_str())
            && node_ids.contains(alloc.node.as_str())
        {
            fn_to_node
                .entry(alloc.function.as_str())
                .or_insert(alloc.node.as_str());
        }
    }
    fn_to_node
}

pub(crate) fn classify_ethernet_links<'a, V>(
    project: &'a LoadedProject,
    eth_networks: &BTreeMap<&'a str, V>,
    links: &BTreeMap<&'a str, &'a Link>,
    bindings: &PortNetworks<'a>,
) -> BTreeSet<&'a str> {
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
    let mut eth_links = BTreeSet::new();
    for (&id, link) in links {
        let is_eth_link = match bindings.effective(link) {
            Some(net_id) => eth_networks.contains_key(net_id),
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
    eth_links
}

pub fn evaluate_network_budget(project: &LoadedProject) -> NetworkBudgetOutput {
    let mut problems = Vec::new();
    let (warning_pct, error_pct) = project.manifest.budgets.network_thresholds();

    let graph = TopologyGraph::build(project);
    let eth_networks: BTreeMap<_, _> = project
        .networks
        .iter()
        .map(|n| &n.item)
        .filter(|n| n.is_ethernet())
        .map(|n| (n.id.as_str(), n.ethernet.as_ref()))
        .collect();
    let links: BTreeMap<_, _> = project
        .links
        .iter()
        .map(|l| (l.item.id.as_str(), &l.item))
        .collect();
    let ports: BTreeMap<_, _> = project
        .nodes
        .iter()
        .flat_map(|node| {
            node.item
                .ports
                .iter()
                .filter_map(move |p| p.ethernet.as_ref().map(|eth| ((&node.item.id, &p.id), eth)))
        })
        .collect();
    let bindings = project.port_networks();
    let eth_links = classify_ethernet_links(project, &eth_networks, &links, &bindings);
    let mut wires = BTreeMap::new();
    for (&id, link) in &links {
        let eff_net = bindings.effective(link);
        let mut wire = WireVlans::default();
        if let Some(net) = eff_net.and_then(|id| eth_networks.get(id)) {
            if let Some(eth) = net.filter(|eth| !eth.vlans.is_empty()) {
                wire.restrict(eth.vlans.iter().map(|v| v.id));
            } else {
                wire.empty_catalog = true;
            }
        }
        if let Some(ids) = link
            .ethernet
            .as_ref()
            .and_then(|eth| eth.allowed_vlans.as_ref())
        {
            wire.restrict(ids.iter().copied());
        }
        let from = link.from_port.as_ref().map(|p| (&link.from_node, p));
        let to = link.to_node.as_ref().zip(link.to_port.as_ref());
        let endpoint = |key| ports.get(&key).map(|p| (key, *p));
        let from = from.and_then(endpoint);
        let to = to.and_then(endpoint);
        for (_, port) in [from, to].into_iter().flatten() {
            if port.pvid.is_some() || !port.tagged_vlans.is_empty() {
                wire.restrict(
                    port.pvid
                        .into_iter()
                        .chain(port.tagged_vlans.iter().copied()),
                );
            }
        }
        if let (Some(a), Some(b)) = (from, to) {
            for (((n, p), native), ((m, q), tagged)) in [(a, b), (b, a)] {
                if let Some(vid) = native.pvid.filter(|vid| tagged.tagged_vlans.contains(vid)) {
                    wire.mismatches
                        .insert(vid, format!("{n}.{p} untagged, {m}.{q} tagged"));
                }
            }
        }
        wires.insert(id, wire);
    }
    let fn_to_node = build_fn_to_node(project, &graph.node_ids);

    let mut routes_by_interface: BTreeMap<&str, Vec<&Sourced<InterfaceRoute>>> = BTreeMap::new();
    for route in &project.interface_routes {
        routes_by_interface
            .entry(route.item.interface.as_str())
            .or_default()
            .push(route);
    }

    let mut interface_demands: BTreeMap<&str, BandwidthDemand> = BTreeMap::new();
    let mut seen_demand_ifaces: BTreeSet<&str> = BTreeSet::new();
    for iface in &project.interfaces {
        if !seen_demand_ifaces.insert(iface.item.id.as_str()) {
            continue;
        }
        if let Some(demand) =
            compute_interface_demand(iface, project.manifest.schema_version, &mut problems)
        {
            interface_demands.insert(iface.item.id.as_str(), demand);
        }
    }

    let packing = frames::Packing::new(project);
    let socket_packing = sockets::SocketPacking::new(project, &interface_demands, &mut problems);
    let mut service_bindings_by_iface: BTreeMap<&str, &str> = BTreeMap::new();
    if project.manifest.supports_v2_packing() {
        for sb in &project.service_bindings {
            service_bindings_by_iface
                .entry(sb.item.interface.as_str())
                .or_insert(sb.item.id.as_str());
        }
    }
    let mut network_loads: BTreeMap<String, BandwidthLoad> = BTreeMap::new();
    for s in &project.networks {
        network_loads.entry(s.item.id.clone()).or_default();
    }
    let mut link_loads: BTreeMap<String, BandwidthLoad> = BTreeMap::new();
    for s in &project.links {
        link_loads.entry(s.item.id.clone()).or_default();
    }

    let mut routes: BTreeMap<String, ResolvedInterfaceRoute> = BTreeMap::new();
    let mut seen_interfaces: BTreeSet<&str> = BTreeSet::new();

    for iface in &project.interfaces {
        if !seen_interfaces.insert(iface.item.id.as_str()) {
            continue;
        }
        let Some(&demand) = interface_demands.get(iface.item.id.as_str()) else {
            continue;
        };

        let producer_id = iface.item.producer_id();
        let producer_node = producer_id.and_then(|p| fn_to_node.get(p).copied());
        let explicit_routes = routes_by_interface
            .get(iface.item.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let mut traversed_networks: BTreeSet<&str> = BTreeSet::new();
        let mut traversed_links: BTreeSet<&str> = BTreeSet::new();

        let mut pinned = None;
        let kind = match producer_node {
            None => {
                for route in explicit_routes {
                    let message = match producer_id {
                        Some(pid) => format!(
                            "InterfaceRoute '{}' targets Interface '{}' whose producer LogicalFunction '{}' is not allocated to any Node",
                            route.item.id, iface.item.id, pid
                        ),
                        None => format!(
                            "InterfaceRoute '{}' targets Interface '{}' which declares no producer LogicalFunction",
                            route.item.id, iface.item.id
                        ),
                    };
                    problems.push(Problem {
                        code: "invalid_interface_route".to_string(),
                        severity: Severity::Error,
                        message,
                        file: Some(route.file.clone()),
                        line: route.span.map(|sp| sp.start_line),
                        entity_id: Some(route.item.id.clone()),
                    });
                }
                RouteKind::Unrouted
            }
            Some(p_node) => {
                let mut saw_intra = false;
                let mut remote_consumer_nodes: BTreeSet<&str> = BTreeSet::new();
                for consumer_fn in &iface.item.consumers {
                    let Some(&c_node) = fn_to_node.get(consumer_fn.as_str()) else {
                        continue;
                    };
                    if c_node == p_node {
                        saw_intra = true;
                    } else {
                        remote_consumer_nodes.insert(c_node);
                    }
                }

                if remote_consumer_nodes.is_empty() {
                    for route in explicit_routes {
                        problems.push(Problem {
                            code: "invalid_interface_route".to_string(),
                            severity: Severity::Error,
                            message: if saw_intra {
                                format!(
                                    "InterfaceRoute '{}' targets intra-Node Interface '{}' on Node '{}', which incurs zero external network load",
                                    route.item.id, iface.item.id, p_node
                                )
                            } else {
                                format!(
                                    "InterfaceRoute '{}' targets Interface '{}' which has no allocated remote consumer Nodes",
                                    route.item.id, iface.item.id
                                )
                            },
                            file: Some(route.file.clone()),
                            line: route.span.map(|sp| sp.start_line),
                            entity_id: Some(route.item.id.clone()),
                        });
                    }
                    if saw_intra {
                        RouteKind::IntraNode
                    } else {
                        RouteKind::Unrouted
                    }
                } else {
                    let mut saw_explicit = false;
                    let mut saw_inferred = false;
                    let mut explicit_failed = false;
                    let mut explicit_covered: BTreeSet<&str> = BTreeSet::new();

                    for route in explicit_routes {
                        match graph.validate_explicit_route(
                            route,
                            &iface.item.id,
                            p_node,
                            &remote_consumer_nodes,
                        ) {
                            ExplicitRouteOutcome::SkippedDangling => {
                                explicit_failed = true;
                            }
                            ExplicitRouteOutcome::Invalid(message) => {
                                explicit_failed = true;
                                problems.push(Problem {
                                    code: "invalid_interface_route".to_string(),
                                    severity: Severity::Error,
                                    message,
                                    file: Some(route.file.clone()),
                                    line: route.span.map(|sp| sp.start_line),
                                    entity_id: Some(route.item.id.clone()),
                                });
                            }
                            ExplicitRouteOutcome::Valid {
                                dest_nodes,
                                networks,
                                links,
                            } => {
                                let mut dup = false;
                                for dest_node in &dest_nodes {
                                    if !explicit_covered.insert(*dest_node) {
                                        dup = true;
                                        explicit_failed = true;
                                        problems.push(Problem {
                                            code: "invalid_interface_route".to_string(),
                                            severity: Severity::Error,
                                            message: format!(
                                                "duplicate InterfaceRoute '{}' for Interface '{}' to consumer Node '{}'",
                                                route.item.id, iface.item.id, dest_node
                                            ),
                                            file: Some(route.file.clone()),
                                            line: route.span.map(|sp| sp.start_line),
                                            entity_id: Some(route.item.id.clone()),
                                        });
                                    }
                                }
                                if !dup {
                                    traversed_networks.extend(networks);
                                    traversed_links.extend(links);
                                    saw_explicit = true;
                                }
                            }
                        }
                    }

                    if !explicit_failed {
                        let targets: Vec<_> = remote_consumer_nodes
                            .difference(&explicit_covered)
                            .copied()
                            .collect();
                        let (paths, blocked) = graph.vlan_paths(
                            p_node,
                            &targets,
                            &traversed_links,
                            &wires,
                            iface.item.vlan_id,
                        );
                        if blocked {
                            pinned = Some((traversed_networks.clone(), traversed_links.clone()));
                        }
                        for (c_node, path) in targets.into_iter().zip(paths) {
                            match path {
                                PathResult::Unique { networks, links } => {
                                    traversed_networks.extend(networks);
                                    traversed_links.extend(links);
                                    saw_inferred = !blocked;
                                }
                                PathResult::Ambiguous if blocked => {
                                    problems.push(Problem {
                                        code: "vlan_unreachable".into(),
                                        severity: Severity::Error,
                                        message: format!("Interface '{}' has no VLAN-compatible path from '{p_node}' to '{c_node}'", iface.item.id),
                                        file: Some(iface.file.clone()),
                                        line: iface.span.map(|s| s.start_line),
                                        entity_id: Some(iface.item.id.clone()),
                                    });
                                }
                                PathResult::Ambiguous => {
                                    problems.push(Problem {
                                        code: "ambiguous_network_path".to_string(),
                                        severity: Severity::Error,
                                        message: format!(
                                            "Interface '{}' from Node '{}' to Node '{}' has multiple equal shortest paths; declare an explicit 'path' in Allocations",
                                            iface.item.id, p_node, c_node
                                        ),
                                        file: Some(iface.file.clone()),
                                        line: iface.span.map(|sp| sp.start_line),
                                        entity_id: Some(iface.item.id.clone()),
                                    });
                                }
                                PathResult::Unreachable => {
                                    problems.push(Problem {
                                        code: "unreachable_network_path".to_string(),
                                        severity: Severity::Error,
                                        message: format!(
                                            "Interface '{}' has no network path between producer Node '{}' and consumer Node '{}'",
                                            iface.item.id, p_node, c_node
                                        ),
                                        file: Some(iface.file.clone()),
                                        line: iface.span.map(|sp| sp.start_line),
                                        entity_id: Some(iface.item.id.clone()),
                                    });
                                }
                            }
                        }
                    }

                    if saw_explicit {
                        RouteKind::Explicit
                    } else if saw_inferred {
                        RouteKind::Inferred
                    } else {
                        RouteKind::Unrouted
                    }
                }
            }
        };

        let vlan_id = resolve_vlan(iface, &wires, &traversed_links, &mut problems);
        for net_id in &traversed_networks {
            if let Some(eth) = eth_networks.get(net_id) {
                check_ethernet(
                    iface,
                    vlan_id,
                    |vid| eth.is_some_and(|e| e.vlans.iter().any(|v| v.id == vid)),
                    eth.map_or(&[][..], |e| &e.queues),
                    "Network",
                    net_id,
                    &mut problems,
                );
            }
        }
        for link_id in &traversed_links {
            if let Some(link) = links.get(link_id) {
                if let Some(eth) = &link.ethernet {
                    check_ethernet(
                        iface,
                        vlan_id,
                        |vid| {
                            eth.allowed_vlans
                                .as_ref()
                                .is_none_or(|ids| ids.contains(&vid))
                        },
                        &eth.queues,
                        "Link",
                        link_id,
                        &mut problems,
                    );
                }
                for (node, port) in [
                    (Some(&link.from_node), link.from_port.as_ref()),
                    (link.to_node.as_ref(), link.to_port.as_ref()),
                ] {
                    if let Some((node, port)) = node.zip(port) {
                        if let Some(eth) = ports.get(&(node, port)) {
                            check_ethernet(
                                iface,
                                vlan_id,
                                |vid| {
                                    (eth.pvid.is_none() && eth.tagged_vlans.is_empty())
                                        || eth.pvid == Some(vid)
                                        || eth.tagged_vlans.contains(&vid)
                                },
                                &eth.queues,
                                "Port",
                                &format!("{node}.{port}"),
                                &mut problems,
                            );
                        }
                    }
                }
            }
        }
        if let Some((nets, links)) = pinned {
            traversed_networks = nets;
            traversed_links = links;
        }
        let socket_topo = sockets::SocketTopologyContext {
            links: &links,
            bindings: &bindings,
            eth_links: &eth_links,
        };
        let socket_plan = socket_packing.plan_interface(
            &iface.item.id,
            vlan_id,
            &traversed_links,
            &traversed_networks,
            &socket_topo,
        );
        let bound_service_id = (iface.item.kind == InterfaceKind::Service)
            .then(|| service_bindings_by_iface.get(iface.item.id.as_str()).copied())
            .flatten();
        for net_id in &traversed_networks {
            if let Some(load) = network_loads.get_mut(*net_id) {
                if eth_networks.contains_key(net_id) {
                    if let Some(sb_id) = bound_service_id {
                        load.add_service(sb_id, &iface.item.id, demand);
                    } else {
                        socket_packing.charge_resource(
                            load,
                            net_id,
                            &iface.item.id,
                            demand,
                            &socket_plan.network_entries,
                        );
                    }
                } else {
                    packing.charge(load, net_id, &iface.item.id, demand);
                }
            }
        }
        for link_id in &traversed_links {
            if let Some(load) = link_loads.get_mut(*link_id) {
                match bindings.effective(links[link_id]) {
                    Some(net) if !eth_networks.contains_key(net) => {
                        packing.charge(load, net, &iface.item.id, demand);
                    }
                    _ => {
                        if let Some(sb_id) = bound_service_id {
                            load.add_service(sb_id, &iface.item.id, demand);
                        } else {
                            socket_packing.charge_resource(
                                load,
                                link_id,
                                &iface.item.id,
                                demand,
                                &socket_plan.link_entries,
                            );
                        }
                    }
                }
            }
        }

        routes.insert(
            iface.item.id.clone(),
            ResolvedInterfaceRoute {
                vlan_id,
                interface_id: iface.item.id.clone(),
                avg_mbps: demand.avg_mbps,
                peak_mbps: demand.peak_mbps,
                kind,
                traversed_networks: traversed_networks.into_iter().map(str::to_string).collect(),
                traversed_links: traversed_links.into_iter().map(str::to_string).collect(),
            },
        );
    }

    packing.charge_network_frames(&mut network_loads);
    frames::check_gateway_segments(project, &routes, &mut problems);
    let socket_topo = sockets::SocketTopologyContext {
        links: &links,
        bindings: &bindings,
        eth_links: &eth_links,
    };
    let unpacked_interfaces = project.manifest.supports_v2_packing().then(|| {
        let unpacked =
            packing::compute_unpacked_interfaces(project, &routes, &fn_to_node, &socket_topo);
        if let Some(severity) =
            crate::validator::rule_severity(project, "unpacked_interface", Severity::Error)
        {
            let iface_sites: BTreeMap<&str, (&str, Option<usize>)> = project
                .interfaces
                .iter()
                .map(|s| {
                    (
                        s.item.id.as_str(),
                        (s.file.as_str(), s.span.map(|sp| sp.start_line)),
                    )
                })
                .collect();
            for item in &unpacked {
                let (file, line) = iface_sites
                    .get(item.interface_id.as_str())
                    .copied()
                    .unwrap_or(("", None));
                problems.push(Problem {
                    code: "unpacked_interface".into(),
                    severity,
                    message: format!(
                        "Interface '{}' is not fully packed: {}",
                        item.interface_id,
                        item.reasons.join("; ")
                    ),
                    file: (!file.is_empty()).then(|| file.to_string()),
                    line,
                    entity_id: Some(item.interface_id.clone()),
                });
            }
        }
        unpacked
    });
    if project.manifest.supports_v2_packing()
        && (!project.socket_connections.is_empty() || !project.service_bindings.is_empty())
    {
        let subjects = crate::addressing::all_addressing_subjects(project);
        crate::addressing::validate_routes(
            project,
            &subjects,
            &routes,
            |from, to, net, vid| {
                graph.has_vlan_path(
                    from,
                    to,
                    &wires,
                    &eth_links,
                    |link_id| links.get(link_id).and_then(|l| bindings.effective(l)),
                    (net, vid),
                )
            },
            &mut problems,
        );
    }
    let thresholds = BudgetThresholds::valid(warning_pct, error_pct);

    let mut networks = BTreeMap::new();
    for s in &project.networks {
        let id = &s.item.id;
        if networks.contains_key(id) {
            continue;
        }
        let load = network_loads.get(id).cloned().unwrap_or_default();
        if load.estimated
            && (!load.frames.is_empty() || !load.sockets.is_empty() || !load.services.is_empty())
        {
            if let Some(severity) =
                crate::validator::rule_severity(project, "partially_packed", Severity::Warning)
            {
                problems.push(Problem {
                    code: "partially_packed".into(),
                    severity,
                    entity_id: Some(id.clone()),
                    file: Some(s.file.clone()),
                    line: s.span.map(|sp| sp.start_line),
                    message: format!(
                        "Network {id} mixes packed load and estimated Interface bandwidth"
                    ),
                });
            }
        }
        let spec = ResourceSpec {
            kind: BandwidthResourceKind::Network,
            id,
            file: &s.file,
            line: s.span.map(|sp| sp.start_line),
            max_bandwidth_mbps: s.item.capacity_mbps(),
        };
        let util = build_and_check_utilization(project, &spec, load, thresholds, &mut problems);
        networks.insert(id.clone(), util);
    }

    let mut links = BTreeMap::new();
    for s in &project.links {
        let id = &s.item.id;
        if links.contains_key(id) {
            continue;
        }
        let load = link_loads.get(id).cloned().unwrap_or_default();
        let spec = ResourceSpec {
            kind: BandwidthResourceKind::Link,
            id,
            file: &s.file,
            line: s.span.map(|sp| sp.start_line),
            max_bandwidth_mbps: s.item.max_bandwidth_mbps,
        };
        let util = build_and_check_utilization(project, &spec, load, thresholds, &mut problems);
        links.insert(id.clone(), util);
    }

    NetworkBudgetOutput {
        report: NetworkBudgetReport {
            warning_pct,
            error_pct,
            networks,
            links,
            routes,
        },
        problems,
        unpacked_interfaces,
    }
}

fn build_and_check_utilization(
    project: &LoadedProject,
    spec: &ResourceSpec<'_>,
    load: BandwidthLoad,
    thresholds: Option<BudgetThresholds>,
    problems: &mut Vec<Problem>,
) -> BandwidthUtilization {
    let avg_mbps = load.avg_mbps;
    let peak_mbps = load.peak_mbps;
    let (avg_utilization_pct, peak_utilization_pct) = match spec.max_bandwidth_mbps {
        Some(cap) if cap > 0.0 && cap.is_finite() => (
            Some((avg_mbps / cap) * 100.0),
            Some((peak_mbps / cap) * 100.0),
        ),
        Some(cap) if cap == 0.0 && avg_mbps == 0.0 && peak_mbps == 0.0 => (Some(0.0), Some(0.0)),
        _ => (None, None),
    };

    let mut status = CheckStatus::Ok;
    let kind_label = spec.kind.label();
    let id = spec.id;
    let warn_code = spec.kind.warn_code();
    let err_code = spec.kind.err_code();

    if let Some(thresholds) = thresholds {
        if let Some(cap) = spec.max_bandwidth_mbps {
            let unit = crate::bandwidth::BandwidthUnit::for_capacity(Some(cap));
            let avg = unit.measurement(avg_mbps);
            let peak = unit.number(peak_mbps);
            let limit = unit.measurement(cap);
            if cap == 0.0 && (avg_mbps > 0.0 || peak_mbps > 0.0) {
                if let Some((code, sev)) =
                    resolve_zero_capacity_breach(project, warn_code, err_code)
                {
                    status = severity_to_status(sev);
                    problems.push(Problem {
                        code: code.to_string(),
                        severity: sev,
                        message: format!(
                            "{kind_label} '{id}' carries load (avg {avg}, peak {peak} / {limit}) with zero capacity"
                        ),
                        file: Some(spec.file.to_string()),
                        line: spec.line,
                        entity_id: Some(id.to_string()),
                    });
                }
            } else if let (Some(avg_pct), Some(peak_pct)) =
                (avg_utilization_pct, peak_utilization_pct)
            {
                let max_pct = avg_pct.max(peak_pct);
                if let Some(breach) =
                    resolve_utilization_breach(project, max_pct, thresholds, warn_code, err_code)
                {
                    status = severity_to_status(breach.severity);
                    problems.push(Problem {
                        code: breach.code.to_string(),
                        severity: breach.severity,
                        message: format!(
                            "{kind_label} '{id}' bandwidth utilization (avg {avg} / {avg_pct:.1}%, peak {peak} / {limit} ({peak_pct:.1}%)) exceeds {} threshold {:.1}%",
                            breach.level_name, breach.limit_pct
                        ),
                        file: Some(spec.file.to_string()),
                        line: spec.line,
                        entity_id: Some(id.to_string()),
                    });
                }
            }
        }
    }

    BandwidthUtilization {
        id: id.to_string(),
        avg_mbps,
        peak_mbps,
        max_bandwidth_mbps: spec.max_bandwidth_mbps,
        avg_utilization_pct,
        peak_utilization_pct,
        status,
        interfaces: load.interfaces.into_iter().collect(),
    }
}

fn compute_interface_demand(
    sourced: &Sourced<Interface>,
    schema_version: u32,
    problems: &mut Vec<Problem>,
) -> Option<BandwidthDemand> {
    let iface = &sourced.item;
    let mut has_error = false;
    let push_invalid_bw = |problems: &mut Vec<Problem>, message: String| {
        problems.push(Problem {
            code: "invalid_interface_bandwidth".to_string(),
            severity: Severity::Error,
            message,
            file: Some(sourced.file.clone()),
            line: sourced.span.map(|sp| sp.start_line),
            entity_id: Some(iface.id.clone()),
        });
    };
    let explicit_bw = |bw: f64| {
        (bw.is_finite() && bw >= 0.0).then_some(BandwidthDemand {
            avg_mbps: bw,
            peak_mbps: bw,
        })
    };

    if let Some(overhead) = iface.overhead_factor {
        if overhead.is_finite() && (0.0..1.0).contains(&overhead) {
            push_invalid_bw(
                problems,
                format!(
                    "field 'overhead_factor' on Interface '{}' must be >= 1.0 (got {overhead})",
                    iface.id
                ),
            );
            has_error = true;
        } else if !overhead.is_finite() || overhead < 0.0 {
            has_error = true;
        }
    }

    if let (Some(avg), Some(peak)) = (iface.avg_mbps, iface.peak_mbps) {
        if avg.is_finite() && avg >= 0.0 && peak.is_finite() && peak >= 0.0 && peak < avg {
            push_invalid_bw(
                problems,
                format!(
                    "Interface '{}' has peak_mbps ({peak}) less than avg_mbps ({avg})",
                    iface.id
                ),
            );
            has_error = true;
        }
    }

    let has_payload_fields =
        iface.payload_bytes.is_some() || iface.rate_hz.is_some() || iface.overhead_factor.is_some();
    let has_avg_peak = iface.avg_mbps.is_some() || iface.peak_mbps.is_some();

    match iface.kind {
        InterfaceKind::Signal => {
            if has_avg_peak {
                if crate::model::supports_v2_packing(schema_version) {
                    if iface.avg_mbps.is_none() || iface.peak_mbps.is_none() {
                        push_invalid_bw(
                            problems,
                            format!(
                                "Signal Interface '{}' must specify both 'avg_mbps' and 'peak_mbps'",
                                iface.id
                            ),
                        );
                        has_error = true;
                    }
                    if iface.bandwidth_mbps.is_some() || has_payload_fields {
                        push_invalid_bw(
                            problems,
                            format!(
                                "Signal Interface '{}' cannot combine 'avg_mbps'/'peak_mbps' with 'bandwidth_mbps' or 'payload_bytes'/'rate_hz'/'overhead_factor'",
                                iface.id
                            ),
                        );
                        has_error = true;
                    }
                    return (!has_error).then(|| compute_avg_peak(iface)).flatten();
                }
                push_invalid_bw(
                    problems,
                    format!(
                        "Signal Interface '{}' cannot declare Service fields 'avg_mbps'/'peak_mbps'; use 'payload_bytes'+'rate_hz' or 'bandwidth_mbps'",
                        iface.id
                    ),
                );
                has_error = true;
            }
            if iface.bandwidth_mbps.is_some() && has_payload_fields {
                push_invalid_bw(
                    problems,
                    format!(
                        "Signal Interface '{}' cannot combine 'bandwidth_mbps' with 'payload_bytes'/'rate_hz'/'overhead_factor'",
                        iface.id
                    ),
                );
                has_error = true;
            }
            if let Some(bw) = iface.bandwidth_mbps {
                return (!has_error).then(|| explicit_bw(bw)).flatten();
            }
            match (iface.payload_bytes, iface.rate_hz) {
                (Some(bytes), Some(rate)) => {
                    if !rate.is_finite() || rate < 0.0 || has_error {
                        return None;
                    }
                    let overhead = iface.overhead_factor.unwrap_or(1.0);
                    let bw = (bytes as f64) * 8.0 * rate * overhead / 1_000_000.0;
                    Some(BandwidthDemand {
                        avg_mbps: bw,
                        peak_mbps: bw,
                    })
                }
                (Some(_), None) | (None, Some(_)) => {
                    push_invalid_bw(
                        problems,
                        format!(
                            "Signal Interface '{}' must specify both 'payload_bytes' and 'rate_hz' or an explicit 'bandwidth_mbps' field",
                            iface.id
                        ),
                    );
                    None
                }
                (None, None) => {
                    if iface.overhead_factor.is_some() {
                        push_invalid_bw(
                            problems,
                            format!(
                                "Signal Interface '{}' cannot specify 'overhead_factor' without both 'payload_bytes' and 'rate_hz'",
                                iface.id
                            ),
                        );
                        return None;
                    }
                    (!has_error).then_some(BandwidthDemand {
                        avg_mbps: 0.0,
                        peak_mbps: 0.0,
                    })
                }
            }
        }
        InterfaceKind::Service => {
            if has_payload_fields {
                push_invalid_bw(
                    problems,
                    format!(
                        "Service Interface '{}' cannot declare Signal fields 'payload_bytes'/'rate_hz'/'overhead_factor'; use 'avg_mbps'/'peak_mbps' or 'bandwidth_mbps'",
                        iface.id
                    ),
                );
                has_error = true;
            }
            if iface.bandwidth_mbps.is_some() && has_avg_peak {
                push_invalid_bw(
                    problems,
                    format!(
                        "Service Interface '{}' cannot combine 'bandwidth_mbps' with 'avg_mbps'/'peak_mbps'",
                        iface.id
                    ),
                );
                has_error = true;
            }
            if has_error {
                return None;
            }
            if has_avg_peak {
                return compute_avg_peak(iface);
            }
            if let Some(bw) = iface.bandwidth_mbps {
                return explicit_bw(bw);
            }
            Some(BandwidthDemand {
                avg_mbps: 0.0,
                peak_mbps: 0.0,
            })
        }
    }
}

pub(crate) fn service_interface_bandwidth(iface: &Interface) -> Option<(f64, f64)> {
    if let Some(bw) = iface.bandwidth_mbps {
        if !bw.is_finite() || bw < 0.0 {
            return None;
        }
        return Some((bw, bw));
    }
    let demand = compute_avg_peak(iface)?;
    Some((demand.avg_mbps, demand.peak_mbps))
}

fn compute_avg_peak(iface: &Interface) -> Option<BandwidthDemand> {
    match (iface.avg_mbps, iface.peak_mbps) {
        (Some(avg), Some(peak)) => {
            if !avg.is_finite() || avg < 0.0 || !peak.is_finite() || peak < 0.0 || peak < avg {
                return None;
            }
            Some(BandwidthDemand {
                avg_mbps: avg,
                peak_mbps: peak,
            })
        }
        (Some(avg), None) => {
            if !avg.is_finite() || avg < 0.0 {
                return None;
            }
            Some(BandwidthDemand {
                avg_mbps: avg,
                peak_mbps: avg,
            })
        }
        (None, Some(peak)) => {
            if !peak.is_finite() || peak < 0.0 {
                return None;
            }
            Some(BandwidthDemand {
                avg_mbps: 0.0,
                peak_mbps: peak,
            })
        }
        (None, None) => Some(BandwidthDemand {
            avg_mbps: 0.0,
            peak_mbps: 0.0,
        }),
    }
}
