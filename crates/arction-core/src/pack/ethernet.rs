use super::*;

fn ethernet_components<'a>(
    route_links: &BTreeSet<&'a str>,
    links_by_id: &BTreeMap<&'a str, &'a Link>,
    port_networks: &PortNetworks<'a>,
) -> Vec<(Option<&'a str>, BTreeSet<&'a str>)> {
    let mut incident_links: BTreeMap<SegVertex<'a>, Vec<&'a str>> = BTreeMap::new();
    for &lid in route_links {
        if let Some(vertices) = links_by_id.get(lid).and_then(|link| segment_vertices(link)) {
            for vertex in vertices {
                incident_links.entry(vertex).or_default().push(lid);
            }
        }
    }

    let mut components = Vec::new();
    let mut seen_links: BTreeSet<&'a str> = BTreeSet::new();
    // Seed named-network links first so unattached-network p2p links (effective == None)
    // merge into their adjacent Ethernet Network segment rather than splitting it.
    let mut ordered_seeds: Vec<&'a str> = route_links.iter().copied().collect();
    ordered_seeds.sort_by_key(|lid| {
        let net = links_by_id
            .get(lid)
            .and_then(|link| port_networks.effective(link));
        (net.is_none(), net.unwrap_or(""), *lid)
    });

    for seed in ordered_seeds {
        if !seen_links.insert(seed) {
            continue;
        }
        let mut comp_net = links_by_id
            .get(seed)
            .and_then(|link| port_networks.effective(link));
        let mut comp_links: BTreeSet<&'a str> = BTreeSet::new();
        let mut queue: VecDeque<&'a str> = VecDeque::new();
        comp_links.insert(seed);
        queue.push_back(seed);
        while let Some(lid) = queue.pop_front() {
            if let Some(link) = links_by_id.get(lid) {
                let Some(endpoints) = segment_vertices(link) else {
                    continue;
                };
                for vertex in endpoints {
                    if let Some(incident) = incident_links.get(&vertex) {
                        for &next_lid in incident {
                            if seen_links.contains(next_lid) {
                                continue;
                            }
                            let next_net = links_by_id
                                .get(next_lid)
                                .and_then(|l| port_networks.effective(l));
                            let compatible = match (comp_net, next_net) {
                                (Some(a), Some(b)) => a == b,
                                _ => true,
                            };
                            if compatible {
                                if comp_net.is_none() {
                                    comp_net = next_net;
                                }
                                seen_links.insert(next_lid);
                                comp_links.insert(next_lid);
                                queue.push_back(next_lid);
                            }
                        }
                    }
                }
            }
        }
        components.push((comp_net, comp_links));
    }
    components
}

