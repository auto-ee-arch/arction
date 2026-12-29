use super::*;

fn interface_period_ms(iface: &Interface) -> f64 {
    if let Some(hz) = iface.rate_hz.filter(|v| v.is_finite() && *v > 0.0) {
        return 1000.0 / hz;
    }
    if let Some(pb) = iface.payload_bytes.filter(|&n| n > 0) {
        let (_, peak_hz) = iface.pdu_rate_hz(Some(pb));
        if peak_hz.is_finite() && peak_hz > 0.0 {
            return 1000.0 / peak_hz;
        }
    }
    if let Some(lat) = iface.max_latency_ms.filter(|v| v.is_finite() && *v > 0.0) {
        return lat;
    }
    f64::INFINITY
}

pub(super) fn candidates<'a>(
    project: &'a LoadedProject,
    options: &PackOptions,
    unpacked_list: &[UnpackedInterface],
) -> Result<Vec<&'a Interface>, PackError> {
    let iface_by_id: BTreeMap<&str, &Interface> = project
        .interfaces
        .iter()
        .map(|i| (i.item.id.as_str(), &i.item))
        .collect();

    let filter_set: Option<BTreeSet<String>> = options
        .interface_ids
        .as_ref()
        .filter(|ids| !ids.is_empty())
        .map(|ids| ids.iter().cloned().collect());
    if let Some(ref wanted) = filter_set {
        for id in wanted {
            if !iface_by_id.contains_key(id.as_str()) {
                return Err(PackError::UnknownInterface {
                    interface_id: id.clone(),
                });
            }
        }
    }

    let mut candidate_ifaces: Vec<&Interface> = unpacked_list
        .iter()
        .filter(|u| {
            filter_set
                .as_ref()
                .is_none_or(|wanted| wanted.contains(&u.interface_id))
        })
        .filter_map(|u| iface_by_id.get(u.interface_id.as_str()).copied())
        .collect();

    candidate_ifaces.sort_by(|a, b| {
        interface_period_ms(a)
            .total_cmp(&interface_period_ms(b))
            .then_with(|| a.id.cmp(&b.id))
    });

    Ok(candidate_ifaces)
}

impl<'a> Planner<'a> {
    pub(super) fn new(
        project: &'a LoadedProject,
        routes: &BTreeMap<String, ResolvedInterfaceRoute>,
        target_file: String,
    ) -> Self {
        let fn_to_node: BTreeMap<&str, &str> = project
            .function_allocations
            .iter()
            .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
            .collect();
        let networks_by_id: BTreeMap<&str, &Network> = project
            .networks
            .iter()
            .map(|n| (n.item.id.as_str(), &n.item))
            .collect();
        let eth_networks: BTreeMap<&str, Option<&crate::model::Ethernet>> = project
            .networks
            .iter()
            .filter(|n| n.item.is_ethernet())
            .map(|n| (n.item.id.as_str(), n.item.ethernet.as_ref()))
            .collect();
        let links_by_id: BTreeMap<&str, &Link> = project
            .links
            .iter()
            .map(|l| (l.item.id.as_str(), &l.item))
            .collect();
        let node_kinds: BTreeMap<&str, NodeKind> = project
            .nodes
            .iter()
            .map(|n| (n.item.id.as_str(), n.item.kind))
            .collect();
        let port_networks = project.port_networks();
        let eth_links =
            classify_ethernet_links(project, &eth_networks, &links_by_id, &port_networks);
        let coverage = PackingCompletenessIndex::build(project);
        let pdu_lengths: BTreeMap<String, Option<u64>> = project
            .pdus
            .iter()
            .map(|p| (p.item.id.clone(), p.item.length_bytes))
            .collect();

        let allocator = IdAllocator::new(project, routes);

        Self {
            project,
            fn_to_node,
            networks_by_id,
            links_by_id,
            port_networks,
            eth_links,
            node_kinds,
            coverage,
            pdu_lengths,
            allocator,
            pending_lin_slots: BTreeMap::new(),
            draft: Draft {
                target_file,
                ..Default::default()
            },
        }
    }
    pub(super) fn generate(
        mut self,
        candidate_ifaces: Vec<&Interface>,
        routes: &BTreeMap<String, ResolvedInterfaceRoute>,
    ) -> Draft {
        for iface in candidate_ifaces {
            let Some(&producer_node) = iface.producer_id().and_then(|p| self.fn_to_node.get(p))
            else {
                continue;
            };
            let route = routes
                .get(&iface.id)
                .filter(|r| r.kind != RouteKind::Unrouted);

            let Some(route) = route else {
                let msg = format!(
                    "Interface '{}' has no resolved route; carrier generation skipped",
                    iface.id
                );
                self.draft.skipped.push(SkippedPackInterface {
                    interface_id: iface.id.clone(),
                    name: iface.name.clone(),
                    reason: msg.clone(),
                });
                self.draft.conflict_messages.push(msg);
                continue;
            };

            let consumers = iface
                .consumers
                .iter()
                .filter_map(|c| self.fn_to_node.get(c.as_str()).copied())
                .filter(|&node| node != producer_node)
                .collect();
            match iface.kind {
                InterfaceKind::Signal => {
                    let bus_nets: Vec<_> = route
                        .traversed_networks
                        .iter()
                        .filter_map(|n| self.networks_by_id.get(n.as_str()).copied())
                        .filter(|n| n.bus_protocol().is_some())
                        .collect();
                    let pdus = self.signal_pdus(iface, &bus_nets);
                    self.frames(iface, route, producer_node, &pdus, &bus_nets);
                    self.sockets(iface, route, producer_node, consumers, &pdus);
                }
                InterfaceKind::Service => self.service(iface, route, producer_node, consumers),
            }
        }
        self.schedules();
        self.draft
    }
}
