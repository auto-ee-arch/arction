use crate::budget_common::{
    resolve_utilization_breach, resolve_zero_capacity_breach, severity_to_status, BudgetThresholds,
};
use crate::diagnostics::{
    BandwidthUtilization, CheckStatus, Diagnostic, NetworkBudgetReport, ResolvedInterfaceRoute,
    RouteKind, Severity,
};
use crate::model::{
    EthernetQueue, Interface, InterfaceKind, InterfaceRoute, LoadedProject, Sourced,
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
}

impl BandwidthLoad {
    fn add(&mut self, iface_id: &str, demand: BandwidthDemand) {
        self.avg_mbps += demand.avg_mbps;
        self.peak_mbps += demand.peak_mbps;
        self.interfaces.insert(iface_id.to_string());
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

    fn shortest_path(&self, from_node: &'a str, to_node: &'a str) -> PathResult<'a> {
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

        match path_count.get(&goal).copied().unwrap_or(0) {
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
    pub diagnostics: Vec<Diagnostic>,
}

fn check_ethernet(
    iface: &Sourced<Interface>,
    permits_vlan: impl FnOnce(u16) -> bool,
    queues: &[EthernetQueue],
    kind: &str,
    id: &str,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let mut fail = |code: &str, problem: String| {
        diagnostics.push(Diagnostic {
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
    if let Some(vlan) = iface.vlan_id {
        if !permits_vlan(vlan) {
            fail("undeclared_vlan", format!("uses undeclared VLAN {vlan}"));
            return;
        }
    }
    if let Some(priority) = iface.priority {
        if !queues.is_empty()
            && !queues
                .iter()
                .any(|q| q.id == priority && q.vlan_id.is_none_or(|v| iface.vlan_id == Some(v)))
        {
            fail(
                "undeclared_queue",
                format!(
                    "has no matching queue for priority {priority} and VLAN {}",
                    iface.vlan_id.map_or("untagged".into(), |v| v.to_string())
                ),
            );
        }
    }
}

pub fn evaluate_network_budget(project: &LoadedProject) -> NetworkBudgetOutput {
    let mut diagnostics = Vec::new();
    let (warning_pct, error_pct) = project.manifest.budgets.network_thresholds();

    let graph = TopologyGraph::build(project);
    let networks: BTreeMap<_, _> = project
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
    let function_ids: BTreeSet<&str> = project
        .functions
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();

    let mut fn_to_node: BTreeMap<&str, &str> = BTreeMap::new();
    for s in &project.function_allocations {
        let alloc = &s.item;
        if function_ids.contains(alloc.function.as_str())
            && graph.node_ids.contains(alloc.node.as_str())
        {
            fn_to_node
                .entry(alloc.function.as_str())
                .or_insert(alloc.node.as_str());
        }
    }

    let mut routes_by_interface: BTreeMap<&str, Vec<&Sourced<InterfaceRoute>>> = BTreeMap::new();
    for route in &project.interface_routes {
        routes_by_interface
            .entry(route.item.interface.as_str())
            .or_default()
            .push(route);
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
        let Some(demand) = compute_interface_demand(iface, &mut diagnostics) else {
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
                    diagnostics.push(Diagnostic {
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
                        diagnostics.push(Diagnostic {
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
                                diagnostics.push(Diagnostic {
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
                                        diagnostics.push(Diagnostic {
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
                        for &c_node in &remote_consumer_nodes {
                            if explicit_covered.contains(c_node) {
                                continue;
                            }
                            match graph.shortest_path(p_node, c_node) {
                                PathResult::Unique { networks, links } => {
                                    traversed_networks.extend(networks);
                                    traversed_links.extend(links);
                                    saw_inferred = true;
                                }
                                PathResult::Ambiguous => {
                                    diagnostics.push(Diagnostic {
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
                                    diagnostics.push(Diagnostic {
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

        for net_id in &traversed_networks {
            if let Some(eth) = networks.get(net_id) {
                check_ethernet(
                    iface,
                    |vid| eth.is_some_and(|e| e.vlans.iter().any(|v| v.id == vid)),
                    eth.map_or(&[][..], |e| &e.queues),
                    "Network",
                    net_id,
                    &mut diagnostics,
                );
            }
            if let Some(load) = network_loads.get_mut(*net_id) {
                load.add(&iface.item.id, demand);
            }
        }
        for link_id in &traversed_links {
            if let Some(link) = links.get(link_id) {
                if let Some(eth) = &link.ethernet {
                    check_ethernet(
                        iface,
                        |vid| {
                            eth.allowed_vlans
                                .as_ref()
                                .is_none_or(|ids| ids.contains(&vid))
                        },
                        &eth.queues,
                        "Link",
                        link_id,
                        &mut diagnostics,
                    );
                }
                let mut wire_tagged = None;
                for (node, port) in [
                    (Some(&link.from_node), link.from_port.as_ref()),
                    (link.to_node.as_ref(), link.to_port.as_ref()),
                ] {
                    if let Some((node, port)) = node.zip(port) {
                        if let Some(eth) = ports.get(&(node, port)) {
                            if let Some(vid) = iface.item.vlan_id {
                                let tagged = eth.tagged_vlans.contains(&vid);
                                if (tagged || eth.pvid == Some(vid))
                                    && wire_tagged
                                        .replace(tagged)
                                        .is_some_and(|prev| prev != tagged)
                                {
                                    diagnostics.push(Diagnostic {
                                        code: "vlan_tag_mismatch".into(),
                                        severity: Severity::Error,
                                        message: format!("Interface '{}' has incompatible VLAN {vid} tagging across Link '{link_id}'", iface.item.id),
                                        file: Some(iface.file.clone()),
                                        line: iface.span.map(|s| s.start_line),
                                        entity_id: Some(iface.item.id.clone()),
                                    });
                                }
                            }
                            check_ethernet(
                                iface,
                                |vid| {
                                    (eth.pvid.is_none() && eth.tagged_vlans.is_empty())
                                        || eth.pvid == Some(vid)
                                        || eth.tagged_vlans.contains(&vid)
                                },
                                &eth.queues,
                                "Port",
                                &format!("{node}.{port}"),
                                &mut diagnostics,
                            );
                        }
                    }
                }
            }
            if let Some(load) = link_loads.get_mut(*link_id) {
                load.add(&iface.item.id, demand);
            }
        }

        routes.insert(
            iface.item.id.clone(),
            ResolvedInterfaceRoute {
                interface_id: iface.item.id.clone(),
                avg_mbps: demand.avg_mbps,
                peak_mbps: demand.peak_mbps,
                kind,
                traversed_networks: traversed_networks.into_iter().map(str::to_string).collect(),
                traversed_links: traversed_links.into_iter().map(str::to_string).collect(),
            },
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
        let spec = ResourceSpec {
            kind: BandwidthResourceKind::Network,
            id,
            file: &s.file,
            line: s.span.map(|sp| sp.start_line),
            max_bandwidth_mbps: s.item.capacity_mbps(),
        };
        let util = build_and_check_utilization(project, &spec, load, thresholds, &mut diagnostics);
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
        let util = build_and_check_utilization(project, &spec, load, thresholds, &mut diagnostics);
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
        diagnostics,
    }
}

fn build_and_check_utilization(
    project: &LoadedProject,
    spec: &ResourceSpec<'_>,
    load: BandwidthLoad,
    thresholds: Option<BudgetThresholds>,
    diagnostics: &mut Vec<Diagnostic>,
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
                    diagnostics.push(Diagnostic {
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
                    diagnostics.push(Diagnostic {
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
    diagnostics: &mut Vec<Diagnostic>,
) -> Option<BandwidthDemand> {
    let iface = &sourced.item;
    let mut has_error = false;
    let push_invalid_bw = |diagnostics: &mut Vec<Diagnostic>, message: String| {
        diagnostics.push(Diagnostic {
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
                diagnostics,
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
                diagnostics,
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
                push_invalid_bw(
                    diagnostics,
                    format!(
                        "Signal Interface '{}' cannot declare Service fields 'avg_mbps'/'peak_mbps'; use 'payload_bytes'+'rate_hz' or 'bandwidth_mbps'",
                        iface.id
                    ),
                );
                has_error = true;
            }
            if iface.bandwidth_mbps.is_some() && has_payload_fields {
                push_invalid_bw(
                    diagnostics,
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
                        diagnostics,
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
                            diagnostics,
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
                    diagnostics,
                    format!(
                        "Service Interface '{}' cannot declare Signal fields 'payload_bytes'/'rate_hz'/'overhead_factor'; use 'avg_mbps'/'peak_mbps' or 'bandwidth_mbps'",
                        iface.id
                    ),
                );
                has_error = true;
            }
            if iface.bandwidth_mbps.is_some() && has_avg_peak {
                push_invalid_bw(
                    diagnostics,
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
