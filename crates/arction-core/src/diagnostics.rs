use crate::budget_common::{
    compute_pct, resolve_utilization_breach, resolve_zero_capacity_breach, severity_to_status,
    BudgetThresholds,
};
use crate::model::{
    is_ethernet, BusProtocol, DiagnosticRole, DiagnosticRoute, FrameFields, Link, LoadedProject,
    Network, Node, NodeKind, Sourced,
};
use crate::problems::{
    CheckStatus, Problem, ReprogrammingBottleneckKind, ReprogrammingBudgetReport,
    ReprogrammingNodeBudget, Severity,
};
use crate::topology::{ExplicitHopWalk, ShortestEdges, TopologyGraph, Vertex};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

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

impl ResolvedDiagnosticRoute {
    fn from_ordered(
        tester: &str,
        target: &str,
        kind: DiagnosticRouteKind,
        route_id: Option<String>,
        ordered: OrderedPath<'_>,
    ) -> Self {
        Self {
            tester: tester.to_string(),
            target: target.to_string(),
            kind,
            route_id,
            traversed_nodes: ordered.nodes.into_iter().map(str::to_string).collect(),
            traversed_networks: ordered.networks.into_iter().map(str::to_string).collect(),
            traversed_links: ordered.links.into_iter().map(str::to_string).collect(),
            translation_nodes: ordered
                .translations
                .into_iter()
                .map(|(n, _, _)| n.to_string())
                .collect(),
        }
    }

    fn unrouted(tester: &str, target: &str, route_id: Option<String>) -> Self {
        Self {
            tester: tester.to_string(),
            target: target.to_string(),
            kind: DiagnosticRouteKind::Unrouted,
            route_id,
            traversed_nodes: Vec::new(),
            traversed_networks: Vec::new(),
            traversed_links: Vec::new(),
            translation_nodes: Vec::new(),
        }
    }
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
    pub reprogramming: ReprogrammingBudgetReport,
    pub problems: Vec<Problem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TransportMedium {
    Ethernet,
    Can,
    CanFd,
    Lin,
    Other(String),
}

impl TransportMedium {
    fn from_bus_protocol(proto: BusProtocol) -> Self {
        match proto {
            BusProtocol::Can => Self::Can,
            BusProtocol::CanFd => Self::CanFd,
            BusProtocol::Lin => Self::Lin,
        }
    }

