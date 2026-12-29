use super::{communication::error, LoadedProject, Problem, ProblemSite};
use crate::model::GptpRole::{Master, Passive};
use crate::model::PortNetworks;
use crate::topology::ShortestEdges;
use crate::topology::{ExplicitHopWalk, TopologyGraph, Vertex};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn validate(
    project: &LoadedProject,
    networks: &PortNetworks,
    problems: &mut Vec<Problem>,
) {
    if !project.manifest.supports_v2_packing() {
        let mut reject = |site, id: &str| {
            problems.push(error(
                site,
                id,
                "requires_schema_v2",
                format!("TSN on '{id}' requires schema_version: 2"),
            ))
        };
        for n in &project.networks {
            if n.item.ethernet.as_ref().is_some_and(|e| e.gptp.is_some()) {
                reject(ProblemSite::from_sourced(n), &n.item.id);
            }
        }
        for n in &project.nodes {
            if n.item.ports.iter().any(|p| {
                p.ethernet
                    .as_ref()
                    .is_some_and(|e| e.gptp_role.is_some() || e.tsn.is_some())
            }) {
                reject(ProblemSite::from_sourced(n), &n.item.id);
            }
        }
        for i in &project.interfaces {
            if i.item.tsn_stream.is_some() {
                reject(ProblemSite::from_sourced(i), &i.item.id);
            }
        }
        for r in &project.interface_routes {
            if !r.item.redundant_paths.is_empty() || !r.item.shared_points.is_empty() {
                reject(ProblemSite::from_sourced(r), &r.item.id);
            }
        }
    } else {
        validate_domains(project, networks, problems);
        validate_shaping(project, problems);
        validate_routes(project, networks, problems);
    }
}

fn validate_domains(project: &LoadedProject, networks: &PortNetworks, problems: &mut Vec<Problem>) {
    let domains: BTreeMap<_, _> = project
        .networks
        .iter()
        .filter_map(|n| {
            Some((
                n.item.id.as_str(),
                (n, n.item.ethernet.as_ref()?.gptp.as_ref()?),
            ))
        })
        .collect();
    let mut attached = BTreeSet::new();
    let mut bindings = BTreeMap::new();
    for link in &project.links {
        let l = &link.item;
        let Some(net) = networks.effective(l) else {
            continue;
        };
        let from = l.from_port.as_ref().map(|p| (&l.from_node, p));
        let to = l.to_node.as_ref().zip(l.to_port.as_ref());
        for (port, peer) in [(from, to), (to, from)] {
            if let Some(key) = port {
                bindings.insert(key, (net, peer));
            }
        }
    }
    let mut roles = BTreeMap::new();
    for node in &project.nodes {
        let id = &node.item.id;
        for p in &node.item.ports {
            let eth = p.ethernet.as_ref();
            let role = eth.and_then(|e| e.gptp_role);
            let binding = bindings.get(&(id, &p.id));
            let domain = binding.and_then(|(net, _)| domains.get(net));
            let valid = match domain {
                Some((net, g)) if &g.grandmaster_node == id => {
                    if role == Some(Master) {
                        attached.insert(&net.item.id);
                    }
                    role == Some(Master)
                }
                Some(_) => role.is_some(),
                None => role.is_none(),
            };
            let conflict = binding
                .and_then(|(_, peer)| peer.as_ref())
                .and_then(|key| roles.get(key))
                .is_some_and(|peer| role.is_some() && role != Some(Passive) && role == *peer);
            if !valid || conflict {
                let reason = match domain {
                    None => "role requires a port attached to a gPTP Domain",
                    Some((_, g)) if &g.grandmaster_node == id && !valid => {
                        "grandmaster port must be master"
                    }
                    Some(_) if conflict => "peer roles must be complementary",
                    _ => "gPTP Domain requires a role",
                };
                problems.push(error(
                    ProblemSite::from_sourced(node),
                    id,
                    "invalid_gptp_role",
                    format!("Port '{}': {reason}", p.id),
                ));
            }
            roles.insert((id, &p.id), role);
        }
    }
    for (net, g) in domains.values() {
        if !attached.contains(&net.item.id) {
            problems.push(error(
                ProblemSite::from_sourced(net),
                &net.item.id,
                "invalid_gptp_grandmaster",
                format!(
                    "Grandmaster '{}' must have an attached master port in gPTP Domain {}",
                    g.grandmaster_node, g.domain
                ),
            ));
        }
    }
}

