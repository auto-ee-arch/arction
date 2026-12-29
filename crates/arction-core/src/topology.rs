use crate::model::LoadedProject;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Vertex<'a> {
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
pub(crate) struct TopologyEdge<'a> {
    pub link_id: &'a str,
    pub network_id: Option<&'a str>,
    pub from: Vertex<'a>,
    pub to: Vertex<'a>,
    /// Logical half-hop weight: 1 for Node<->Network attachment (so Node->Net->Node = 2),
    /// 2 for direct Node<->Node point-to-point Link (so 1 p2p hop == 1 shared-Network hop).
    pub weight: usize,
}

impl<'a> TopologyEdge<'a> {
    pub(crate) fn other(&self, v: Vertex<'a>) -> Option<Vertex<'a>> {
        if self.from == v {
            Some(self.to)
        } else if self.to == v {
            Some(self.from)
        } else {
            None
        }
    }
}

pub(crate) enum ShortestEdges {
    Unique(Vec<usize>),
    Ambiguous,
    Unreachable,
}

pub(crate) enum ExplicitHopWalk<'a> {
    Reached {
        end: Vertex<'a>,
        ordered_edges: Vec<usize>,
        used_links: BTreeSet<&'a str>,
        used_networks: BTreeSet<&'a str>,
        visited_vertices: BTreeSet<Vertex<'a>>,
        saw_any_link: bool,
    },
    Invalid(String),
    SkippedDangling,
}

pub(crate) struct TopologyGraph<'a> {
    pub node_ids: BTreeSet<&'a str>,
    pub network_ids: BTreeSet<&'a str>,
    pub link_ids: BTreeSet<&'a str>,
    pub edges: Vec<TopologyEdge<'a>>,
    pub adj: BTreeMap<Vertex<'a>, Vec<usize>>,
    pub edge_by_link: BTreeMap<&'a str, usize>,
}

