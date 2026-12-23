use crate::diagnostics::{
    BandwidthUtilization, CheckStatus, Diagnostic, NetworkBudgetReport, ResolvedInterfaceRoute,
    RouteKind, Severity,
};
use crate::model::{Interface, InterfaceKind, InterfaceRoute, LoadedProject, Sourced};
use crate::validator::rule_severity;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const THRESHOLD_EPSILON: f64 = 1e-9;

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
                let net_opt = link
                    .network
                    .as_deref()
                    .filter(|n| network_ids.contains(*n));
                GraphEdge {
                    link_id: link.id.as_str(),
                    network_id: net_opt,
                    from: Vertex::Node(link.from_node.as_str()),
                    to: Vertex::Node(to_node),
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

    fn shortest_path(&self, from_node: &'a str, to_node: &'a str) -> PathResult<'a> {
        let start = Vertex::Node(from_node);
        let goal = Vertex::Node(to_node);

        let mut dist: BTreeMap<Vertex<'a>, usize> = BTreeMap::new();
        let mut path_count: BTreeMap<Vertex<'a>, usize> = BTreeMap::new();
        let mut parent: BTreeMap<Vertex<'a>, (Vertex<'a>, usize)> = BTreeMap::new();
        let mut queue = VecDeque::new();

        dist.insert(start, 0);
        path_count.insert(start, 1);
        queue.push_back(start);

        while let Some(u) = queue.pop_front() {
            let d = dist[&u];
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
                    let next_d = d + 1;
                    match dist.get(&v) {
                        None => {
                            dist.insert(v, next_d);
                            path_count.insert(v, count_u);
                            parent.insert(v, (u, edge_idx));
                            queue.push_back(v);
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
}

enum PathResult<'a> {
    Unique {
        networks: BTreeSet<&'a str>,
        links: BTreeSet<&'a str>,
    },
    Ambiguous,
    Unreachable,
}

pub struct NetworkBudgetOutput {
    pub report: NetworkBudgetReport,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn evaluate_network_budget(project: &LoadedProject) -> NetworkBudgetOutput {
    let mut diagnostics = Vec::new();
    let (warning_pct, error_pct) = project.manifest.budgets.network_thresholds();

    let node_ids: BTreeSet<&str> = project.nodes.iter().map(|s| s.item.id.as_str()).collect();
    let network_ids: BTreeSet<&str> = project
        .networks
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();
    let link_ids: BTreeSet<&str> = project.links.iter().map(|s| s.item.id.as_str()).collect();
    let function_ids: BTreeSet<&str> = project
        .functions
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();

    let mut fn_to_node: BTreeMap<&str, &str> = BTreeMap::new();
    for s in &project.function_allocations {
        let alloc = &s.item;
        if function_ids.contains(alloc.function.as_str()) && node_ids.contains(alloc.node.as_str()) {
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

    let graph = TopologyGraph::build(project);

    let mut network_loads: BTreeMap<String, (f64, f64, BTreeSet<String>)> = BTreeMap::new();
    for s in &project.networks {
        network_loads
            .entry(s.item.id.clone())
            .or_insert_with(|| (0.0, 0.0, BTreeSet::new()));
    }
    let mut link_loads: BTreeMap<String, (f64, f64, BTreeSet<String>)> = BTreeMap::new();
    for s in &project.links {
        link_loads
            .entry(s.item.id.clone())
            .or_insert_with(|| (0.0, 0.0, BTreeSet::new()));
    }

    let mut routes: BTreeMap<String, ResolvedInterfaceRoute> = BTreeMap::new();

    for iface in &project.interfaces {
        let Some((avg_mbps, peak_mbps)) = compute_interface_demand(iface, &mut diagnostics) else {
            continue;
        };

        let producer_node = fn_to_node.get(iface.item.producer.as_str()).copied();
        let explicit_routes = routes_by_interface
            .get(iface.item.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let mut traversed_networks: BTreeSet<&str> = BTreeSet::new();
        let mut traversed_links: BTreeSet<&str> = BTreeSet::new();

        let kind = match producer_node {
            None => RouteKind::Unrouted,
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
                            line: None,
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
                        match validate_explicit_route(
                            route,
                            &iface.item.id,
                            p_node,
                            &remote_consumer_nodes,
                            &graph,
                            &network_ids,
                            &link_ids,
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
                                    line: None,
                                    entity_id: Some(route.item.id.clone()),
                                });
                            }
                            ExplicitRouteOutcome::Valid {
                                dest_node,
                                networks,
                                links,
                            } => {
                                if !explicit_covered.insert(dest_node) {
                                    explicit_failed = true;
                                    diagnostics.push(Diagnostic {
                                        code: "invalid_interface_route".to_string(),
                                        severity: Severity::Error,
                                        message: format!(
                                            "duplicate InterfaceRoute '{}' for Interface '{}' to consumer Node '{}'",
                                            route.item.id, iface.item.id, dest_node
                                        ),
                                        file: Some(route.file.clone()),
                                        line: None,
                                        entity_id: Some(route.item.id.clone()),
                                    });
                                } else {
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
                                        line: None,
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
                                        line: None,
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
            if let Some((avg, peak, ifaces)) = network_loads.get_mut(*net_id) {
                *avg += avg_mbps;
                *peak += peak_mbps;
                ifaces.insert(iface.item.id.clone());
            }
        }
        for link_id in &traversed_links {
            if let Some((avg, peak, ifaces)) = link_loads.get_mut(*link_id) {
                *avg += avg_mbps;
                *peak += peak_mbps;
                ifaces.insert(iface.item.id.clone());
            }
        }

        routes.insert(
            iface.item.id.clone(),
            ResolvedInterfaceRoute {
                interface_id: iface.item.id.clone(),
                avg_mbps,
                peak_mbps,
                kind,
                traversed_networks: traversed_networks.into_iter().map(str::to_string).collect(),
                traversed_links: traversed_links.into_iter().map(str::to_string).collect(),
            },
        );
    }

    let thresholds_valid = warning_pct.is_finite()
        && error_pct.is_finite()
        && warning_pct >= 0.0
        && error_pct >= 0.0
        && warning_pct <= error_pct;

    let mut networks = BTreeMap::new();
    for s in &project.networks {
        let id = &s.item.id;
        if networks.contains_key(id) {
            continue;
        }
        let (avg_mbps, peak_mbps, ifaces) = network_loads
            .get(id)
            .cloned()
            .unwrap_or_else(|| (0.0, 0.0, BTreeSet::new()));
        let util = build_and_check_utilization(
            project,
            "Network",
            id,
            &s.file,
            avg_mbps,
            peak_mbps,
            s.item.max_bandwidth_mbps,
            ifaces.into_iter().collect(),
            thresholds_valid.then_some((warning_pct, error_pct)),
            "network_budget_warning",
            "network_budget_exceeded",
            &mut diagnostics,
        );
        networks.insert(id.clone(), util);
    }

    let mut links = BTreeMap::new();
    for s in &project.links {
        let id = &s.item.id;
        if links.contains_key(id) {
            continue;
        }
        let (avg_mbps, peak_mbps, ifaces) = link_loads
            .get(id)
            .cloned()
            .unwrap_or_else(|| (0.0, 0.0, BTreeSet::new()));
        let util = build_and_check_utilization(
            project,
            "Link",
            id,
            &s.file,
            avg_mbps,
            peak_mbps,
            s.item.max_bandwidth_mbps,
            ifaces.into_iter().collect(),
            thresholds_valid.then_some((warning_pct, error_pct)),
            "link_budget_warning",
            "link_budget_exceeded",
            &mut diagnostics,
        );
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

enum ExplicitRouteOutcome<'a> {
    Valid {
        dest_node: &'a str,
        networks: BTreeSet<&'a str>,
        links: BTreeSet<&'a str>,
    },
    Invalid(String),
    SkippedDangling,
}

fn validate_explicit_route<'a>(
    sourced_route: &'a Sourced<InterfaceRoute>,
    iface_id: &str,
    producer_node: &'a str,
    remote_consumer_nodes: &BTreeSet<&'a str>,
    graph: &TopologyGraph<'a>,
    network_ids: &BTreeSet<&'a str>,
    link_ids: &BTreeSet<&'a str>,
) -> ExplicitRouteOutcome<'a> {
    let route = &sourced_route.item;
    if route.path.is_empty() {
        return ExplicitRouteOutcome::Invalid(format!(
            "explicit InterfaceRoute '{}' for Interface '{}' must declare at least one Network or Link hop",
            route.id, iface_id
        ));
    }

    for hop in &route.path {
        if !network_ids.contains(hop.as_str()) && !link_ids.contains(hop.as_str()) {
            return ExplicitRouteOutcome::SkippedDangling;
        }
    }

    let mut current = Vertex::Node(producer_node);
    let mut used_networks: BTreeSet<&'a str> = BTreeSet::new();
    let mut used_links: BTreeSet<&'a str> = BTreeSet::new();
    let mut saw_any_link = false;

    for hop in &route.path {
        let hop_str = hop.as_str();
        if let Some(&link_id) = link_ids.get(hop_str) {
            saw_any_link = true;
            let Some(&edge_idx) = graph.edge_by_link.get(link_id) else {
                return ExplicitRouteOutcome::SkippedDangling;
            };
            if !used_links.insert(link_id) {
                return ExplicitRouteOutcome::Invalid(format!(
                    "explicit InterfaceRoute '{}' repeats Link '{}' along its path",
                    route.id, link_id
                ));
            }
            let edge = &graph.edges[edge_idx];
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
            current = next;
        } else if let Some(&net_id) = network_ids.get(hop_str) {
            match current {
                Vertex::Network(cur_net) if cur_net == net_id => {
                    used_networks.insert(net_id);
                }
                Vertex::Node(cur_node) => {
                    let attach = graph.attachment_links(cur_node, net_id);
                    match attach.as_slice() {
                        [edge_idx] => {
                            let edge = &graph.edges[*edge_idx];
                            if !used_links.insert(edge.link_id) {
                                return ExplicitRouteOutcome::Invalid(format!(
                                    "explicit InterfaceRoute '{}' repeats Link '{}' along its path",
                                    route.id, edge.link_id
                                ));
                            }
                            used_networks.insert(net_id);
                            current = Vertex::Network(net_id);
                        }
                        [] => {
                            return ExplicitRouteOutcome::Invalid(format!(
                                "hop Network '{}' in InterfaceRoute '{}' is not directly connected to Node '{}'",
                                net_id, route.id, cur_node
                            ));
                        }
                        _ => {
                            return ExplicitRouteOutcome::Invalid(format!(
                                "Node '{}' has multiple parallel Links to Network '{}'; specify the Link explicitly in InterfaceRoute '{}'",
                                cur_node, net_id, route.id
                            ));
                        }
                    }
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

    let dest_node = match current {
        Vertex::Node(node_id) => node_id,
        Vertex::Network(net_id) if !saw_any_link && remote_consumer_nodes.len() == 1 => {
            let target_node = *remote_consumer_nodes.iter().next().unwrap();
            let attach = graph.attachment_links(target_node, net_id);
            match attach.as_slice() {
                [edge_idx] => {
                    let edge = &graph.edges[*edge_idx];
                    if !used_links.insert(edge.link_id) {
                        return ExplicitRouteOutcome::Invalid(format!(
                            "explicit InterfaceRoute '{}' repeats Link '{}' along its path",
                            route.id, edge.link_id
                        ));
                    }
                    target_node
                }
                [] => {
                    return ExplicitRouteOutcome::Invalid(format!(
                        "InterfaceRoute '{}' ends at Network '{}' which is not connected to consumer Node '{}'",
                        route.id, net_id, target_node
                    ));
                }
                _ => {
                    return ExplicitRouteOutcome::Invalid(format!(
                        "consumer Node '{}' has multiple parallel Links to Network '{}'; specify the Link explicitly in InterfaceRoute '{}'",
                        target_node, net_id, route.id
                    ));
                }
            }
        }
        Vertex::Network(net_id) => {
            return ExplicitRouteOutcome::Invalid(format!(
                "InterfaceRoute '{}' ends at Network '{}' instead of reaching a consumer Node",
                route.id, net_id
            ));
        }
    };

    if !remote_consumer_nodes.contains(dest_node) {
        return ExplicitRouteOutcome::Invalid(format!(
            "InterfaceRoute '{}' ends at Node '{}' which is not a remote consumer Node of Interface '{}'",
            route.id, dest_node, iface_id
        ));
    }

    ExplicitRouteOutcome::Valid {
        dest_node,
        networks: used_networks,
        links: used_links,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_and_check_utilization(
    project: &LoadedProject,
    kind_label: &str,
    id: &str,
    file: &str,
    avg_mbps: f64,
    peak_mbps: f64,
    max_bandwidth_mbps: Option<f64>,
    interfaces: Vec<String>,
    thresholds: Option<(f64, f64)>,
    warn_code: &str,
    err_code: &str,
    diagnostics: &mut Vec<Diagnostic>,
) -> BandwidthUtilization {
    let (avg_utilization_pct, peak_utilization_pct) = match max_bandwidth_mbps {
        Some(cap) if cap > 0.0 && cap.is_finite() => {
            (Some((avg_mbps / cap) * 100.0), Some((peak_mbps / cap) * 100.0))
        }
        Some(cap) if cap == 0.0 && avg_mbps == 0.0 && peak_mbps == 0.0 => (Some(0.0), Some(0.0)),
        _ => (None, None),
    };

    let mut status = CheckStatus::Ok;

    if let Some((warning_pct, error_pct)) = thresholds {
        if let Some(cap) = max_bandwidth_mbps {
            if cap == 0.0 && (avg_mbps > 0.0 || peak_mbps > 0.0) {
                if let Some(sev) = rule_severity(project, err_code, Severity::Error) {
                    status = severity_to_status(sev);
                    diagnostics.push(Diagnostic {
                        code: err_code.to_string(),
                        severity: sev,
                        message: format!(
                            "{kind_label} '{id}' carries load (avg {avg_mbps:.2} Mbps, peak {peak_mbps:.2} Mbps) but has 0.00 Mbps capacity"
                        ),
                        file: Some(file.to_string()),
                        line: None,
                        entity_id: Some(id.to_string()),
                    });
                }
            } else if let (Some(avg_pct), Some(peak_pct)) =
                (avg_utilization_pct, peak_utilization_pct)
            {
                let max_pct = avg_pct.max(peak_pct);
                if max_pct > error_pct + THRESHOLD_EPSILON {
                    if let Some(sev) = rule_severity(project, err_code, Severity::Error) {
                        status = severity_to_status(sev);
                        diagnostics.push(Diagnostic {
                            code: err_code.to_string(),
                            severity: sev,
                            message: format!(
                                "{kind_label} '{id}' bandwidth utilization (avg {avg_mbps:.2} Mbps / {avg_pct:.1}%, peak {peak_mbps:.2} Mbps / {peak_pct:.1}% of {cap:.2} Mbps) exceeds error threshold {error_pct:.1}%"
                            ),
                            file: Some(file.to_string()),
                            line: None,
                            entity_id: Some(id.to_string()),
                        });
                    }
                } else if max_pct > warning_pct + THRESHOLD_EPSILON {
                    if let Some(sev) = rule_severity(project, warn_code, Severity::Warning) {
                        status = severity_to_status(sev);
                        diagnostics.push(Diagnostic {
                            code: warn_code.to_string(),
                            severity: sev,
                            message: format!(
                                "{kind_label} '{id}' bandwidth utilization (avg {avg_mbps:.2} Mbps / {avg_pct:.1}%, peak {peak_mbps:.2} Mbps / {peak_pct:.1}% of {cap:.2} Mbps) exceeds warning threshold {warning_pct:.1}%"
                            ),
                            file: Some(file.to_string()),
                            line: None,
                            entity_id: Some(id.to_string()),
                        });
                    }
                }
            }
        }
    }

    BandwidthUtilization {
        id: id.to_string(),
        avg_mbps,
        peak_mbps,
        max_bandwidth_mbps,
        avg_utilization_pct,
        peak_utilization_pct,
        status,
        interfaces,
    }
}

fn severity_to_status(severity: Severity) -> CheckStatus {
    match severity {
        Severity::Error => CheckStatus::Error,
        Severity::Warning => CheckStatus::Warning,
    }
}

fn compute_interface_demand(
    sourced: &Sourced<Interface>,
    diagnostics: &mut Vec<Diagnostic>,
) -> Option<(f64, f64)> {
    let iface = &sourced.item;
    let mut invalid = false;

    if let Some(overhead) = iface.overhead_factor {
        if overhead.is_finite() && (0.0..1.0).contains(&overhead) {
            diagnostics.push(Diagnostic {
                code: "invalid_interface_bandwidth".to_string(),
                severity: Severity::Error,
                message: format!(
                    "field 'overhead_factor' on Interface '{}' must be >= 1.0 (got {overhead})",
                    iface.id
                ),
                file: Some(sourced.file.clone()),
                line: None,
                entity_id: Some(iface.id.clone()),
            });
            invalid = true;
        } else if !overhead.is_finite() || overhead < 0.0 {
            invalid = true;
        }
    }

    match iface.kind {
        InterfaceKind::Signal => {
            if let Some(bw) = iface.bandwidth_mbps {
                if !bw.is_finite() || bw < 0.0 || invalid {
                    return None;
                }
                return Some((bw, bw));
            }
            if iface.avg_mbps.is_some() || iface.peak_mbps.is_some() {
                return compute_avg_peak(sourced, diagnostics, invalid);
            }
            match (iface.payload_bytes, iface.rate_hz) {
                (Some(bytes), Some(rate)) => {
                    if !rate.is_finite() || rate < 0.0 || invalid {
                        return None;
                    }
                    let overhead = iface.overhead_factor.unwrap_or(1.0);
                    let bw = (bytes as f64) * 8.0 * rate * overhead / 1_000_000.0;
                    Some((bw, bw))
                }
                (Some(_), None) | (None, Some(_)) => {
                    diagnostics.push(Diagnostic {
                        code: "invalid_interface_bandwidth".to_string(),
                        severity: Severity::Error,
                        message: format!(
                            "Signal Interface '{}' must specify both 'payload_bytes' and 'rate_hz' or an explicit bandwidth field",
                            iface.id
                        ),
                        file: Some(sourced.file.clone()),
                        line: None,
                        entity_id: Some(iface.id.clone()),
                    });
                    None
                }
                (None, None) => {
                    if invalid {
                        None
                    } else {
                        Some((0.0, 0.0))
                    }
                }
            }
        }
        InterfaceKind::Service => {
            if iface.avg_mbps.is_some() || iface.peak_mbps.is_some() {
                return compute_avg_peak(sourced, diagnostics, invalid);
            }
            if let Some(bw) = iface.bandwidth_mbps {
                if !bw.is_finite() || bw < 0.0 || invalid {
                    return None;
                }
                return Some((bw, bw));
            }
            if invalid {
                None
            } else {
                Some((0.0, 0.0))
            }
        }
    }
}

fn compute_avg_peak(
    sourced: &Sourced<Interface>,
    diagnostics: &mut Vec<Diagnostic>,
    invalid: bool,
) -> Option<(f64, f64)> {
    let iface = &sourced.item;
    if invalid {
        return None;
    }
    match (iface.avg_mbps, iface.peak_mbps) {
        (Some(avg), Some(peak)) => {
            if !avg.is_finite() || avg < 0.0 || !peak.is_finite() || peak < 0.0 {
                return None;
            }
            if peak < avg {
                diagnostics.push(Diagnostic {
                    code: "invalid_interface_bandwidth".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "Interface '{}' has peak_mbps ({peak}) less than avg_mbps ({avg})",
                        iface.id
                    ),
                    file: Some(sourced.file.clone()),
                    line: None,
                    entity_id: Some(iface.id.clone()),
                });
                return None;
            }
            Some((avg, peak))
        }
        (Some(avg), None) => {
            if !avg.is_finite() || avg < 0.0 {
                return None;
            }
            Some((avg, avg))
        }
        (None, Some(peak)) => {
            if !peak.is_finite() || peak < 0.0 {
                return None;
            }
            Some((0.0, peak))
        }
        (None, None) => Some((0.0, 0.0)),
    }
}
