mod frames;
mod packing;
mod sockets;
pub(crate) use packing::{PackingCompletenessIndex, SignalPackingIndex};
pub(crate) use sockets::{
    segment_links_between, segment_vertices, socket_covered_eth_links, SegVertex, SocketTopologyContext,
};
use crate::budget_common::{
    resolve_utilization_breach, resolve_zero_capacity_breach, severity_to_status, BudgetThresholds,
};
use crate::problems::{
    BandwidthUtilization, CheckStatus, NetworkBudgetReport, Problem, ResolvedInterfaceRoute,
    ResolvedTsnPath, RouteKind, Severity, UnpackedInterface,
};
use crate::model::{
    EthernetQueue, Interface, InterfaceKind, InterfaceRoute, Link, LoadedProject, PortNetworks,
    Sourced,
};
use crate::topology::{ExplicitHopWalk, ShortestEdges, TopologyGraph, Vertex};
use std::collections::{BTreeMap, BTreeSet};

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
        // A variable stream already covers its full rate, including any unmapped elements.
        if self.interfaces.insert(iface_id.to_string()) {
            self.avg_mbps += demand.avg_mbps;
            self.peak_mbps += demand.peak_mbps;
        }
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

struct BudgetTopology<'a>(TopologyGraph<'a>);

impl<'a> BudgetTopology<'a> {
    fn build(project: &'a LoadedProject) -> Self {
        Self(TopologyGraph::build(project))
    }