impl<'a> TopologyGraph<'a> {
    pub(crate) fn build(project: &'a LoadedProject) -> Self {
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
                TopologyEdge {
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
                TopologyEdge {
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

    pub(crate) fn attachment_links(&self, node_id: &'a str, network_id: &'a str) -> Vec<usize> {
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

    pub(crate) fn resolve_unique_attachment(
        &self,
        route_kind: &str,
        route_id: &str,
        node_id: &'a str,
        network_id: &'a str,
        used_links: &mut BTreeSet<&'a str>,
        not_connected_msg: String,
    ) -> Result<usize, String> {
        let attach = self.attachment_links(node_id, network_id);
        match attach.as_slice() {
            [edge_idx] => {
                let edge = &self.edges[*edge_idx];
                if !used_links.insert(edge.link_id) {
                    return Err(format!(
                        "explicit {route_kind} '{route_id}' repeats Link '{}' along its path",
                        edge.link_id
                    ));
                }
                Ok(*edge_idx)
            }
            [] => Err(not_connected_msg),
            _ => Err(format!(
                "Node '{node_id}' has multiple parallel Links to Network '{network_id}'; specify the Link explicitly in {route_kind} '{route_id}'"
            )),
        }
    }

    pub(crate) fn shortest_path_edges(
        &self,
        from_node: &'a str,
        to_node: &'a str,
        permits: impl Fn(&str) -> bool,
    ) -> (usize, ShortestEdges) {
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

        let result = match path_count.get(&goal).copied().unwrap_or(0) {
            0 => ShortestEdges::Unreachable,
            1 => {
                let mut rev_edges = Vec::new();
                let mut cur = goal;
                while cur != start {
                    let (prev, edge_idx) = parent[&cur];
                    rev_edges.push(edge_idx);
                    cur = prev;
                }
                rev_edges.reverse();
                ShortestEdges::Unique(rev_edges)
            }
            _ => ShortestEdges::Ambiguous,
        };
        (dist.get(&goal).copied().unwrap_or_default(), result)
    }

    pub(crate) fn walk_explicit_hops(
        &self,
        route_kind: &str,
        route_id: &str,
        start_node: &'a str,
        path: &'a [String],
        reject_vertex_cycles: bool,
    ) -> ExplicitHopWalk<'a> {
        for hop in path {
            if !self.network_ids.contains(hop.as_str()) && !self.link_ids.contains(hop.as_str()) {
                return ExplicitHopWalk::SkippedDangling;
            }
        }

        let mut current = Vertex::Node(start_node);
        let mut last_edge_network: Option<&'a str> = None;
        let mut used_links: BTreeSet<&'a str> = BTreeSet::new();
        let mut used_networks: BTreeSet<&'a str> = BTreeSet::new();
        let mut visited_vertices: BTreeSet<Vertex<'a>> = BTreeSet::from([current]);
        let mut ordered_edges: Vec<usize> = Vec::new();
        let mut saw_any_link = false;

        for hop in path {
            let hop_str = hop.as_str();
            if let Some(&link_id) = self.link_ids.get(hop_str) {
                saw_any_link = true;
                let Some(&edge_idx) = self.edge_by_link.get(link_id) else {
                    return ExplicitHopWalk::SkippedDangling;
                };
                if !used_links.insert(link_id) {
                    return ExplicitHopWalk::Invalid(format!(
                        "explicit {route_kind} '{route_id}' repeats Link '{link_id}' along its path"
                    ));
                }
                let edge = &self.edges[edge_idx];
                let Some(next) = edge.other(current) else {
                    return ExplicitHopWalk::Invalid(format!(
                        "hop Link '{link_id}' in {route_kind} '{route_id}' is not connected to {current}"
                    ));
                };
                if reject_vertex_cycles && !visited_vertices.insert(next) {
                    return ExplicitHopWalk::Invalid(format!(
                        "explicit {route_kind} '{route_id}' revisits {next} along a cyclic path"
                    ));
                }
                if let Some(net) = edge.network_id {
                    used_networks.insert(net);
                }
                if let Vertex::Network(net) = next {
                    used_networks.insert(net);
                }
                ordered_edges.push(edge_idx);
                last_edge_network = edge.network_id;
                current = next;
            } else if let Some(&net_id) = self.network_ids.get(hop_str) {
                match current {
                    Vertex::Network(cur_net) if cur_net == net_id => {
                        used_networks.insert(net_id);
                    }
                    Vertex::Node(_) if last_edge_network == Some(net_id) => {
                        used_networks.insert(net_id);
                        last_edge_network = None;
                    }
                    Vertex::Node(cur_node) => {
                        let edge_idx = match self.resolve_unique_attachment(
                            route_kind,
                            route_id,
                            cur_node,
                            net_id,
                            &mut used_links,
                            format!(
                                "hop Network '{net_id}' in {route_kind} '{route_id}' is not directly connected to Node '{cur_node}'"
                            ),
                        ) {
                            Ok(idx) => idx,
                            Err(msg) => return ExplicitHopWalk::Invalid(msg),
                        };
                        let next = Vertex::Network(net_id);
                        if reject_vertex_cycles && !visited_vertices.insert(next) {
                            return ExplicitHopWalk::Invalid(format!(
                                "explicit {route_kind} '{route_id}' revisits {next} along a cyclic path"
                            ));
                        }
                        used_networks.insert(net_id);
                        ordered_edges.push(edge_idx);
                        last_edge_network = None;
                        current = next;
                    }
                    Vertex::Network(cur_net) => {
                        return ExplicitHopWalk::Invalid(format!(
                            "hop Network '{net_id}' in {route_kind} '{route_id}' is not directly connected to Network '{cur_net}' without gateway Links"
                        ));
                    }
                }
            }
        }

        ExplicitHopWalk::Reached {
            end: current,
            ordered_edges,
            used_links,
            used_networks,
            visited_vertices,
            saw_any_link,
        }
    }
}