impl Planner<'_> {
    pub(super) fn sockets(
        &mut self,
        iface: &Interface,
        route: &ResolvedInterfaceRoute,
        producer_node: &str,
        remote_consumer_nodes: BTreeSet<&str>,
        iface_pdus: &[String],
    ) {
        let topo = SocketTopologyContext {
            links: &self.links_by_id,
            bindings: &self.port_networks,
            eth_links: &self.eth_links,
            wires: None,
        };
        let route_links = route.traversed_links.iter()
            .filter_map(|id| self.eth_links.get(id.as_str()).copied())
            .collect();
        for pdu_id in iface_pdus {
            let uncovered_eth = self.coverage.uncovered_eth_links(
                pdu_id,
                producer_node,
                iface.vlan_id,
                route,
                &topo,
            );
            if uncovered_eth.is_empty() {
                continue;
            }

            let components =
                ethernet_components(&route_links, &self.links_by_id, &self.port_networks);
            let vlan_id = iface.vlan_id.or(route.vlan_id);

            for (comp_net, comp_links) in components {
                if comp_links.is_disjoint(&uncovered_eth) {
                    continue;
                }
                let mut comp_nodes: BTreeSet<&str> = BTreeSet::new();
                for &lid in &comp_links {
                    if let Some(link) = self.links_by_id.get(lid) {
                        comp_nodes.insert(link.from_node.as_str());
                        if let Some(to) = link.to_node.as_deref() {
                            comp_nodes.insert(to);
                        }
                    }
                }
                let ip_nodes: BTreeSet<&str> = comp_nodes
                    .iter()
                    .copied()
                    .filter(|n| self.node_kinds.get(n) != Some(&NodeKind::Switch))
                    .collect();
                let endpoint_pool = if ip_nodes.is_empty() {
                    &comp_nodes
                } else {
                    &ip_nodes
                };

                let Some(sock_provider_node) = find_first_matching_node_on_route(
                    producer_node,
                    endpoint_pool,
                    route,
                    &self.links_by_id,
                ) else {
                    self.draft.conflict_messages.push(format!(
                        "cannot determine Ethernet provider endpoint for '{}'",
                        iface.id
                    ));
                    continue;
                };

                let mut sock_consumer_nodes: BTreeSet<&str> = BTreeSet::new();
                for &c_node in &remote_consumer_nodes {
                    if let Some(ep_node) = find_first_matching_node_on_route(
                        c_node,
                        endpoint_pool,
                        route,
                        &self.links_by_id,
                    ) {
                        if crate::network_budget::segment_links_between(
                            sock_provider_node, ep_node, &comp_links, &self.links_by_id,
                        ).is_some_and(|path| !path.is_disjoint(&uncovered_eth)) {
                            sock_consumer_nodes.insert(ep_node);
                        }
                    }
                }
                if sock_consumer_nodes.is_empty() {
                    self.draft.conflict_messages.push(format!(
                        "cannot determine Ethernet consumer endpoints for '{}'",
                        iface.id
                    ));
                    continue;
                }

                let Some((prov_ip, consumer_ips)) = self.allocator.endpoint_ips(
                    sock_provider_node,
                    sock_consumer_nodes,
                    comp_net,
                    vlan_id,
                    &self.networks_by_id,
                ) else {
                    self.draft.conflict_messages.push(format!(
                        "[ip_pool_exhausted] No free IP for Interface '{}' on Network {:?}, VLAN {:?}",
                        iface.id, comp_net, vlan_id
                    ));
                    continue;
                };
                let mut consumers = Vec::with_capacity(consumer_ips.len());
                let mut port_exhausted = false;
                for (c_node, cons_ip) in consumer_ips {
                    let Some(port) = self.allocator.alloc_udp_socket_port(cons_ip) else {
                        self.draft.conflict_messages.push(format!(
                            "no free UDP L4 ports remaining on IP {cons_ip} for '{}'",
                            iface.id
                        ));
                        port_exhausted = true;
                        break;
                    };
                    consumers.push(SocketEndpoint {
                        node: c_node.to_string(),
                        ip: cons_ip.to_string(),
                        l4_port: L4Port::Fixed(port),
                    });
                }
                if port_exhausted {
                    continue;
                }

                let sock_id = alloc_entity_id(
                    "sock",
                    &iface_stem(&iface.id),
                    &mut self.allocator.used_entity_ids,
                );
                let consumer_summary: Vec<String> = consumers
                    .iter()
                    .map(|c| match c.l4_port {
                        L4Port::Fixed(p) => format!("{} ({}:{p})", c.node, c.ip),
                        L4Port::Dynamic => format!("{} ({}:dynamic)", c.node, c.ip),
                    })
                    .collect();
                let sc = SocketConnection {
                    id: sock_id.clone(),
                    name: format!("{} UDP", iface.name),
                    protocol: SocketProtocol::Udp,
                    network: comp_net.map(str::to_string),
                    vlan_id,
                    priority: iface.priority,
                    pdus: vec![pdu_id.clone()],
                    provider: SocketEndpoint {
                        node: sock_provider_node.to_string(),
                        ip: prov_ip.to_string(),
                        l4_port: L4Port::Dynamic,
                    },
                    consumers,
                    tcp: None,
                    owner: None,
                };
                self.draft.planned.push(PlannedPackEntity {
                    kind: EntityKind::SocketConnection,
                    id: sock_id,
                    name: sc.name.clone(),
                    target_file: self.draft.target_file.clone(),
                    interface_id: iface.id.clone(),
                    summary: format!(
                        "UDP {} ({}:dynamic) → {}",
                        sock_provider_node,
                        prov_ip,
                        consumer_summary.join(", ")
                    ),
                });
                self.coverage.add_socket(&sc);
                self.draft.records.push(EntityRecord::SocketConnection(sc));
            }
        }
    }
}
