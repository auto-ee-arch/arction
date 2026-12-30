mod frer;

use super::{communication::error, LoadedProject, Problem, ProblemSite};
use crate::model::GptpRole::{Master, Passive, Slave};
use crate::model::PortNetworks;
use crate::model::{CommunicationPort, Link};
use crate::problems::NetworkBudgetReport;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn validate(
    project: &LoadedProject,
    networks: &PortNetworks,
    budget: &NetworkBudgetReport,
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
            if r.item.has_frer_declarations() {
                reject(ProblemSite::from_sourced(r), &r.item.id);
            }
        }
    } else {
        validate_domains(project, networks, problems);
        validate_shaping(project, problems);
        validate_routes(project, networks, budget, problems);
    }
}

fn validate_domains(project: &LoadedProject, networks: &PortNetworks, problems: &mut Vec<Problem>) {
    enum Peer<'a> {
        Port(&'a String, &'a String),
        SharedMedium,
        MissingPort,
    }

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
                let peer = match peer {
                    Some((node, port)) => Peer::Port(node, port),
                    None if l.to_node.is_none() && l.network.is_some() => Peer::SharedMedium,
                    None => Peer::MissingPort,
                };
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
                .and_then(|(_, peer)| match peer {
                    Peer::Port(node, port) => roles.get(&(*node, *port)),
                    _ => None,
                })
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
        let domain_ports: Vec<_> = bindings
            .iter()
            .filter(|(_, (network, _))| *network == net.item.id)
            .filter_map(|(key, (_, peer))| Some((key.0, roles.get(key).copied().flatten()?, peer)))
            .collect();
        let medium_masters: Vec<_> = domain_ports
            .iter()
            .filter(|(_, role, peer)| *role == Master && matches!(peer, Peer::SharedMedium))
            .map(|(node, _, _)| *node)
            .collect();
        let mut children = BTreeMap::<_, Vec<_>>::new();
        let mut active = BTreeSet::new();
        let mut slaves = BTreeMap::new();
        for (id, role, peer) in domain_ports {
            if role == Passive {
                continue;
            }
            active.insert(id);
            if role == Slave {
                *slaves.entry(id).or_insert(0) += 1;
                let parent = match peer {
                    Peer::Port(node, port) if roles.get(&(*node, *port)) == Some(&Some(Master)) => {
                        Some(*node)
                    }
                    Peer::SharedMedium if medium_masters.len() == 1 => Some(medium_masters[0]),
                    _ => None,
                };
                if let Some(parent) = parent {
                    children.entry(parent).or_default().push(id);
                }
            }
        }
        let mut reachable = BTreeSet::new();
        let mut pending = vec![&g.grandmaster_node];
        while let Some(node) = pending.pop() {
            if reachable.insert(node) {
                pending.extend(children.remove(node).unwrap_or_default());
            }
        }
        for node in &project.nodes {
            let id = &node.item.id;
            if active.contains(id)
                && (!reachable.contains(id) || slaves.get(id).copied().unwrap_or(0) > 1)
            {
                problems.push(error(
                    ProblemSite::from_sourced(node),
                    id,
                    "invalid_gptp_role",
                    format!(
                        "Active node '{id}' needs a single clock path from grandmaster '{}' on '{}'",
                        g.grandmaster_node, net.item.id
                    ),
                ));
            }
        }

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