    fn tsn_path(
        &self,
        route_id: Option<&str>,
        member_index: usize,
        edges: &[usize],
    ) -> ResolvedTsnPath {
        ResolvedTsnPath {
            route_id: route_id.map(str::to_owned),
            member_index,
            links: edges
                .iter()
                .map(|&idx| self.0.edges[idx].link_id.to_owned())
                .collect(),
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
            eth_links.contains(id)
                && network.is_none_or(|net| link_network(id).is_none_or(|eff| eff == net))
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
        let (dist, edges_res) = self.0.shortest_path_edges(from_node, to_node, permits);
        let path = match edges_res {
            ShortestEdges::Unreachable => PathResult::Unreachable,
            ShortestEdges::Ambiguous => PathResult::Ambiguous,
            ShortestEdges::Unique(edge_indices) => {
                let mut networks = BTreeSet::new();
                let mut links = BTreeSet::new();
                for &edge_idx in &edge_indices {
                    let edge = &self.0.edges[edge_idx];
                    links.insert(edge.link_id);
                    if let Some(net) = edge.network_id {
                        networks.insert(net);
                    }
                    if let Vertex::Network(net) = edge.from {
                        networks.insert(net);
                    }
                    if let Vertex::Network(net) = edge.to {
                        networks.insert(net);
                    }
                }
                PathResult::Unique {
                    networks,
                    links,
                    ordered_edges: edge_indices,
                }
            }
        };
        (dist, path)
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

    fn resolve_explicit_route(
        &self,
        route: &'a InterfaceRoute,
        producer: &'a str,
        consumers: &BTreeSet<&'a str>,
        ethernet: &BTreeSet<&str>,
        tsn: bool,
    ) -> ExplicitRouteOutcome<'a> {
        let mut primary =
            self.resolve_member(route, &route.path, producer, consumers, tsn.then_some(0));
        if !tsn {
            return primary;
        }
        if let ExplicitRouteOutcome::Valid {
            dest_nodes,
            paths,
            networks,
            links,
        } = &mut primary
        {
            for (index, hops) in route.redundant_paths.iter().enumerate() {
                let ExplicitRouteOutcome::Valid {
                    dest_nodes: targets,
                    paths: copies,
                    links: wires,
                    networks: nets,
                } = self.resolve_member(route, hops, producer, consumers, Some(index + 1))
                else {
                    continue;
                };
                // FRER validation reports missing member indices. Keep invalid
                // copies out of both the bandwidth and timing calculations.
                if targets.len() == 1 && targets == *dest_nodes && wires.is_subset(ethernet) {
                    paths.extend(copies);
                    links.extend(wires);
                    networks.extend(nets);
                }
            }
        }
        primary
    }

    fn resolve_member(
        &self,
        route: &'a InterfaceRoute,
        path: &'a [String],
        producer_node: &'a str,
        remote_consumer_nodes: &BTreeSet<&'a str>,
        member: Option<usize>,
    ) -> ExplicitRouteOutcome<'a> {
        let iface_id = &route.interface;
        if path.is_empty() {
            return ExplicitRouteOutcome::Invalid(format!(
                "explicit InterfaceRoute '{}' for Interface '{}' must declare at least one Network or Link hop",
                route.id, iface_id
            ));
        }

        let (current, mut used_links, used_networks, saw_any_link, ordered_edges) =
            match self.0.walk_explicit_hops(
                "InterfaceRoute",
                &route.id,
                producer_node,
                path,
                !route.redundant_paths.is_empty(),
            ) {
                ExplicitHopWalk::Reached {
                    end,
                    used_links,
                    used_networks,
                    saw_any_link,
                    ordered_edges,
                    ..
                } => (end, used_links, used_networks, saw_any_link, ordered_edges),
                ExplicitHopWalk::Invalid(msg) => return ExplicitRouteOutcome::Invalid(msg),
                ExplicitHopWalk::SkippedDangling => return ExplicitRouteOutcome::SkippedDangling,
            };

        let mut paths = Vec::new();
        let dest_nodes = match current {
            Vertex::Node(node_id) => {
                if !remote_consumer_nodes.contains(node_id) {
                    return ExplicitRouteOutcome::Invalid(format!(
                        "InterfaceRoute '{}' ends at Node '{}' which is not a remote consumer Node of Interface '{}'",
                        route.id, node_id, iface_id
                    ));
                }
                if let Some(index) = member {
                    paths.push(self.tsn_path(Some(&route.id), index, &ordered_edges));
                }
                vec![node_id]
            }
            Vertex::Network(net_id) if !saw_any_link => {
                let mut targets = Vec::with_capacity(remote_consumer_nodes.len());
                for &target_node in remote_consumer_nodes {
                    match self.0.resolve_unique_attachment(
                        "InterfaceRoute",
                        &route.id,
                        target_node,
                        net_id,
                        &mut used_links,
                        format!(
                            "InterfaceRoute '{}' ends at Network '{}' which is not connected to consumer Node '{}'",
                            route.id, net_id, target_node
                        ),
                    ) {
                        Err(msg) => return ExplicitRouteOutcome::Invalid(msg),
                        Ok(idx) => {
                            if let Some(index) = member {
                                let mut edges = ordered_edges.clone();
                                edges.push(idx);
                                paths.push(self.tsn_path(Some(&route.id),index,&edges));
                            }
                        }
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
            paths,
            networks: used_networks,
            links: used_links,
        }
    }
}

#[derive(PartialEq, Eq)]
enum PathResult<'a> {
    Unique {
        ordered_edges: Vec<usize>,
        networks: BTreeSet<&'a str>,
        links: BTreeSet<&'a str>,
    },
    Ambiguous,
    Unreachable,
}

enum ExplicitRouteOutcome<'a> {
    Valid {
        dest_nodes: Vec<&'a str>,
        paths: Vec<ResolvedTsnPath>,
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
pub(crate) struct WireVlans {
    // None leaves the wire unconstrained. An empty set blocks every VID.
    allowed: Option<BTreeSet<u16>>,
    mismatches: BTreeMap<u16, String>,
    empty_catalog: bool,
    untagged_vlan: Option<u16>,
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

    let graph = BudgetTopology::build(project);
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
            wire.untagged_vlan = wire.untagged_vlan.or(port.pvid);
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
    let fn_to_node = build_fn_to_node(project, &graph.0.node_ids);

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
    let socket_packing = sockets::SocketPacking::new(project, &mut problems);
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

        let mut tsn_paths = Vec::new();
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
                        match graph.resolve_explicit_route(
                            &route.item,
                            p_node,
                            &remote_consumer_nodes,
                            &eth_links,
                            iface.item.tsn_stream.is_some(),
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
                                paths,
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
                                    tsn_paths.extend(paths);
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
                                PathResult::Unique {
                                    networks,
                                    links,
                                    ordered_edges,
                                } => {
                                    if !blocked && iface.item.tsn_stream.is_some() {
                                        tsn_paths.push(graph.tsn_path(None, 0, &ordered_edges));
                                    }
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
            wires: Some(&wires),
        };
        let socket_plan = socket_packing.plan_interface(
            &iface.item,
            producer_node,
            vlan_id,
            &traversed_links,
            &traversed_networks,
            &socket_topo,
        );
        for &id in &socket_plan.reversed {
            let socket = project.socket_connections.iter().find(|s| s.item.id == id);
            problems.push(Problem {
                code: "invalid_udp_direction".into(),
                severity: Severity::Error,
                entity_id: Some(id.to_owned()),
                file: socket.map(|s| s.file.clone()),
                line: socket.and_then(|s| s.span.map(|sp| sp.start_line)),
                message: format!(
                    "UDP SocketConnection '{id}' sends against Signal '{}' flow",
                    iface.item.id
                ),
            });
        }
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
                tsn_paths,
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
        wires: Some(&wires),
    };
    let unpacked_interfaces = project.manifest.supports_v2_packing().then(|| {
        let unpacked = packing::compute_unpacked_interfaces(
            project,
            &routes,
            &fn_to_node,
            &socket_topo,
            &mut problems,
        );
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
            |link_id, vid| {
                eth_links.contains(link_id) && wires.get(link_id).is_some_and(|w| w.permits(vid))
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
            let peak = unit.load(peak_mbps);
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
