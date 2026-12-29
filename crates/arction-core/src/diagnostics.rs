use crate::model::{
    is_ethernet, BusProtocol, DiagnosticRole, DiagnosticRoute, FrameFields, Link, LoadedProject,
    Network, Node, NodeKind, Sourced,
};
use crate::problems::{Problem, Severity};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

pub const MAX_CAN_ID: u32 = 0x1FFF_FFFF;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticRouteKind {
    Inferred,
    Explicit,
    Unrouted,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ResolvedDiagnosticRoute {
    pub tester: String,
    pub target: String,
    pub kind: DiagnosticRouteKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_id: Option<String>,
    pub traversed_nodes: Vec<String>,
    pub traversed_networks: Vec<String>,
    pub traversed_links: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub translation_nodes: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticCanIdKind {
    PhysicalRequest,
    FunctionalRequest,
    Response,
}

impl DiagnosticCanIdKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::PhysicalRequest => "physical_request_id",
            Self::FunctionalRequest => "functional_request_id",
            Self::Response => "response_id",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DerivedDiagnosticCanRow {
    pub node_id: String,
    pub network_id: String,
    pub kind: DiagnosticCanIdKind,
    pub can_id: u32,
}

#[derive(Debug, Clone, Default)]
pub struct DiagnosticsEvaluation {
    pub routes: Vec<ResolvedDiagnosticRoute>,
    pub derived_can_rows: Vec<DerivedDiagnosticCanRow>,
    pub problems: Vec<Problem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TransportMedium {
    Ethernet,
    Can,
    CanFd,
    Lin,
    Other,
}

impl TransportMedium {
    fn label(self) -> &'static str {
        match self {
            Self::Ethernet => "Ethernet/DoIP",
            Self::Can => "CAN/CAN-TP",
            Self::CanFd => "CAN-FD/CAN-TP",
            Self::Lin => "LIN",
            Self::Other => "Other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Vertex<'a> {
    Node(&'a str),
    Network(&'a str),
}

impl std::fmt::Display for Vertex<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Node(id) => write!(f, "Node '{id}'"),
            Self::Network(id) => write!(f, "Network '{id}'"),
        }
    }
}

#[derive(Debug, Clone)]
struct DiagEdge<'a> {
    link_id: &'a str,
    network_id: Option<&'a str>,
    from: Vertex<'a>,
    to: Vertex<'a>,
    weight: usize,
    medium: TransportMedium,
}

impl<'a> DiagEdge<'a> {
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

struct OrderedPath<'a> {
    nodes: Vec<&'a str>,
    networks: Vec<&'a str>,
    links: Vec<&'a str>,
    /// Intermediate `(node_id, incoming_medium, outgoing_medium)` protocol-translation hops.
    translations: Vec<(&'a str, TransportMedium, TransportMedium)>,
}

enum ShortestDiagPath<'a> {
    Unique(OrderedPath<'a>),
    Ambiguous,
    Unreachable,
}

enum ExplicitDiagOutcome<'a> {
    Valid(OrderedPath<'a>),
    Invalid(String),
    SkippedDangling,
}

struct DiagTopology<'a> {
    network_ids: BTreeSet<&'a str>,
    link_ids: BTreeSet<&'a str>,
    edges: Vec<DiagEdge<'a>>,
    adj: BTreeMap<Vertex<'a>, Vec<usize>>,
    edge_by_link: BTreeMap<&'a str, usize>,
}

fn classify_tech(tech: &str) -> TransportMedium {
    let lower = tech.trim().to_ascii_lowercase();
    if is_ethernet(&lower) {
        TransportMedium::Ethernet
    } else if matches!(lower.as_str(), "can_fd" | "canfd" | "can-fd") {
        TransportMedium::CanFd
    } else if lower == "can" {
        TransportMedium::Can
    } else if lower == "lin" {
        TransportMedium::Lin
    } else {
        TransportMedium::Other
    }
}

fn classify_network(net: &Network) -> TransportMedium {
    if net.is_ethernet() {
        return TransportMedium::Ethernet;
    }
    match net.bus_protocol() {
        Some(BusProtocol::Can) => TransportMedium::Can,
        Some(BusProtocol::CanFd) => TransportMedium::CanFd,
        Some(BusProtocol::Lin) => TransportMedium::Lin,
        None => net
            .technology
            .as_deref()
            .map(classify_tech)
            .unwrap_or(TransportMedium::Other),
    }
}

fn classify_link(
    link: &Link,
    net_opt: Option<&Network>,
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
) -> TransportMedium {
    if let Some(net) = net_opt {
        return classify_network(net);
    }
    let port_tech = |node_id: &str, port_id: Option<&str>| -> Option<&str> {
        let port_id = port_id?;
        let node = nodes_by_id.get(node_id)?;
        node.item
            .ports
            .iter()
            .find(|p| p.id == port_id)
            .and_then(|p| p.technology.as_deref())
    };
    if let Some(tech) = port_tech(&link.from_node, link.from_port.as_deref()) {
        return classify_tech(tech);
    }
    if let Some(to_node) = link.to_node.as_deref() {
        if let Some(tech) = port_tech(to_node, link.to_port.as_deref()) {
            return classify_tech(tech);
        }
    }
    TransportMedium::Other
}

impl<'a> DiagTopology<'a> {
    fn build(
        project: &'a LoadedProject,
        nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
        networks_by_id: &BTreeMap<&'a str, &'a Sourced<Network>>,
    ) -> Self {
        let network_ids: BTreeSet<&str> = networks_by_id.keys().copied().collect();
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
            if !nodes_by_id.contains_key(link.from_node.as_str()) {
                continue;
            }
            let edge = if let Some(to_node) = link.to_node.as_deref() {
                if !nodes_by_id.contains_key(to_node) || to_node == link.from_node.as_str() {
                    continue;
                }
                let net_opt = port_networks
                    .effective(link)
                    .filter(|n| network_ids.contains(*n));
                let net_ref = net_opt.and_then(|id| networks_by_id.get(id).map(|s| &s.item));
                DiagEdge {
                    link_id: link.id.as_str(),
                    network_id: net_opt,
                    from: Vertex::Node(link.from_node.as_str()),
                    to: Vertex::Node(to_node),
                    weight: 2,
                    medium: classify_link(link, net_ref, nodes_by_id),
                }
            } else if let Some(net) = link.network.as_deref() {
                let Some(net_sourced) = networks_by_id.get(net) else {
                    continue;
                };
                DiagEdge {
                    link_id: link.id.as_str(),
                    network_id: Some(net),
                    from: Vertex::Node(link.from_node.as_str()),
                    to: Vertex::Network(net),
                    weight: 1,
                    medium: classify_network(&net_sourced.item),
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

    fn build_ordered_path(&self, start_node: &'a str, edge_indices: &[usize]) -> OrderedPath<'a> {
        let mut nodes = vec![start_node];
        let mut networks = Vec::new();
        let mut seen_nets = BTreeSet::new();
        let mut links = Vec::with_capacity(edge_indices.len());
        let mut translations = Vec::new();

        let mut cur = Vertex::Node(start_node);
        let mut prev_medium_at_node: Option<TransportMedium> = None;

        for &idx in edge_indices {
            let edge = &self.edges[idx];
            if let Vertex::Node(node_id) = cur {
                if let Some(in_medium) = prev_medium_at_node {
                    if in_medium != edge.medium {
                        translations.push((node_id, in_medium, edge.medium));
                    }
                }
            }
            links.push(edge.link_id);
            if let Some(net) = edge.network_id {
                if seen_nets.insert(net) {
                    networks.push(net);
                }
            }
            let next = edge
                .other(cur)
                .expect("ordered edge sequence must stay connected");
            match next {
                Vertex::Node(node_id) => {
                    nodes.push(node_id);
                    prev_medium_at_node = Some(edge.medium);
                }
                Vertex::Network(net_id) => {
                    if seen_nets.insert(net_id) {
                        networks.push(net_id);
                    }
                    prev_medium_at_node = None;
                }
            }
            cur = next;
        }

        OrderedPath {
            nodes,
            networks,
            links,
            translations,
        }
    }

    fn shortest_path(&self, from_node: &'a str, to_node: &'a str) -> ShortestDiagPath<'a> {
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
            0 => ShortestDiagPath::Unreachable,
            1 => {
                let mut rev_edges = Vec::new();
                let mut cur = goal;
                while cur != start {
                    let (prev, edge_idx) = parent[&cur];
                    rev_edges.push(edge_idx);
                    cur = prev;
                }
                rev_edges.reverse();
                ShortestDiagPath::Unique(self.build_ordered_path(from_node, &rev_edges))
            }
            _ => ShortestDiagPath::Ambiguous,
        }
    }

    fn validate_explicit_route(
        &self,
        route: &'a DiagnosticRoute,
        tester_node: &'a str,
        target_node: &'a str,
    ) -> ExplicitDiagOutcome<'a> {
        if route.path.is_empty() {
            return ExplicitDiagOutcome::Invalid(format!(
                "explicit DiagnosticRoute '{}' for '{}' -> '{}' must declare at least one Network or Link hop",
                route.id, tester_node, target_node
            ));
        }

        for hop in &route.path {
            if !self.network_ids.contains(hop.as_str()) && !self.link_ids.contains(hop.as_str()) {
                return ExplicitDiagOutcome::SkippedDangling;
            }
        }

        let mut current = Vertex::Node(tester_node);
        let mut last_edge_network: Option<&'a str> = None;
        let mut used_links: BTreeSet<&'a str> = BTreeSet::new();
        let mut ordered_edges: Vec<usize> = Vec::new();

        for hop in &route.path {
            let hop_str = hop.as_str();
            if let Some(&link_id) = self.link_ids.get(hop_str) {
                let Some(&edge_idx) = self.edge_by_link.get(link_id) else {
                    return ExplicitDiagOutcome::SkippedDangling;
                };
                if !used_links.insert(link_id) {
                    return ExplicitDiagOutcome::Invalid(format!(
                        "explicit DiagnosticRoute '{}' repeats Link '{}' along its path",
                        route.id, link_id
                    ));
                }
                let edge = &self.edges[edge_idx];
                let Some(next) = edge.other(current) else {
                    return ExplicitDiagOutcome::Invalid(format!(
                        "hop Link '{}' in DiagnosticRoute '{}' is not connected to {}",
                        link_id, route.id, current
                    ));
                };
                ordered_edges.push(edge_idx);
                last_edge_network = edge.network_id;
                current = next;
            } else if let Some(&net_id) = self.network_ids.get(hop_str) {
                match current {
                    Vertex::Network(cur_net) if cur_net == net_id => {}
                    Vertex::Node(_) if last_edge_network == Some(net_id) => {
                        last_edge_network = None;
                    }
                    Vertex::Node(cur_node) => {
                        let attach = self.attachment_links(cur_node, net_id);
                        match attach.as_slice() {
                            [edge_idx] => {
                                let edge = &self.edges[*edge_idx];
                                if !used_links.insert(edge.link_id) {
                                    return ExplicitDiagOutcome::Invalid(format!(
                                        "explicit DiagnosticRoute '{}' repeats Link '{}' along its path",
                                        route.id, edge.link_id
                                    ));
                                }
                                ordered_edges.push(*edge_idx);
                                last_edge_network = None;
                                current = Vertex::Network(net_id);
                            }
                            [] => {
                                return ExplicitDiagOutcome::Invalid(format!(
                                    "hop Network '{}' in DiagnosticRoute '{}' is not directly connected to Node '{}'",
                                    net_id, route.id, cur_node
                                ));
                            }
                            _ => {
                                return ExplicitDiagOutcome::Invalid(format!(
                                    "Node '{}' has multiple parallel Links to Network '{}'; specify the Link explicitly in DiagnosticRoute '{}'",
                                    cur_node, net_id, route.id
                                ));
                            }
                        }
                    }
                    Vertex::Network(cur_net) => {
                        return ExplicitDiagOutcome::Invalid(format!(
                            "hop Network '{}' in DiagnosticRoute '{}' is not directly connected to Network '{}' without gateway Links",
                            net_id, route.id, cur_net
                        ));
                    }
                }
            }
        }

        match current {
            Vertex::Node(end_node) if end_node == target_node => {
                ExplicitDiagOutcome::Valid(self.build_ordered_path(tester_node, &ordered_edges))
            }
            Vertex::Node(end_node) => ExplicitDiagOutcome::Invalid(format!(
                "DiagnosticRoute '{}' ends at Node '{}' instead of target Node '{}'",
                route.id, end_node, target_node
            )),
            Vertex::Network(net_id) => {
                let attach = self.attachment_links(target_node, net_id);
                match attach.as_slice() {
                    [edge_idx] => {
                        let edge = &self.edges[*edge_idx];
                        if !used_links.insert(edge.link_id) {
                            return ExplicitDiagOutcome::Invalid(format!(
                                "explicit DiagnosticRoute '{}' repeats Link '{}' along its path",
                                route.id, edge.link_id
                            ));
                        }
                        ordered_edges.push(*edge_idx);
                        ExplicitDiagOutcome::Valid(
                            self.build_ordered_path(tester_node, &ordered_edges),
                        )
                    }
                    [] => ExplicitDiagOutcome::Invalid(format!(
                        "DiagnosticRoute '{}' ends at Network '{}' which is not connected to target Node '{}'",
                        route.id, net_id, target_node
                    )),
                    _ => ExplicitDiagOutcome::Invalid(format!(
                        "target Node '{}' has multiple parallel Links to Network '{}'; specify the Link explicitly in DiagnosticRoute '{}'",
                        target_node, net_id, route.id
                    )),
                }
            }
        }
    }
}

fn push_error(
    problems: &mut Vec<Problem>,
    file: &str,
    line: Option<usize>,
    entity_id: &str,
    code: &str,
    message: String,
) {
    problems.push(Problem {
        code: code.to_string(),
        severity: Severity::Error,
        message,
        file: Some(file.to_string()),
        line,
        entity_id: Some(entity_id.to_string()),
    });
}

fn validate_string_catalog(
    items: &[String],
    field: &str,
    node: &Sourced<Node>,
    problems: &mut Vec<Problem>,
) {
    let mut seen = BTreeSet::new();
    for entry in items {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            push_error(
                problems,
                &node.file,
                node.span.map(|s| s.start_line),
                &node.item.id,
                "invalid_diagnostics_config",
                format!(
                    "Node '{}' diagnostics.{field} contains an empty entry",
                    node.item.id
                ),
            );
        } else if !seen.insert(trimmed.to_string()) {
            push_error(
                problems,
                &node.file,
                node.span.map(|s| s.start_line),
                &node.item.id,
                "invalid_diagnostics_config",
                format!(
                    "Node '{}' diagnostics.{field} contains duplicate entry '{trimmed}'",
                    node.item.id
                ),
            );
        }
    }
}

pub fn evaluate_diagnostics(project: &LoadedProject) -> DiagnosticsEvaluation {
    let mut problems = Vec::new();

    if !project.manifest.supports_v2_packing() {
        for node in &project.nodes {
            if node.item.diagnostics.is_some() {
                push_error(
                    &mut problems,
                    &node.file,
                    node.span.map(|s| s.start_line),
                    &node.item.id,
                    "requires_schema_v2",
                    format!(
                        "Node '{}' diagnostics block requires schema_version: 2",
                        node.item.id
                    ),
                );
            }
        }
        for route in &project.diagnostic_routes {
            push_error(
                &mut problems,
                &route.file,
                route.span.map(|s| s.start_line),
                &route.item.id,
                "requires_schema_v2",
                format!(
                    "DiagnosticRoute '{}' requires schema_version: 2",
                    route.item.id
                ),
            );
        }
        return DiagnosticsEvaluation {
            routes: Vec::new(),
            derived_can_rows: Vec::new(),
            problems,
        };
    }

    let nodes_by_id: BTreeMap<&str, &Sourced<Node>> = project
        .nodes
        .iter()
        .map(|s| (s.item.id.as_str(), s))
        .collect();
    let networks_by_id: BTreeMap<&str, &Sourced<Network>> = project
        .networks
        .iter()
        .map(|s| (s.item.id.as_str(), s))
        .collect();

    // 1. Validate per-Node diagnostics config and DoIP logical address global uniqueness.
    let mut doip_addresses: BTreeMap<u16, Vec<&Sourced<Node>>> = BTreeMap::new();
    let mut testers: Vec<&Sourced<Node>> = Vec::new();
    let mut targets: Vec<&Sourced<Node>> = Vec::new();

    for node in &project.nodes {
        let Some(diag) = node.item.diagnostics.as_ref() else {
            continue;
        };
        let line = node.span.map(|s| s.start_line);

        if diag.role == DiagnosticRole::Tester {
            if node.item.kind != NodeKind::Ecu {
                push_error(
                    &mut problems,
                    &node.file,
                    line,
                    &node.item.id,
                    "invalid_diagnostics_config",
                    format!(
                        "Diagnostic Tester Node '{}' must have kind 'ecu' (got '{:?}')",
                        node.item.id, node.item.kind
                    ),
                );
            } else {
                testers.push(node);
            }
        } else {
            targets.push(node);
        }

        if let Some(doip) = diag.doip.as_ref() {
            doip_addresses
                .entry(doip.logical_address)
                .or_default()
                .push(node);
            validate_string_catalog(
                &doip.routing_activation,
                "doip.routing_activation",
                node,
                &mut problems,
            );
        }

        if let Some(cantp) = diag.cantp.as_ref() {
            let entries = [
                (DiagnosticCanIdKind::PhysicalRequest, cantp.physical_request_id),
                (
                    DiagnosticCanIdKind::FunctionalRequest,
                    cantp.functional_request_id,
                ),
                (DiagnosticCanIdKind::Response, cantp.response_id),
            ];
            let present: Vec<(DiagnosticCanIdKind, u32)> = entries
                .into_iter()
                .filter_map(|(k, v)| v.map(|id| (k, id)))
                .collect();

            if present.is_empty() {
                push_error(
                    &mut problems,
                    &node.file,
                    line,
                    &node.item.id,
                    "invalid_diagnostics_config",
                    format!(
                        "Node '{}' diagnostics.cantp must specify at least one CAN-TP identifier",
                        node.item.id
                    ),
                );
            } else if diag.role != DiagnosticRole::Tester
                && (cantp.physical_request_id.is_none() || cantp.response_id.is_none())
            {
                push_error(
                    &mut problems,
                    &node.file,
                    line,
                    &node.item.id,
                    "invalid_diagnostics_config",
                    format!(
                        "Node '{}' diagnostics.cantp must specify both physical_request_id and response_id",
                        node.item.id
                    ),
                );
            }

            let mut seen_local: BTreeMap<u32, DiagnosticCanIdKind> = BTreeMap::new();
            for (kind, id) in present {
                if id > MAX_CAN_ID {
                    push_error(
                        &mut problems,
                        &node.file,
                        line,
                        &node.item.id,
                        "invalid_diagnostics_config",
                        format!(
                            "Node '{}' diagnostics.cantp.{} (0x{id:X}) exceeds 29-bit CAN ID maximum (0x1FFFFFFF)",
                            node.item.id,
                            kind.label()
                        ),
                    );
                }
                if let Some(prev_kind) = seen_local.insert(id, kind) {
                    push_error(
                        &mut problems,
                        &node.file,
                        line,
                        &node.item.id,
                        "diagnostic_can_id_collision",
                        format!(
                            "Node '{}' diagnostics.cantp.{} collides with {} on CAN ID 0x{id:X}",
                            node.item.id,
                            kind.label(),
                            prev_kind.label()
                        ),
                    );
                }
            }
        }

        if let Some(uds) = diag.uds.as_ref() {
            validate_string_catalog(&uds.services, "uds.services", node, &mut problems);
            validate_string_catalog(&uds.sessions, "uds.sessions", node, &mut problems);
            validate_string_catalog(
                &uds.security_levels,
                "uds.security_levels",
                node,
                &mut problems,
            );
        }
    }

    for (addr, holders) in doip_addresses {
        if holders.len() > 1 {
            let first_id = &holders[0].item.id;
            for dup in &holders[1..] {
                push_error(
                    &mut problems,
                    &dup.file,
                    dup.span.map(|s| s.start_line),
                    &dup.item.id,
                    "duplicate_doip_logical_address",
                    format!(
                        "Node '{}' duplicates DoIP logical_address 0x{addr:04X} already assigned to Node '{first_id}'",
                        dup.item.id
                    ),
                );
            }
        }
    }

    // 2. Validate DiagnosticRoute declarations and index by (tester, target).
    let mut explicit_by_pair: BTreeMap<(&str, &str), Vec<&Sourced<DiagnosticRoute>>> =
        BTreeMap::new();
    for route in &project.diagnostic_routes {
        let r = &route.item;
        let line = route.span.map(|s| s.start_line);
        let mut endpoints_ok = true;

        if r.tester == r.target {
            endpoints_ok = false;
            push_error(
                &mut problems,
                &route.file,
                line,
                &r.id,
                "invalid_diagnostic_route",
                format!(
                    "DiagnosticRoute '{}' cannot use the same Node '{}' as both tester and target",
                    r.id, r.tester
                ),
            );
        }
        if let Some(tester_node) = nodes_by_id.get(r.tester.as_str()) {
            let is_tester = tester_node
                .item
                .diagnostics
                .as_ref()
                .is_some_and(|d| d.role == DiagnosticRole::Tester)
                && tester_node.item.kind == NodeKind::Ecu;
            if !is_tester {
                endpoints_ok = false;
                push_error(
                    &mut problems,
                    &route.file,
                    line,
                    &r.id,
                    "invalid_diagnostic_route",
                    format!(
                        "DiagnosticRoute '{}' tester '{}' must be an 'ecu' Node with diagnostics.role 'tester'",
                        r.id, r.tester
                    ),
                );
            }
        } else {
            endpoints_ok = false;
        }
        if let Some(target_node) = nodes_by_id.get(r.target.as_str()) {
            let is_target = target_node
                .item
                .diagnostics
                .as_ref()
                .is_some_and(|d| d.role != DiagnosticRole::Tester);
            if !is_target {
                endpoints_ok = false;
                push_error(
                    &mut problems,
                    &route.file,
                    line,
                    &r.id,
                    "invalid_diagnostic_route",
                    format!(
                        "DiagnosticRoute '{}' target '{}' must declare diagnostics with a non-tester role",
                        r.id, r.target
                    ),
                );
            }
        } else {
            endpoints_ok = false;
        }

        if endpoints_ok {
            explicit_by_pair
                .entry((r.tester.as_str(), r.target.as_str()))
                .or_default()
                .push(route);
        }
    }

    for ((tester_id, target_id), group) in &explicit_by_pair {
        if group.len() > 1 {
            let first_id = &group[0].item.id;
            for dup in &group[1..] {
                push_error(
                    &mut problems,
                    &dup.file,
                    dup.span.map(|s| s.start_line),
                    &dup.item.id,
                    "duplicate_diagnostic_route",
                    format!(
                        "DiagnosticRoute '{}' duplicates explicit route '{first_id}' for Tester '{tester_id}' -> target '{target_id}'",
                        dup.item.id
                    ),
                );
            }
        }
    }

    // 3. Resolve Tester -> target diagnostic paths and check protocol-translation hops.
    let topology = DiagTopology::build(project, &nodes_by_id, &networks_by_id);
    let mut resolved_routes = Vec::new();
    let mut reported_translation_errors: BTreeSet<(&str, &str, &str)> = BTreeSet::new();

    fn check_translations<'a>(
        tester_id: &'a str,
        target_id: &'a str,
        ordered: &OrderedPath<'a>,
        nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
        reported_translation_errors: &mut BTreeSet<(&'a str, &'a str, &'a str)>,
        problems: &mut Vec<Problem>,
    ) {
        for &(hop_node_id, in_med, out_med) in &ordered.translations {
            let Some(hop_node) = nodes_by_id.get(hop_node_id) else {
                continue;
            };
            let ok_role = hop_node.item.diagnostics.as_ref().is_some_and(|d| {
                matches!(d.role, DiagnosticRole::Gateway | DiagnosticRole::Edge)
            });
            if !ok_role && reported_translation_errors.insert((tester_id, target_id, hop_node_id)) {
                push_error(
                    problems,
                    &hop_node.file,
                    hop_node.span.map(|s| s.start_line),
                    hop_node_id,
                    "invalid_diagnostic_translation_hop",
                    format!(
                        "Diagnostic path from Tester '{tester_id}' to target Node '{target_id}' performs protocol translation ({} -> {}) at Node '{hop_node_id}', which does not have Diagnostic Role 'gateway' or 'edge'",
                        in_med.label(),
                        out_med.label()
                    ),
                );
            }
        }
    }

    // Sort testers and targets by ID for deterministic output.
    testers.sort_by(|a, b| a.item.id.cmp(&b.item.id));
    targets.sort_by(|a, b| a.item.id.cmp(&b.item.id));

    for tester in &testers {
        let tester_id = tester.item.id.as_str();
        for target in &targets {
            let target_id = target.item.id.as_str();
            if let Some(explicit_list) = explicit_by_pair.get(&(tester_id, target_id)) {
                let first = explicit_list[0];
                match topology.validate_explicit_route(&first.item, tester_id, target_id) {
                    ExplicitDiagOutcome::Valid(ordered) => {
                        check_translations(
                            tester_id,
                            target_id,
                            &ordered,
                            &nodes_by_id,
                            &mut reported_translation_errors,
                            &mut problems,
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute {
                            tester: tester_id.to_string(),
                            target: target_id.to_string(),
                            kind: DiagnosticRouteKind::Explicit,
                            route_id: Some(first.item.id.clone()),
                            traversed_nodes: ordered
                                .nodes
                                .into_iter()
                                .map(str::to_string)
                                .collect(),
                            traversed_networks: ordered
                                .networks
                                .into_iter()
                                .map(str::to_string)
                                .collect(),
                            traversed_links: ordered
                                .links
                                .into_iter()
                                .map(str::to_string)
                                .collect(),
                            translation_nodes: ordered
                                .translations
                                .into_iter()
                                .map(|(n, _, _)| n.to_string())
                                .collect(),
                        });
                    }
                    ExplicitDiagOutcome::Invalid(msg) => {
                        push_error(
                            &mut problems,
                            &first.file,
                            first.span.map(|s| s.start_line),
                            &first.item.id,
                            "invalid_diagnostic_route",
                            msg,
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute {
                            tester: tester_id.to_string(),
                            target: target_id.to_string(),
                            kind: DiagnosticRouteKind::Unrouted,
                            route_id: Some(first.item.id.clone()),
                            traversed_nodes: Vec::new(),
                            traversed_networks: Vec::new(),
                            traversed_links: Vec::new(),
                            translation_nodes: Vec::new(),
                        });
                    }
                    ExplicitDiagOutcome::SkippedDangling => {
                        resolved_routes.push(ResolvedDiagnosticRoute {
                            tester: tester_id.to_string(),
                            target: target_id.to_string(),
                            kind: DiagnosticRouteKind::Unrouted,
                            route_id: Some(first.item.id.clone()),
                            traversed_nodes: Vec::new(),
                            traversed_networks: Vec::new(),
                            traversed_links: Vec::new(),
                            translation_nodes: Vec::new(),
                        });
                    }
                }
            } else {
                match topology.shortest_path(tester_id, target_id) {
                    ShortestDiagPath::Unique(ordered) => {
                        check_translations(
                            tester_id,
                            target_id,
                            &ordered,
                            &nodes_by_id,
                            &mut reported_translation_errors,
                            &mut problems,
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute {
                            tester: tester_id.to_string(),
                            target: target_id.to_string(),
                            kind: DiagnosticRouteKind::Inferred,
                            route_id: None,
                            traversed_nodes: ordered
                                .nodes
                                .into_iter()
                                .map(str::to_string)
                                .collect(),
                            traversed_networks: ordered
                                .networks
                                .into_iter()
                                .map(str::to_string)
                                .collect(),
                            traversed_links: ordered
                                .links
                                .into_iter()
                                .map(str::to_string)
                                .collect(),
                            translation_nodes: ordered
                                .translations
                                .into_iter()
                                .map(|(n, _, _)| n.to_string())
                                .collect(),
                        });
                    }
                    ShortestDiagPath::Ambiguous => {
                        push_error(
                            &mut problems,
                            &target.file,
                            target.span.map(|s| s.start_line),
                            target_id,
                            "ambiguous_diagnostic_route",
                            format!(
                                "Diagnostic path from Tester '{tester_id}' to target Node '{target_id}' has multiple equal shortest paths; declare an explicit DiagnosticRoute in allocations/"
                            ),
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute {
                            tester: tester_id.to_string(),
                            target: target_id.to_string(),
                            kind: DiagnosticRouteKind::Unrouted,
                            route_id: None,
                            traversed_nodes: Vec::new(),
                            traversed_networks: Vec::new(),
                            traversed_links: Vec::new(),
                            translation_nodes: Vec::new(),
                        });
                    }
                    ShortestDiagPath::Unreachable => {
                        push_error(
                            &mut problems,
                            &target.file,
                            target.span.map(|s| s.start_line),
                            target_id,
                            "diagnostic_target_unreachable",
                            format!(
                                "Diagnostic target Node '{target_id}' is unreachable from Tester '{tester_id}'"
                            ),
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute {
                            tester: tester_id.to_string(),
                            target: target_id.to_string(),
                            kind: DiagnosticRouteKind::Unrouted,
                            route_id: None,
                            traversed_nodes: Vec::new(),
                            traversed_networks: Vec::new(),
                            traversed_links: Vec::new(),
                            translation_nodes: Vec::new(),
                        });
                    }
                }
            }
        }
    }

    // 4. Derive UDS CAN-TP rows and validate CAN-ID collisions against authored Frames and peer CAN-TP IDs.
    let mut node_attached_can_nets: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for s in &project.links {
        let link = &s.item;
        let Some(net_id) = link.network.as_deref() else {
            continue;
        };
        let Some(net) = networks_by_id.get(net_id) else {
            continue;
        };
        if matches!(
            net.item.bus_protocol(),
            Some(BusProtocol::Can | BusProtocol::CanFd)
        ) {
            node_attached_can_nets
                .entry(link.from_node.as_str())
                .or_default()
                .insert(net_id);
            if let Some(to_node) = link.to_node.as_deref() {
                node_attached_can_nets
                    .entry(to_node)
                    .or_default()
                    .insert(net_id);
            }
        }
    }

    let mut routed_can_nets_by_target: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for route in &resolved_routes {
        for net_id in &route.traversed_networks {
            if let Some(net) = networks_by_id.get(net_id.as_str()) {
                if matches!(
                    net.item.bus_protocol(),
                    Some(BusProtocol::Can | BusProtocol::CanFd)
                ) {
                    routed_can_nets_by_target
                        .entry(route.target.as_str())
                        .or_default()
                        .insert(net.item.id.as_str());
                }
            }
        }
    }

    let mut derived_can_rows = Vec::new();
    for target in &targets {
        let Some(cantp) = target
            .item
            .diagnostics
            .as_ref()
            .and_then(|d| d.cantp.as_ref())
        else {
            continue;
        };
        let target_id = target.item.id.as_str();
        let attached = node_attached_can_nets
            .get(target_id)
            .cloned()
            .unwrap_or_default();
        let routed = routed_can_nets_by_target.get(target_id);
        let active_nets: BTreeSet<&str> = match routed {
            Some(r) => {
                let inter: BTreeSet<&str> = attached.intersection(r).copied().collect();
                if inter.is_empty() {
                    attached
                } else {
                    inter
                }
            }
            None => attached,
        };

        for net_id in active_nets {
            for (kind, id_opt) in [
                (DiagnosticCanIdKind::PhysicalRequest, cantp.physical_request_id),
                (
                    DiagnosticCanIdKind::FunctionalRequest,
                    cantp.functional_request_id,
                ),
                (DiagnosticCanIdKind::Response, cantp.response_id),
            ] {
                if let Some(can_id) = id_opt.filter(|&id| id <= MAX_CAN_ID) {
                    derived_can_rows.push(DerivedDiagnosticCanRow {
                        node_id: target_id.to_string(),
                        network_id: net_id.to_string(),
                        kind,
                        can_id,
                    });
                }
            }
        }
    }

    derived_can_rows.sort_by(|a, b| {
        (
            a.network_id.as_str(),
            a.node_id.as_str(),
            a.kind,
            a.can_id,
        )
            .cmp(&(
                b.network_id.as_str(),
                b.node_id.as_str(),
                b.kind,
                b.can_id,
            ))
    });

    let mut frame_ids_by_net_can: BTreeMap<(&str, u32), Vec<&str>> = BTreeMap::new();
    for f in &project.frames {
        if let FrameFields::Can { can_id, .. } = &f.item.fields {
            if let Ok(id_u32) = u32::try_from(*can_id) {
                frame_ids_by_net_can
                    .entry((f.item.network.as_str(), id_u32))
                    .or_default()
                    .push(f.item.id.as_str());
            }
        }
    }

    for row in &derived_can_rows {
        if let Some(frames) = frame_ids_by_net_can.get(&(row.network_id.as_str(), row.can_id)) {
            if let Some(node) = nodes_by_id.get(row.node_id.as_str()) {
                push_error(
                    &mut problems,
                    &node.file,
                    node.span.map(|s| s.start_line),
                    &row.node_id,
                    "diagnostic_can_id_collision",
                    format!(
                        "Node '{}' derived UDS CAN-TP {} (0x{:X}) on Network '{}' collides with authored Frame '{}'",
                        row.node_id,
                        row.kind.label(),
                        row.can_id,
                        row.network_id,
                        frames.join(", ")
                    ),
                );
            }
        }
    }

    // Cross-Node CAN-TP collisions on the same Network (shared functional_request_id is permitted).
    let mut rows_by_net_can: BTreeMap<(&str, u32), Vec<&DerivedDiagnosticCanRow>> = BTreeMap::new();
    for row in &derived_can_rows {
        rows_by_net_can
            .entry((row.network_id.as_str(), row.can_id))
            .or_default()
            .push(row);
    }

    for ((net_id, can_id), group) in rows_by_net_can {
        if group.len() <= 1 {
            continue;
        }
        let all_functional = group
            .iter()
            .all(|r| r.kind == DiagnosticCanIdKind::FunctionalRequest);
        if all_functional {
            continue;
        }
        let distinct_nodes: BTreeSet<&str> = group.iter().map(|r| r.node_id.as_str()).collect();
        if distinct_nodes.len() <= 1 {
            // Intra-node collision was already reported above.
            continue;
        }
        for row in &group {
            let peers: Vec<&str> = group
                .iter()
                .filter(|other| other.node_id != row.node_id)
                .map(|other| other.node_id.as_str())
                .collect();
            if let Some(node) = nodes_by_id.get(row.node_id.as_str()) {
                push_error(
                    &mut problems,
                    &node.file,
                    node.span.map(|s| s.start_line),
                    &row.node_id,
                    "diagnostic_can_id_collision",
                    format!(
                        "Node '{}' derived UDS CAN-TP {} (0x{:X}) on Network '{}' collides with CAN-TP ID on Node '{}'",
                        row.node_id,
                        row.kind.label(),
                        can_id,
                        net_id,
                        peers.join(", ")
                    ),
                );
            }
        }
    }

    DiagnosticsEvaluation {
        routes: resolved_routes,
        derived_can_rows,
        problems,
    }
}
