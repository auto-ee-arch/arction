use super::*;

impl Planner<'_> {
    pub(super) fn service(
        &mut self,
        iface: &Interface,
        route: &ResolvedInterfaceRoute,
        producer_node: &str,
        remote_consumer_nodes: BTreeSet<&str>,
    ) {
        let eth_net = route
            .traversed_networks
            .iter()
            .map(String::as_str)
            .find(|nid| {
                self.networks_by_id
                    .get(nid)
                    .is_some_and(|net| net.is_ethernet())
            });
        let vlan_id = iface.vlan_id.or(route.vlan_id);
        if remote_consumer_nodes.is_empty() {
            return;
        }
        let topo = SocketTopologyContext {
            links: &self.links_by_id,
            bindings: &self.port_networks,
            eth_links: &self.eth_links,
            wires: None,
        };
        if !topo.service_reachable(
            route,
            eth_net,
            iface.vlan_id,
            producer_node,
            remote_consumer_nodes.iter().copied(),
        ) {
            let reason = format!(
                "Service '{}' needs an Ethernet path to every consumer",
                iface.id
            );
            self.draft.conflict_messages.push(reason.clone());
            self.draft.skipped.push(SkippedPackInterface {
                interface_id: iface.id.clone(),
                name: iface.name.clone(),
                reason,
            });
            return;
        }
        let Some((service_id, instance_id)) = self.allocator.alloc_someip_service_id() else {
            self.draft.conflict_messages.push(format!(
                "no free SOME/IP (service_id, instance_id) pairs remaining for '{}'",
                iface.id
            ));
            return;
        };
        let Some((prov_ip, consumer_ips)) = self.allocator.endpoint_ips(
            producer_node,
            remote_consumer_nodes,
            eth_net,
            vlan_id,
            &self.networks_by_id,
        ) else {
            self.draft.conflict_messages.push(format!(
                "[ip_pool_exhausted] No free IP for Interface '{}' on Network {:?}, VLAN {:?}",
                iface.id, eth_net, vlan_id
            ));
            return;
        };
        let Some(prov_port) = self.allocator.alloc_someip_port(prov_ip) else {
            self.draft.conflict_messages.push(format!(
                "no free UDP L4 ports remaining on IP {prov_ip} for Service '{}'",
                iface.id
            ));
            return;
        };
        let consumers: Vec<ServiceEndpoint> = consumer_ips
            .into_iter()
            .map(|(c_node, cons_ip)| ServiceEndpoint {
                node: c_node.to_string(),
                ip: cons_ip.to_string(),
                l4_port: L4Port::Dynamic,
                l4_protocol: SocketProtocol::Udp,
                major_version: Some(1),
            })
            .collect();
        let sb_id = alloc_entity_id(
            "sb",
            &format!("{}-someip", iface_stem(&iface.id)),
            &mut self.allocator.used_entity_ids,
        );
        let sb = ServiceBinding {
            id: sb_id.clone(),
            name: format!("{} SOME/IP", iface.name),
            interface: iface.id.clone(),
            protocol: ServiceProtocol::Someip,
            network: eth_net.map(str::to_string),
            vlan_id,
            priority: iface.priority,
            provider: ServiceEndpoint {
                node: producer_node.to_string(),
                ip: prov_ip.to_string(),
                l4_port: L4Port::Fixed(prov_port),
                l4_protocol: SocketProtocol::Udp,
                major_version: None,
            },
            consumers,
            someip: Some(SomeIpConfig {
                service_id,
                instance_id,
                major_version: 1,
                minor_version: 0,
                transport: SomeIpTransport::Udp,
                sd: None,
                methods: Vec::new(),
                events: Vec::new(),
                fields: Vec::new(),
                eventgroups: Vec::new(),
            }),
            dds: None,
            owner: None,
        };
        let summary = format!(
            "SOME/IP 0x{service_id:04X}/0x{instance_id:04X} v1.0 ({producer_node} {prov_ip}:{prov_port})"
        );
        self.draft.planned.push(PlannedPackEntity {
            kind: EntityKind::ServiceBinding,
            id: sb_id,
            name: sb.name.clone(),
            target_file: self.draft.target_file.clone(),
            interface_id: iface.id.clone(),
            summary,
        });
        self.draft.records.push(EntityRecord::ServiceBinding(sb));
    }
}