    fn label(&self) -> &str {
        match self {
            Self::Ethernet => "Ethernet/DoIP",
            Self::Can => "CAN/CAN-TP",
            Self::CanFd => "CAN-FD/CAN-TP",
            Self::Lin => "LIN",
            Self::Other(tech) => tech.as_str(),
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
    graph: TopologyGraph<'a>,
    edge_media: Vec<Option<TransportMedium>>,
}

fn classify_tech(tech: &str) -> Option<TransportMedium> {
    let lower = tech.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if is_ethernet(&lower) {
        Some(TransportMedium::Ethernet)
    } else if let Some(proto) = BusProtocol::from_technology(&lower) {
        Some(TransportMedium::from_bus_protocol(proto))
    } else {
        Some(TransportMedium::Other(lower))
    }
}

fn classify_network(net: &Network) -> Option<TransportMedium> {
    if net.is_ethernet() {
        return Some(TransportMedium::Ethernet);
    }
    match net.bus_protocol() {
        Some(proto) => Some(TransportMedium::from_bus_protocol(proto)),
        None => net.technology.as_deref().and_then(classify_tech),
    }
}

fn classify_link(
    link: &Link,
    net_opt: Option<&Network>,
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
) -> Option<TransportMedium> {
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
        if let Some(med) = classify_tech(tech) {
            return Some(med);
        }
    }
    if let Some(to_node) = link.to_node.as_deref() {
        if let Some(tech) = port_tech(to_node, link.to_port.as_deref()) {
            if let Some(med) = classify_tech(tech) {
                return Some(med);
            }
        }
    }
    None
}

impl<'a> DiagTopology<'a> {
    fn build(
        project: &'a LoadedProject,
        nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
        networks_by_id: &BTreeMap<&'a str, &'a Sourced<Network>>,
    ) -> Self {
        let graph = TopologyGraph::build(project);
        let links_by_id: BTreeMap<&str, &Link> = project
            .links
            .iter()
            .map(|s| (s.item.id.as_str(), &s.item))
            .collect();

        let edge_media = graph
            .edges
            .iter()
            .map(|edge| {
                let net_id = edge.network_id.or(match (edge.from, edge.to) {
                    (Vertex::Network(net), _) | (_, Vertex::Network(net)) => Some(net),
                    _ => None,
                });
                let net_ref = net_id.and_then(|id| networks_by_id.get(id).map(|s| &s.item));
                if let Some(link) = links_by_id.get(edge.link_id) {
                    classify_link(link, net_ref, nodes_by_id)
                } else {
                    net_ref.and_then(classify_network)
                }
            })
            .collect();

        Self { graph, edge_media }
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
            let edge = &self.graph.edges[idx];
            let edge_medium = self.edge_media[idx].as_ref();
            if let Vertex::Node(node_id) = cur {
                if let (Some(in_medium), Some(out_medium)) =
                    (prev_medium_at_node.as_ref(), edge_medium)
                {
                    if in_medium != out_medium {
                        translations.push((node_id, in_medium.clone(), out_medium.clone()));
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
                    if let Some(med) = edge_medium {
                        prev_medium_at_node = Some(med.clone());
                    }
                }
                Vertex::Network(net_id) => {
                    if seen_nets.insert(net_id) {
                        networks.push(net_id);
                    }
                    if let Some(med) = edge_medium {
                        prev_medium_at_node = Some(med.clone());
                    }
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
        match self.graph.shortest_path_edges(from_node, to_node, |_| true).1 {
            ShortestEdges::Unreachable => ShortestDiagPath::Unreachable,
            ShortestEdges::Ambiguous => ShortestDiagPath::Ambiguous,
            ShortestEdges::Unique(edges) => {
                ShortestDiagPath::Unique(self.build_ordered_path(from_node, &edges))
            }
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

        let (current, mut ordered_edges, mut used_links, mut visited_vertices) = match self
            .graph
            .walk_explicit_hops("DiagnosticRoute", &route.id, tester_node, &route.path, true)
        {
            ExplicitHopWalk::Reached {
                end,
                ordered_edges,
                used_links,
                visited_vertices,
                ..
            } => (end, ordered_edges, used_links, visited_vertices),
            ExplicitHopWalk::Invalid(msg) => return ExplicitDiagOutcome::Invalid(msg),
            ExplicitHopWalk::SkippedDangling => return ExplicitDiagOutcome::SkippedDangling,
        };

        match current {
            Vertex::Node(end_node) if end_node == target_node => {
                ExplicitDiagOutcome::Valid(self.build_ordered_path(tester_node, &ordered_edges))
            }
            Vertex::Node(end_node) => ExplicitDiagOutcome::Invalid(format!(
                "DiagnosticRoute '{}' ends at Node '{}' instead of target Node '{}'",
                route.id, end_node, target_node
            )),
            Vertex::Network(net_id) => {
                let edge_idx = match self.graph.resolve_unique_attachment(
                    "DiagnosticRoute",
                    &route.id,
                    target_node,
                    net_id,
                    &mut used_links,
                    format!(
                        "DiagnosticRoute '{}' ends at Network '{}' which is not connected to target Node '{}'",
                        route.id, net_id, target_node
                    ),
                ) {
                    Ok(idx) => idx,
                    Err(msg) => return ExplicitDiagOutcome::Invalid(msg),
                };
                let next = Vertex::Node(target_node);
                if !visited_vertices.insert(next) {
                    return ExplicitDiagOutcome::Invalid(format!(
                        "explicit DiagnosticRoute '{}' revisits {} along a cyclic path",
                        route.id, next
                    ));
                }
                ordered_edges.push(edge_idx);
                ExplicitDiagOutcome::Valid(self.build_ordered_path(tester_node, &ordered_edges))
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

fn check_v2_gate(project: &LoadedProject, problems: &mut Vec<Problem>) -> bool {
    if project.manifest.supports_v2_packing() {
        return true;
    }
    for node in &project.nodes {
        if node.item.diagnostics.is_some() {
            push_error(
                problems,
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
            problems,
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
    false
}

fn validate_node_diagnostics<'a>(
    project: &'a LoadedProject,
    problems: &mut Vec<Problem>,
) -> (Vec<&'a Sourced<Node>>, Vec<&'a Sourced<Node>>) {
    let mut doip_addresses: BTreeMap<u16, Vec<&'a Sourced<Node>>> = BTreeMap::new();
    let mut testers: Vec<&'a Sourced<Node>> = Vec::new();
    let mut targets: Vec<&'a Sourced<Node>> = Vec::new();

    for node in &project.nodes {
        let Some(diag) = node.item.diagnostics.as_ref() else {
            continue;
        };
        let line = node.span.map(|s| s.start_line);

        if diag.role == DiagnosticRole::Tester {
            if node.item.kind != NodeKind::Ecu {
                push_error(
                    problems,
                    &node.file,
                    line,
                    &node.item.id,
                    "invalid_diagnostics_config",
                    format!(
                        "Diagnostic Tester Node '{}' must have kind 'ecu' (got '{}')",
                        node.item.id,
                        node.item.kind.as_str()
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
                problems,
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
                    problems,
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
                    problems,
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
                        problems,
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
                        problems,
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
            validate_string_catalog(&uds.services, "uds.services", node, problems);
            validate_string_catalog(&uds.sessions, "uds.sessions", node, problems);
            validate_string_catalog(&uds.security_levels, "uds.security_levels", node, problems);
        }

        if let Some(reprog) = diag.reprogramming.as_ref() {
            if diag.role == DiagnosticRole::Tester {
                push_error(
                    problems,
                    &node.file,
                    line,
                    &node.item.id,
                    "invalid_diagnostics_config",
                    format!(
                        "Diagnostic Tester Node '{}' cannot declare diagnostics.reprogramming",
                        node.item.id
                    ),
                );
            }
            if !reprog.image_mb.is_finite() || reprog.image_mb <= 0.0 {
                push_error(
                    problems,
                    &node.file,
                    line,
                    &node.item.id,
                    "invalid_numeric_value",
                    format!(
                        "field 'diagnostics.reprogramming.image_mb' on '{}' must be a finite positive number (got {})",
                        node.item.id, reprog.image_mb
                    ),
                );
            }
            if !reprog.max_time_min.is_finite() || reprog.max_time_min <= 0.0 {
                push_error(
                    problems,
                    &node.file,
                    line,
                    &node.item.id,
                    "invalid_numeric_value",
                    format!(
                        "field 'diagnostics.reprogramming.max_time_min' on '{}' must be a finite positive number (got {})",
                        node.item.id, reprog.max_time_min
                    ),
                );
            }
        }
    }

    for (addr, holders) in doip_addresses {
        if holders.len() > 1 {
            let first_id = &holders[0].item.id;
            for dup in &holders[1..] {
                push_error(
                    problems,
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

    testers.sort_by(|a, b| a.item.id.cmp(&b.item.id));
    targets.sort_by(|a, b| a.item.id.cmp(&b.item.id));
    (testers, targets)
}

fn index_explicit_routes<'a>(
    project: &'a LoadedProject,
    nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
    problems: &mut Vec<Problem>,
) -> BTreeMap<(&'a str, &'a str), Vec<&'a Sourced<DiagnosticRoute>>> {
    let mut explicit_by_pair: BTreeMap<(&'a str, &'a str), Vec<&'a Sourced<DiagnosticRoute>>> =
        BTreeMap::new();
    for route in &project.diagnostic_routes {
        let r = &route.item;
        let line = route.span.map(|s| s.start_line);
        let mut endpoints_ok = true;

        if r.tester == r.target {
            endpoints_ok = false;
            push_error(
                problems,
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
                    problems,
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
                    problems,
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
                    problems,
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

    explicit_by_pair
}

fn check_translations<'a>(
    tester_id: &'a str,
    target_id: &'a str,
    ordered: &OrderedPath<'a>,
    nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
    reported_translation_errors: &mut BTreeSet<(&'a str, &'a str, &'a str)>,
    problems: &mut Vec<Problem>,
) {
    for (hop_node_id, in_med, out_med) in &ordered.translations {
        let hop_node_id = *hop_node_id;
        let Some(hop_node) = nodes_by_id.get(hop_node_id) else {
            continue;
        };
        let ok_role = hop_node
            .item
            .diagnostics
            .as_ref()
            .is_some_and(|d| matches!(d.role, DiagnosticRole::Gateway | DiagnosticRole::Edge));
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

fn resolve_diagnostic_routes<'a>(
    project: &'a LoadedProject,
    testers: &[&'a Sourced<Node>],
    targets: &[&'a Sourced<Node>],
    explicit_by_pair: &BTreeMap<(&'a str, &'a str), Vec<&'a Sourced<DiagnosticRoute>>>,
    nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
    networks_by_id: &BTreeMap<&'a str, &'a Sourced<Network>>,
    problems: &mut Vec<Problem>,
) -> Vec<ResolvedDiagnosticRoute> {
    let topology = DiagTopology::build(project, nodes_by_id, networks_by_id);
    let mut resolved_routes = Vec::new();
    let mut reported_translation_errors: BTreeSet<(&str, &str, &str)> = BTreeSet::new();

    for tester in testers {
        let tester_id = tester.item.id.as_str();
        for target in targets {
            let target_id = target.item.id.as_str();
            if let Some(explicit_list) = explicit_by_pair.get(&(tester_id, target_id)) {
                let first = explicit_list[0];
                let route_id = Some(first.item.id.clone());
                match topology.validate_explicit_route(&first.item, tester_id, target_id) {
                    ExplicitDiagOutcome::Valid(ordered) => {
                        check_translations(
                            tester_id,
                            target_id,
                            &ordered,
                            nodes_by_id,
                            &mut reported_translation_errors,
                            problems,
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute::from_ordered(
                            tester_id,
                            target_id,
                            DiagnosticRouteKind::Explicit,
                            route_id,
                            ordered,
                        ));
                    }
                    ExplicitDiagOutcome::Invalid(msg) => {
                        push_error(
                            problems,
                            &first.file,
                            first.span.map(|s| s.start_line),
                            &first.item.id,
                            "invalid_diagnostic_route",
                            msg,
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute::unrouted(
                            tester_id, target_id, route_id,
                        ));
                    }
                    ExplicitDiagOutcome::SkippedDangling => {
                        resolved_routes.push(ResolvedDiagnosticRoute::unrouted(
                            tester_id, target_id, route_id,
                        ));
                    }
                }
            } else {
                match topology.shortest_path(tester_id, target_id) {
                    ShortestDiagPath::Unique(ordered) => {
                        check_translations(
                            tester_id,
                            target_id,
                            &ordered,
                            nodes_by_id,
                            &mut reported_translation_errors,
                            problems,
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute::from_ordered(
                            tester_id,
                            target_id,
                            DiagnosticRouteKind::Inferred,
                            None,
                            ordered,
                        ));
                    }
                    ShortestDiagPath::Ambiguous => {
                        push_error(
                            problems,
                            &target.file,
                            target.span.map(|s| s.start_line),
                            target_id,
                            "ambiguous_diagnostic_route",
                            format!(
                                "Diagnostic path from Tester '{tester_id}' to target Node '{target_id}' has multiple equal shortest paths; declare an explicit DiagnosticRoute in allocations/"
                            ),
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute::unrouted(
                            tester_id, target_id, None,
                        ));
                    }
                    ShortestDiagPath::Unreachable => {
                        push_error(
                            problems,
                            &target.file,
                            target.span.map(|s| s.start_line),
                            target_id,
                            "diagnostic_target_unreachable",
                            format!(
                                "Diagnostic target Node '{target_id}' is unreachable from Tester '{tester_id}'"
                            ),
                        );
                        resolved_routes.push(ResolvedDiagnosticRoute::unrouted(
                            tester_id, target_id, None,
                        ));
                    }
                }
            }
        }
    }

    resolved_routes
}

fn derive_and_validate_cantp_rows<'a>(
    project: &'a LoadedProject,
    testers: &[&'a Sourced<Node>],
    targets: &[&'a Sourced<Node>],
    resolved_routes: &[ResolvedDiagnosticRoute],
    nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
    networks_by_id: &BTreeMap<&'a str, &'a Sourced<Network>>,
    problems: &mut Vec<Problem>,
) -> Vec<DerivedDiagnosticCanRow> {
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

    let mut routed_can_nets_by_node: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for route in resolved_routes {
        for net_id in &route.traversed_networks {
            if let Some(net) = networks_by_id.get(net_id.as_str()) {
                if matches!(
                    net.item.bus_protocol(),
                    Some(BusProtocol::Can | BusProtocol::CanFd)
                ) {
                    routed_can_nets_by_node
                        .entry(route.target.as_str())
                        .or_default()
                        .insert(net.item.id.as_str());
                    routed_can_nets_by_node
                        .entry(route.tester.as_str())
                        .or_default()
                        .insert(net.item.id.as_str());
                }
            }
        }
    }

    let mut derived_can_rows = Vec::new();
    for diag_node in testers.iter().chain(targets.iter()) {
        let Some(cantp) = diag_node
            .item
            .diagnostics
            .as_ref()
            .and_then(|d| d.cantp.as_ref())
        else {
            continue;
        };
        let node_id = diag_node.item.id.as_str();
        let attached = node_attached_can_nets
            .get(node_id)
            .cloned()
            .unwrap_or_default();
        let active_nets: BTreeSet<&str> = match routed_can_nets_by_node.get(node_id) {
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
                        node_id: node_id.to_string(),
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
                    problems,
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
        if group.len() <= 1
            || group
                .iter()
                .all(|r| r.kind == DiagnosticCanIdKind::FunctionalRequest)
        {
            continue;
        }
        let distinct_nodes: BTreeSet<&str> = group.iter().map(|r| r.node_id.as_str()).collect();
        if distinct_nodes.len() <= 1 {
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
                    problems,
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

    derived_can_rows
}

fn link_nominal_capacity_mbps(
    link: &Link,
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
) -> Option<f64> {
    if let Some(cap) = link.max_bandwidth_mbps.filter(|c| c.is_finite() && *c >= 0.0) {
        return Some(cap);
    }
    let port_cap = |node_id: &str, port_id: Option<&str>| -> Option<f64> {
        let port_id = port_id?;
        let node = nodes_by_id.get(node_id)?;
        let port = node.item.ports.iter().find(|p| p.id == port_id)?;
        port.max_bandwidth_mbps
            .or_else(|| port.can_fd.as_ref().map(|fd| fd.data_bitrate_kbps / 1000.0))
            .filter(|c| c.is_finite() && *c >= 0.0)
    };
    let mut best: Option<f64> = None;
    for cap in [
        port_cap(&link.from_node, link.from_port.as_deref()),
        link.to_node
            .as_deref()
            .and_then(|to| port_cap(to, link.to_port.as_deref())),
    ]
    .into_iter()
    .flatten()
    {
        best = Some(best.map_or(cap, |cur| cur.min(cap)));
    }
    best
}

fn route_bottleneck(
    route: &ResolvedDiagnosticRoute,
    networks_by_id: &BTreeMap<&str, &Sourced<Network>>,
    links_by_id: &BTreeMap<&str, &Link>,
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
) -> Option<(ReprogrammingBottleneckKind, String, f64)> {
    const TIE_EPS: f64 = 1e-12;
    let mut best: Option<(ReprogrammingBottleneckKind, String, f64)> = None;

    let mut consider = |kind: ReprogrammingBottleneckKind, id: &str, cap: f64| match &best {
        None => best = Some((kind, id.to_string(), cap)),
        Some((best_kind, _, best_cap)) => {
            if cap < *best_cap - TIE_EPS
                || ((cap - *best_cap).abs() <= TIE_EPS
                    && kind == ReprogrammingBottleneckKind::Network
                    && *best_kind == ReprogrammingBottleneckKind::Link)
            {
                best = Some((kind, id.to_string(), cap));
            }
        }
    };

    for net_id in &route.traversed_networks {
        if let Some(net) = networks_by_id.get(net_id.as_str()) {
            if let Some(cap) = net
                .item
                .capacity_mbps()
                .filter(|c| c.is_finite() && *c >= 0.0)
            {
                consider(ReprogrammingBottleneckKind::Network, net_id, cap);
            }
        }
    }

    for link_id in &route.traversed_links {
        if let Some(link) = links_by_id.get(link_id.as_str()) {
            if let Some(cap) = link_nominal_capacity_mbps(link, nodes_by_id) {
                consider(ReprogrammingBottleneckKind::Link, link_id, cap);
            }
        }
    }

    best
}

fn evaluate_reprogramming_budget(
    project: &LoadedProject,
    targets: &[&Sourced<Node>],
    routes: &[ResolvedDiagnosticRoute],
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
    networks_by_id: &BTreeMap<&str, &Sourced<Network>>,
    problems: &mut Vec<Problem>,
) -> ReprogrammingBudgetReport {
    let efficiency = project.manifest.budgets.reprogramming_efficiency();
    let (warning_pct, error_pct) = project.manifest.budgets.reprogramming_thresholds();
    let efficiency_valid = efficiency.is_finite() && efficiency > 0.0 && efficiency <= 1.0;
    let thresholds = BudgetThresholds::valid(warning_pct, error_pct);

    let links_by_id: BTreeMap<&str, &Link> = project
        .links
        .iter()
        .map(|s| (s.item.id.as_str(), &s.item))
        .collect();

    let mut nodes_report = BTreeMap::new();

    for target in targets {
        let Some(reprog) = target
            .item
            .diagnostics
            .as_ref()
            .and_then(|d| d.reprogramming.as_ref())
        else {
            continue;
        };
        let target_id = target.item.id.as_str();
        let line = target.span.map(|s| s.start_line);

        let inputs_valid = reprog.image_mb.is_finite()
            && reprog.image_mb > 0.0
            && reprog.max_time_min.is_finite()
            && reprog.max_time_min > 0.0;

        let target_routes: Vec<&ResolvedDiagnosticRoute> =
            routes.iter().filter(|r| r.target == target_id).collect();
        let routed: Vec<&ResolvedDiagnosticRoute> = target_routes
            .iter()
            .copied()
            .filter(|r| r.kind != DiagnosticRouteKind::Unrouted)
            .collect();

        if !inputs_valid {
            nodes_report.insert(
                target_id.to_string(),
                ReprogrammingNodeBudget {
                    node_id: target_id.to_string(),
                    tester_id: routed.first().map(|r| r.tester.clone()),
                    route_id: routed.first().and_then(|r| r.route_id.clone()),
                    image_mb: reprog.image_mb,
                    max_time_min: reprog.max_time_min,
                    efficiency,
                    bottleneck_kind: None,
                    bottleneck_id: None,
                    bottleneck_mbps: None,
                    estimated_time_min: None,
                    margin_min: None,
                    utilization_pct: None,
                    status: CheckStatus::Error,
                },
            );
            continue;
        }

        if routed.is_empty() {
            let status = if target_routes.is_empty() {
                CheckStatus::Warning
            } else {
                // Diagnostic reachability/routing already emitted an Error problem.
                CheckStatus::Error
            };
            nodes_report.insert(
                target_id.to_string(),
                ReprogrammingNodeBudget {
                    node_id: target_id.to_string(),
                    tester_id: target_routes.first().map(|r| r.tester.clone()),
                    route_id: target_routes.first().and_then(|r| r.route_id.clone()),
                    image_mb: reprog.image_mb,
                    max_time_min: reprog.max_time_min,
                    efficiency,
                    bottleneck_kind: None,
                    bottleneck_id: None,
                    bottleneck_mbps: None,
                    estimated_time_min: None,
                    margin_min: None,
                    utilization_pct: None,
                    status,
                },
            );
            continue;
        }

        // Choose conservative worst-case (lowest bottleneck capacity) routed path across Testers.
        let mut chosen_route = routed[0];
        let mut chosen_bottleneck =
            route_bottleneck(chosen_route, networks_by_id, &links_by_id, nodes_by_id);
        for &candidate in &routed[1..] {
            let cand_bn = route_bottleneck(candidate, networks_by_id, &links_by_id, nodes_by_id);
            let replace = match (&chosen_bottleneck, &cand_bn) {
                (None, Some(_)) => true,
                (Some((_, _, cur_cap)), Some((_, _, cand_cap))) => *cand_cap < *cur_cap,
                _ => false,
            };
            if replace {
                chosen_route = candidate;
                chosen_bottleneck = cand_bn;
            }
        }

        let Some((bn_kind, bn_id, bn_mbps)) = chosen_bottleneck else {
            problems.push(Problem {
                code: "reprogramming_capacity_unknown".to_string(),
                severity: Severity::Warning,
                message: format!(
                    "Node '{target_id}' declares reprogramming ({:.2} MB, max {:.2} min) but no traversed Network or Link on diagnostic path from Tester '{}' specifies nominal bandwidth capacity",
                    reprog.image_mb, reprog.max_time_min, chosen_route.tester
                ),
                file: Some(target.file.clone()),
                line,
                entity_id: Some(target_id.to_string()),
            });
            nodes_report.insert(
                target_id.to_string(),
                ReprogrammingNodeBudget {
                    node_id: target_id.to_string(),
                    tester_id: Some(chosen_route.tester.clone()),
                    route_id: chosen_route.route_id.clone(),
                    image_mb: reprog.image_mb,
                    max_time_min: reprog.max_time_min,
                    efficiency,
                    bottleneck_kind: None,
                    bottleneck_id: None,
                    bottleneck_mbps: None,
                    estimated_time_min: None,
                    margin_min: None,
                    utilization_pct: None,
                    status: CheckStatus::Warning,
                },
            );
            continue;
        };

        if bn_mbps == 0.0 {
            let mut status = CheckStatus::Ok;
            if let Some((code, sev)) = resolve_zero_capacity_breach(
                project,
                "reprogramming_budget_warning",
                "reprogramming_budget_exceeded",
            ) {
                status = severity_to_status(sev);
                problems.push(Problem {
                    code: code.to_string(),
                    severity: sev,
                    message: format!(
                        "Node '{target_id}' reprogramming ({:.2} MB, max {:.2} min) traverses zero-capacity {} '{bn_id}'",
                        reprog.image_mb,
                        reprog.max_time_min,
                        bn_kind.display_name()
                    ),
                    file: Some(target.file.clone()),
                    line,
                    entity_id: Some(target_id.to_string()),
                });
            }
            nodes_report.insert(
                target_id.to_string(),
                ReprogrammingNodeBudget {
                    node_id: target_id.to_string(),
                    tester_id: Some(chosen_route.tester.clone()),
                    route_id: chosen_route.route_id.clone(),
                    image_mb: reprog.image_mb,
                    max_time_min: reprog.max_time_min,
                    efficiency,
                    bottleneck_kind: Some(bn_kind),
                    bottleneck_id: Some(bn_id),
                    bottleneck_mbps: Some(0.0),
                    estimated_time_min: None,
                    margin_min: None,
                    utilization_pct: None,
                    status,
                },
            );
            continue;
        }

        let (estimated_time_min, margin_min, utilization_pct, mut status) = if efficiency_valid {
            let est_min = (reprog.image_mb * 8.0) / (bn_mbps * efficiency) / 60.0;
            let margin = reprog.max_time_min - est_min;
            let util = compute_pct(est_min, Some(reprog.max_time_min));
            (Some(est_min), Some(margin), util, CheckStatus::Ok)
        } else {
            (None, None, None, CheckStatus::Error)
        };

        if let (Some(th), Some(util_pct), Some(est_min)) =
            (thresholds, utilization_pct, estimated_time_min)
        {
            if let Some(breach) = resolve_utilization_breach(
                project,
                util_pct,
                th,
                "reprogramming_budget_warning",
                "reprogramming_budget_exceeded",
            ) {
                status = severity_to_status(breach.severity);
                problems.push(Problem {
                    code: breach.code.to_string(),
                    severity: breach.severity,
                    message: format!(
                        "Node '{target_id}' Reprogramming Budget utilization {util_pct:.1}% ({est_min:.2} min / {:.2} min via {} '{bn_id}' at {bn_mbps:.2} Mbps, efficiency {efficiency:.2}) exceeds {} threshold {:.1}%",
                        reprog.max_time_min,
                        bn_kind.display_name(),
                        breach.level_name,
                        breach.limit_pct
                    ),
                    file: Some(target.file.clone()),
                    line,
                    entity_id: Some(target_id.to_string()),
                });
            }
        }

        nodes_report.insert(
            target_id.to_string(),
            ReprogrammingNodeBudget {
                node_id: target_id.to_string(),
                tester_id: Some(chosen_route.tester.clone()),
                route_id: chosen_route.route_id.clone(),
                image_mb: reprog.image_mb,
                max_time_min: reprog.max_time_min,
                efficiency,
                bottleneck_kind: Some(bn_kind),
                bottleneck_id: Some(bn_id),
                bottleneck_mbps: Some(bn_mbps),
                estimated_time_min,
                margin_min,
                utilization_pct,
                status,
            },
        );
    }

    ReprogrammingBudgetReport {
        efficiency,
        warning_pct,
        error_pct,
        nodes: nodes_report,
    }
}

pub fn evaluate_diagnostics(project: &LoadedProject) -> DiagnosticsEvaluation {
    let mut problems = Vec::new();
    if !check_v2_gate(project, &mut problems) {
        return DiagnosticsEvaluation {
            routes: Vec::new(),
            derived_can_rows: Vec::new(),
            reprogramming: ReprogrammingBudgetReport::default(),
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

    let (testers, targets) = validate_node_diagnostics(project, &mut problems);
    let explicit_by_pair = index_explicit_routes(project, &nodes_by_id, &mut problems);
    let routes = resolve_diagnostic_routes(
        project,
        &testers,
        &targets,
        &explicit_by_pair,
        &nodes_by_id,
        &networks_by_id,
        &mut problems,
    );
    let derived_can_rows = derive_and_validate_cantp_rows(
        project,
        &testers,
        &targets,
        &routes,
        &nodes_by_id,
        &networks_by_id,
        &mut problems,
    );
    let reprogramming = evaluate_reprogramming_budget(
        project,
        &targets,
        &routes,
        &nodes_by_id,
        &networks_by_id,
        &mut problems,
    );

    DiagnosticsEvaluation {
        routes,
        derived_can_rows,
        reprogramming,
        problems,
    }
}