fn validate_shaping(project: &LoadedProject, problems: &mut Vec<Problem>) {
    let nodes = project
        .nodes
        .iter()
        .map(|n| (n.item.id.as_str(), n))
        .collect();
    let mut capacities = BTreeMap::new();
    for link in &project.links {
        let l = &link.item;
        if let Some(cap) = crate::reprogramming_budget::link_nominal_capacity_mbps(l, &nodes) {
            for key in [
                l.from_port.as_ref().map(|p| (&l.from_node, p)),
                l.to_node.as_ref().zip(l.to_port.as_ref()),
            ]
            .into_iter()
            .flatten()
            {
                capacities.insert(key, (l, cap));
            }
        }
    }
    for node in &project.nodes {
        for port in &node.item.ports {
            let Some(tsn) = port.ethernet.as_ref().and_then(|e| e.tsn.as_ref()) else {
                continue;
            };
            let mut fail = |code: &str, message: &str| {
                problems.push(error(
                    ProblemSite::from_sourced(node),
                    &node.item.id,
                    code,
                    format!("Port '{}': {message}", port.id),
                ))
            };
            let total: f64 = tsn.cbs.iter().map(|c| c.idle_slope_pct).sum();
            let mut queues = BTreeSet::new();
            if total > 100.0
                || tsn.cbs.iter().any(|c| {
                    c.queue > 7
                        || !queues.insert(c.queue)
                        || !(0.0..=100.0).contains(&c.idle_slope_pct)
                })
            {
                fail("invalid_cbs","Qav needs unique queues 0–7 with nonnegative idle slopes totaling at most 100%");
            } else if let Some((link, capacity)) = capacities.get(&(&node.item.id, &port.id)) {
                if port.capacity_mbps().unwrap_or(*capacity) * total / 100.0 > *capacity {
                    fail(
                        "tsn_capacity_exceeded",
                        &format!("Qav reservation exceeds Link '{}' capacity", link.id),
                    );
                }
            }
            if let Some(q) = &tsn.qbv {
                let mut gates: Vec<_> = q.gates.iter().collect();
                gates.sort_by_key(|g| g.open_us);
                if gates.is_empty()
                    || gates
                        .iter()
                        .any(|g| g.queue > 7 || g.open_us >= g.close_us || g.close_us > q.cycle_us)
                    || gates.windows(2).any(|w| w[0].close_us > w[1].open_us)
                {
                    fail(
                        "invalid_qbv_gates",
                        "Qbv needs non-overlapping gate windows within the cycle on queues 0–7",
                    );
                }
            }
        }
    }
}