// Allow rounding from up to eight queue additions and the rate conversion.
fn exceeds_cbs_limit(value: f64, limit: f64) -> bool {
    value - limit > 16.0 * f64::EPSILON * limit.abs()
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
            if exceeds_cbs_limit(total, 100.0)
                || tsn.cbs.iter().any(|c| {
                    c.queue > 7
                        || !queues.insert(c.queue)
                        || !(0.0..=100.0).contains(&c.idle_slope_pct)
                })
            {
                fail("invalid_cbs","Qav needs unique queues 0–7 with nonnegative idle slopes totaling at most 100%");
            } else if let Some((link, capacity)) = capacities.get(&(&node.item.id, &port.id)) {
                if exceeds_cbs_limit(
                    port.capacity_mbps().unwrap_or(*capacity) * total / 100.0,
                    *capacity,
                ) {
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

fn validate_routes(
    project: &LoadedProject,
    networks: &PortNetworks,
    budget: &NetworkBudgetReport,
    problems: &mut Vec<Problem>,
) {
    if !project
        .interfaces
        .iter()
        .any(|i| i.item.tsn_stream.is_some())
        && !project
            .interface_routes
            .iter()
            .any(|r| r.item.has_frer_declarations())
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

    let allocations: BTreeMap<_, _> = project
        .function_allocations
        .iter()
        .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
        .collect();
    let traces = validate_streams(project, &links, &allocations, budget, problems);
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
        if !r.has_frer_declarations() {
            continue;
        }
        if interface.tsn_stream.is_none() || r.redundant_paths.is_empty() {
            fail(
                "invalid_redundant_path",
                "FRER needs a TSN Stream and at least two paths".into(),
            );
            continue;
        }
        if let Some(message) = r
            .frer
            .as_ref()
            .and_then(|cfg| frer::recovery_error(cfg, interface.rate_hz))
        {
            fail("invalid_frer_recovery", message);
        }
        if let Some((cfg, paths)) = r.frer.as_ref().zip(traces.get(r.id.as_str())) {
            let limit = f64::from(cfg.max_differential_delay_us);
            match frer::differential_delay(cfg, paths) {
                Err(message) => fail("invalid_frer_endpoints", message),
                Ok(delay) if delay - limit > 1e-9 => fail(
                    "frer_differential_delay_exceeded",
                    format!(
                        "FRER member delays differ by {delay} µs, above {limit} µs between '{}' and '{}'",
                        cfg.replication_node, cfg.elimination_node
                    ),
                ),
                _ => {}
            }
        }
        let mut seen = BTreeSet::new();
        let members: Vec<_> = budget
            .routes
            .get(&interface.id)
            .into_iter()
            .flat_map(|route| &route.tsn_paths)
            .filter(|p| p.route_id.as_ref() == Some(&r.id))
            .collect();
        for index in 0..=r.redundant_paths.len() {
            let mut matching = members.iter().filter(|m| m.member_index == index);
            let Some(path) = matching.next().filter(|_| matching.next().is_none()) else {
                fail("invalid_redundant_path",format!("Member {} must connect the same producer and consumer over an acyclic Ethernet path",index+1));
                continue;
            };
            let mut nodes = BTreeSet::new();
            for id in &path.links {
                if !eth_links.contains(id.as_str()) {
                    fail(
                        "invalid_redundant_path",
                        format!("FRER member {} requires Ethernet Links", index + 1),
                    );
                }
                let link = links[id.as_str()];
                nodes.insert(link.from_node.as_str());
                nodes.extend(link.to_node.as_deref());
            }
            for (id, code) in path
                .links
                .iter()
                .map(|l| (l.as_str(), "undeclared_shared_link"))
                .chain(nodes.into_iter().map(|n| (n, "undeclared_shared_node")))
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

fn validate_streams<'a>(
    project: &'a LoadedProject,
    links: &BTreeMap<&str, &'a Link>,
    allocations: &BTreeMap<&str, &'a str>,
    budget: &'a NetworkBudgetReport,
    problems: &mut Vec<Problem>,
) -> BTreeMap<&'a str, Vec<frer::Member<'a>>> {
    let mut traces = BTreeMap::<_, Vec<_>>::new();
    let ports: BTreeMap<_, _> = project
        .nodes
        .iter()
        .flat_map(|n| {
            n.item
                .ports
                .iter()
                .map(|port| ((n.item.id.as_str(), port.id.as_str()), port))
        })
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
        let Some(resolved) = budget.routes.get(&interface.id) else {
            continue;
        };
        for (index, path) in resolved.tsn_paths.iter().enumerate() {
            let mut here = start;
            let mut stops = vec![(Some(start), 0.0)];
            let mut cycles = Vec::new();
            let mut latency_us = 0.0;
            for id in &path.links {
                let link = links[id.as_str()];
                if let (Some(bytes), Some(cap)) = (
                    interface.payload_bytes,
                    crate::reprogramming_budget::link_nominal_capacity_mbps(link, &nodes)
                        .filter(|c| *c > 0.0),
                ) {
                    latency_us += bytes as f64 * 8.0 / cap;
                }
                let (port, next) = if here == link.from_node {
                    (
                        link.from_port.as_deref(),
                        link.to_node.as_deref().or(link.network.as_deref()),
                    )
                } else {
                    (link.to_port.as_deref(), Some(link.from_node.as_str()))
                };
                if let Some(cycle) = port
                    .and_then(|id| ports.get(&(here, id)))
                    .and_then(|p| egress_cycle(p, stream.traffic_class))
                {
                    cycles.push(cycle);
                    latency_us += f64::from(cycle);
                }
                let Some(next) = next else { break };
                here = next;
                stops.push((nodes.contains_key(here).then_some(here), latency_us));
            }
            if let Some(id) = path.route_id.as_deref() {
                traces.entry(id).or_default().push(frer::Member {
                    links: &path.links,
                    stops,
                });
            }
            // Account for two additions per Link and the unit conversions.
            let rounding = (2 * path.links.len() + 4) as f64 * f64::EPSILON;
            if let Some(limit) = interface.max_latency_ms.filter(|ms| {
                let limit_us = *ms * 1000.0;
                latency_us - limit_us > rounding * limit_us.abs()
            }) {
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
    traces
}

fn egress_cycle(port: &CommunicationPort, class: u8) -> Option<u32> {
    let qbv = port.ethernet.as_ref()?.tsn.as_ref()?.qbv.as_ref()?;
    (qbv.cycle_us > 0 && qbv.gates.iter().any(|gate| gate.queue == class)).then_some(qbv.cycle_us)
}