fn validate_routes(project: &LoadedProject, networks: &PortNetworks, problems: &mut Vec<Problem>) {
    if !project
        .interfaces
        .iter()
        .any(|i| i.item.tsn_stream.is_some())
        && !project
            .interface_routes
            .iter()
            .any(|r| !r.item.redundant_paths.is_empty() || !r.item.shared_points.is_empty())
    {
        return;
    }
    let links = project
        .links
        .iter()
        .map(|l| (l.item.id.as_str(), &l.item))
        .collect();
    let ethernet = project
        .networks
        .iter()
        .filter(|n| n.item.is_ethernet())
        .map(|n| (n.item.id.as_str(), &n.item))
        .collect();
    let eth_links =
        crate::network_budget::classify_ethernet_links(project, &ethernet, &links, networks);
    let graph = TopologyGraph::build(project);
    let allocations: BTreeMap<_, _> = project
        .function_allocations
        .iter()
        .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
        .collect();
    validate_streams(project, &graph, &allocations, problems);
    for route in &project.interface_routes {
        let r = &route.item;
        let mut fail = |code: &str, message: String| {
            problems.push(error(
                ProblemSite::from_sourced(route),
                &r.id,
                code,
                message,
            ))
        };
        let Some(interface) = project
            .interfaces
            .iter()
            .map(|s| &s.item)
            .find(|i| i.id == r.interface)
        else {
            continue;
        };
        if r.redundant_paths.is_empty() && r.shared_points.is_empty() {
            continue;
        }
        let producer = interface
            .producer
            .as_deref()
            .and_then(|f| allocations.get(f));
        let consumers: BTreeSet<_> = interface
            .consumers
            .iter()
            .filter_map(|f| allocations.get(f.as_str()).copied())
            .collect();
        let Some(start) =
            producer.filter(|_| interface.tsn_stream.is_some() && !r.redundant_paths.is_empty())
        else {
            fail(
                "invalid_redundant_path",
                "FRER needs a TSN Stream, allocated producer and at least two paths".into(),
            );
            continue;
        };
        let mut target = None;
        let mut seen = BTreeSet::new();
        for (index, path) in std::iter::once(&r.path)
            .chain(&r.redundant_paths)
            .enumerate()
        {
            let ExplicitHopWalk::Reached {
                end: Vertex::Node(end),
                visited_vertices,
                used_links,
                ..
            } = graph.walk_explicit_hops("InterfaceRoute", &r.id, start, path, true)
            else {
                fail(
                    "invalid_redundant_path",
                    format!(
                        "Member {} must be a connected, acyclic path of known Links to a consumer",
                        index + 1
                    ),
                );
                continue;
            };
            if !used_links.is_subset(&eth_links) {
                fail(
                    "invalid_redundant_path",
                    format!("FRER member {} requires Ethernet Links", index + 1),
                );
            }
            if used_links.is_empty()
                || !consumers.contains(end)
                || *target.get_or_insert(end) != end
            {
                fail(
                    "invalid_redundant_path",
                    format!(
                        "Member {} must connect the same producer and consumer",
                        index + 1
                    ),
                );
            }
            let nodes = visited_vertices.iter().filter_map(|v| match v {
                Vertex::Node(id) => Some(*id),
                _ => None,
            });
            for (id, code) in used_links
                .into_iter()
                .map(|l| (l, "undeclared_shared_link"))
                .chain(nodes.map(|n| (n, "undeclared_shared_node")))
            {
                if !seen.insert(id) && !r.shared_points.iter().any(|point| point == id) {
                    fail(
                        code,
                        format!(
                            "FRER member {} shares '{id}' without a declared shared point",
                            index + 1
                        ),
                    );
                }
            }
        }
        for point in &r.shared_points {
            if !seen.contains(point.as_str()) {
                fail(
                    "invalid_redundant_path",
                    format!("Shared point '{point}' is not on any member path"),
                );
            }
        }
    }
}

fn validate_streams(
    project: &LoadedProject,
    graph: &TopologyGraph,
    allocations: &BTreeMap<&str, &str>,
    problems: &mut Vec<Problem>,
) {
    let links: BTreeMap<_, _> = project
        .links
        .iter()
        .map(|l| (l.item.id.as_str(), &l.item))
        .collect();
    let nodes: BTreeMap<_, _> = project
        .nodes
        .iter()
        .map(|n| (n.item.id.as_str(), n))
        .collect();
    for source in &project.interfaces {
        let interface = &source.item;
        let Some(stream) = &interface.tsn_stream else {
            continue;
        };
        let mut fail = |code: &str, message: String| {
            problems.push(error(
                ProblemSite::from_sourced(source),
                &interface.id,
                code,
                message,
            ))
        };
        if stream.stream_id.trim().is_empty() || stream.traffic_class > 7 {
            fail(
                "invalid_tsn_stream",
                "A TSN Stream needs a non-empty stream_id and traffic_class 0–7".into(),
            );
            continue;
        }
        let Some(&start) = interface
            .producer
            .as_deref()
            .and_then(|f| allocations.get(f))
        else {
            continue;
        };
        let mut paths = Vec::new();
        let mut uncovered: BTreeSet<_> = interface
            .consumers
            .iter()
            .filter_map(|f| allocations.get(f.as_str()).copied())
            .filter(|target| *target != start)
            .collect();
        for r in project
            .interface_routes
            .iter()
            .map(|s| &s.item)
            .filter(|r| r.interface == interface.id)
        {
            for path in std::iter::once(&r.path).chain(&r.redundant_paths) {
                if let ExplicitHopWalk::Reached {
                    ordered_edges,
                    end: Vertex::Node(target),
                    ..
                } = graph.walk_explicit_hops("InterfaceRoute", &r.id, start, path, true)
                {
                    uncovered.remove(target);
                    paths.push(ordered_edges);
                }
            }
        }
        for target in uncovered {
            if let (_, ShortestEdges::Unique(edges)) =
                graph.shortest_path_edges(start, target, |_| true)
            {
                paths.push(edges);
            }
        }
        for (index, path) in paths.iter().enumerate() {
            let mut here = Vertex::Node(start);
            let mut cycles = Vec::new();
            let mut latency_us = 0.0;
            for &idx in path {
                let edge = &graph.edges[idx];
                let link = links[edge.link_id];
                if let (Some(bytes), Some(cap)) = (
                    interface.payload_bytes,
                    crate::reprogramming_budget::link_nominal_capacity_mbps(link, &nodes)
                        .filter(|c| *c > 0.0),
                ) {
                    latency_us += bytes as f64 * 8.0 / cap;
                }
                let from = here;
                let Some(next) = edge.other(here) else { break };
                here = next;
                let Vertex::Node(node) = from else { continue };
                let port = if from == edge.from {
                    &link.from_port
                } else {
                    &link.to_port
                };
                let qbv = port
                    .as_ref()
                    .and_then(|id| nodes[node].item.ports.iter().find(|p| &p.id == id))
                    .and_then(|p| p.ethernet.as_ref())
                    .and_then(|e| e.tsn.as_ref())
                    .and_then(|t| t.qbv.as_ref());
                if let Some(q) = qbv.filter(|q| {
                    q.cycle_us > 0 && q.gates.iter().any(|g| g.queue == stream.traffic_class)
                }) {
                    cycles.push(q.cycle_us);
                }
            }
            latency_us += cycles.iter().copied().map(f64::from).sum::<f64>();
            if let Some(limit) = interface
                .max_latency_ms
                .filter(|ms| latency_us > *ms * 1000.0)
            {
                fail(
                    "tsn_latency_exceeded",
                    format!(
                        "Path {}: deterministic latency {} ms exceeds {limit} ms",
                        index + 1,
                        latency_us / 1000.0
                    ),
                );
            }
            let longest = cycles.iter().max().copied().unwrap_or_default();
            if cycles.iter().any(|&cycle| {
                !longest.is_multiple_of(cycle)
                    || interface.rate_hz.filter(|hz| *hz > 0.0).is_some_and(|hz| {
                        let count = 1e6 / hz / f64::from(cycle);
                        count.round() < 1.0 || (count - count.round()).abs() > 1e-8
                    })
            }) {
                fail(
                    "incompatible_qbv_cycle",
                    format!(
                        "Path {}: Qbv cycles must divide the longest cycle and stream period",
                        index + 1
                    ),
                );
            }
        }
    }
}
