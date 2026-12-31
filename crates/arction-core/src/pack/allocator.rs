use super::*;

const DEFAULT_UDP_SOCKET_PORT_START: u16 = 5000;
const DEFAULT_SOMEIP_PORT_START: u16 = 30500;
const SOMEIP_SD_RESERVED_PORT: u16 = 30490;
const DEFAULT_SOMEIP_SERVICE_ID_START: u16 = 0x1001;

pub(super) fn alloc_entity_id(prefix: &str, stem: &str, used: &mut BTreeSet<String>) -> String {
    let base = format!("{prefix}-{stem}");
    if used.insert(base.clone()) {
        return base;
    }
    let mut suffix = 2u32;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

type NodeVlanKey = (String, Option<String>, Option<u16>);
type VlanScopeKey = (Option<String>, Option<u16>);

pub(super) struct IdAllocator {
    pub(super) used_entity_ids: BTreeSet<String>,
    used_can_ids: BTreeMap<String, BTreeSet<i64>>,
    used_lin_ids: BTreeMap<String, BTreeSet<i64>>,
    used_someip_ids: BTreeSet<(u16, u16)>,
    node_vlan_ip: BTreeMap<NodeVlanKey, Ipv4Addr>,
    used_ips_in_scope: BTreeMap<VlanScopeKey, BTreeSet<Ipv4Addr>>,
    used_ports: BTreeSet<(Ipv4Addr, u16, SocketProtocol)>,
    next_udp_socket_port: u16,
    next_someip_port: u16,
}

type EndpointIps<'a> = (Ipv4Addr, Vec<(&'a str, Ipv4Addr)>);

impl IdAllocator {
    pub(super) fn new(
        project: &LoadedProject,
        routes: &BTreeMap<String, ResolvedInterfaceRoute>,
    ) -> Self {
        let used_entity_ids = project.all_entity_ids();
        let mut used_can_ids: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
        let mut used_lin_ids: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
        for f in &project.frames {
            match f.item.fields {
                FrameFields::Can { can_id, .. } => {
                    used_can_ids
                        .entry(f.item.network.clone())
                        .or_default()
                        .insert(can_id);
                }
                FrameFields::Lin { frame_id, .. } => {
                    used_lin_ids
                        .entry(f.item.network.clone())
                        .or_default()
                        .insert(frame_id);
                }
            }
        }
        for row in crate::diagnostics::evaluate_diagnostics(project).derived_can_rows {
            used_can_ids
                .entry(row.network_id)
                .or_default()
                .insert(i64::from(row.can_id));
        }

        let mut used_someip_ids: BTreeSet<(u16, u16)> = BTreeSet::new();
        for sb in &project.service_bindings {
            if let Some(someip) = &sb.item.someip {
                used_someip_ids.insert((someip.service_id, someip.instance_id));
            }
        }

        let eth_net_ids: BTreeSet<&str> = project
            .networks
            .iter()
            .filter(|n| n.item.is_ethernet())
            .map(|n| n.item.id.as_str())
            .collect();
        let mut node_vlan_ip: BTreeMap<NodeVlanKey, Ipv4Addr> = BTreeMap::new();
        let mut used_ips_in_scope: BTreeMap<VlanScopeKey, BTreeSet<Ipv4Addr>> = BTreeMap::new();
        let mut used_ports: BTreeSet<(Ipv4Addr, u16, SocketProtocol)> = BTreeSet::new();
        let mut max_udp_socket_port: Option<u16> = None;
        let mut max_someip_port: Option<u16> = None;

        for subject in all_addressing_subjects(project) {
            let eff_vlan = subject.vlan_id.or_else(|| {
                subject
                    .interface_ids
                    .iter()
                    .find_map(|id| routes.get(*id).and_then(|r| r.vlan_id))
            });
            let eff_net = subject.network.or_else(|| {
                if let Some(vid) = eff_vlan {
                    let matches: Vec<&str> = project
                        .networks
                        .iter()
                        .filter(|n| {
                            n.item.is_ethernet()
                                && n.item
                                    .ethernet
                                    .as_ref()
                                    .is_some_and(|e| e.vlans.iter().any(|v| v.id == vid))
                        })
                        .map(|n| n.item.id.as_str())
                        .collect();
                    if matches.len() == 1 {
                        return Some(matches[0]);
                    }
                }
                subject.interface_ids.iter().find_map(|id| {
                    let nets: Vec<&str> = routes
                        .get(*id)?
                        .traversed_networks
                        .iter()
                        .map(String::as_str)
                        .filter(|n| eth_net_ids.contains(n))
                        .collect();
                    match nets.as_slice() {
                        [only] => Some(*only),
                        _ => None,
                    }
                })
            });

            for ep in &subject.endpoints {
                let Ok(ip) = parse_ip(ep.ip) else {
                    continue;
                };
                if !ip.is_multicast() {
                    let scope = (eff_net.map(str::to_string), eff_vlan);
                    node_vlan_ip
                        .entry((ep.node.to_string(), scope.0.clone(), scope.1))
                        .or_insert(ip);
                    used_ips_in_scope.entry(scope).or_default().insert(ip);
                }
                if let L4Port::Fixed(port) = ep.l4_port {
                    if port > 0 {
                        used_ports.insert((ip, port, ep.protocol));
                        if subject.entity_kind == "SocketConnection"
                            && ep.protocol == SocketProtocol::Udp
                            && (DEFAULT_UDP_SOCKET_PORT_START..60000).contains(&port)
                        {
                            max_udp_socket_port =
                                Some(max_udp_socket_port.map_or(port, |m| m.max(port)));
                        } else if subject.entity_kind == "ServiceBinding"
                            && ep.is_provider
                            && (DEFAULT_SOMEIP_PORT_START..60000).contains(&port)
                        {
                            max_someip_port = Some(max_someip_port.map_or(port, |m| m.max(port)));
                        }
                    }
                }
            }
        }

        let next_udp_socket_port = max_udp_socket_port
            .map(|m| m.saturating_add(1))
            .unwrap_or(DEFAULT_UDP_SOCKET_PORT_START);
        let next_someip_port = max_someip_port
            .map(|m| m.saturating_add(1))
            .unwrap_or(DEFAULT_SOMEIP_PORT_START);

        Self {
            used_entity_ids,
            used_can_ids,
            used_lin_ids,
            used_someip_ids,
            node_vlan_ip,
            used_ips_in_scope,
            used_ports,
            next_udp_socket_port,
            next_someip_port,
        }
    }

    pub(super) fn alloc_someip_service_id(&mut self) -> Option<(u16, u16)> {
        let max_sid = self
            .used_someip_ids
            .iter()
            .filter(|&&(_, inst)| inst == 1)
            .map(|&(sid, _)| sid)
            .max();
        let start = max_sid
            .map(|m| m.saturating_add(1))
            .unwrap_or(DEFAULT_SOMEIP_SERVICE_ID_START)
            .max(DEFAULT_SOMEIP_SERVICE_ID_START);
        for inst in 1u16..=0xFFFE {
            let sid_start = if inst == 1 {
                start
            } else {
                DEFAULT_SOMEIP_SERVICE_ID_START
            };
            for sid in (sid_start..=0xFFFE).chain(1..sid_start) {
                if self.used_someip_ids.insert((sid, inst)) {
                    return Some((sid, inst));
                }
            }
        }
        None
    }

    pub(super) fn alloc_someip_port(&mut self, ip: Ipv4Addr) -> Option<u16> {
        let start = self.next_someip_port.max(1);
        for port in (start..=65535).chain(1..start) {
            if port == SOMEIP_SD_RESERVED_PORT {
                continue;
            }
            if self.used_ports.insert((ip, port, SocketProtocol::Udp)) {
                self.next_someip_port = port.checked_add(1).unwrap_or(DEFAULT_SOMEIP_PORT_START);
                return Some(port);
            }
        }
        None
    }

    fn alloc_ip(
        &mut self,
        node: &str,
        network: Option<&str>,
        vlan_id: Option<u16>,
        networks_by_id: &BTreeMap<&str, &Network>,
    ) -> Option<Ipv4Addr> {
        let resolved_net = network.or_else(|| {
            let vid = vlan_id?;
            let matches: Vec<&str> = networks_by_id
                .values()
                .filter(|n| {
                    n.is_ethernet()
                        && n.ethernet
                            .as_ref()
                            .is_some_and(|e| e.vlans.iter().any(|v| v.id == vid))
                })
                .map(|n| n.id.as_str())
                .collect();
            match matches.as_slice() {
                [only] => Some(*only),
                _ => None,
            }
        });
        let net_opt = resolved_net.map(str::to_string);
        let key = (node.to_string(), net_opt.clone(), vlan_id);
        if let Some(&existing) = self.node_vlan_ip.get(&key) {
            return Some(existing);
        }
        // Also reuse if an existing unscoped entry exists for the same node & VLAN.
        if net_opt.is_some() {
            if let Some(&existing) = self.node_vlan_ip.get(&(node.to_string(), None, vlan_id)) {
                self.node_vlan_ip.insert(key, existing);
                self.used_ips_in_scope
                    .entry((net_opt, vlan_id))
                    .or_default()
                    .insert(existing);
                return Some(existing);
            }
        }

        let cidr = resolved_net.zip(vlan_id).and_then(|(net_id, vid)| {
            let net = networks_by_id.get(net_id)?;
            let raw = net
                .ethernet
                .as_ref()?
                .vlans
                .iter()
                .find(|v| v.id == vid)?
                .subnet
                .as_deref()?;
            IpCidr::parse(raw).ok()
        });

        let scope = (net_opt.clone(), vlan_id);
        let used = self.used_ips_in_scope.entry(scope).or_default();

        let chosen = if let Some(cidr) = cidr {
            pick_host_in_cidr(cidr, used)
        } else {
            let second = vlan_id.map_or(0, |v| (v % 250) as u8);
            (10..=254)
                .map(|host| Ipv4Addr::new(10, second, 0, host))
                .find(|ip| !used.contains(ip))
        }?;

        used.insert(chosen);
        self.node_vlan_ip.insert(key, chosen);
        Some(chosen)
    }

    pub(super) fn endpoint_ips<'a>(
        &mut self,
        provider: &str,
        consumers: BTreeSet<&'a str>,
        network: Option<&str>,
        vlan_id: Option<u16>,
        networks: &BTreeMap<&str, &Network>,
    ) -> Option<EndpointIps<'a>> {
        let ip = self.alloc_ip(provider, network, vlan_id, networks)?;
        let consumers = consumers
            .into_iter()
            .map(|node| {
                self.alloc_ip(node, network, vlan_id, networks)
                    .map(|addr| (node, addr))
            })
            .collect::<Option<Vec<_>>>()?;
        Some((ip, consumers))
    }

    pub(super) fn alloc_udp_socket_port(&mut self, ip: Ipv4Addr) -> Option<u16> {
        let start = self.next_udp_socket_port.max(1);
        for port in (start..=65535).chain(1..start) {
            if self.used_ports.insert((ip, port, SocketProtocol::Udp)) {
                self.next_udp_socket_port =
                    port.checked_add(1).unwrap_or(DEFAULT_UDP_SOCKET_PORT_START);
                return Some(port);
            }
        }
        None
    }

    pub(super) fn alloc_lin_id(&mut self, network_id: &str) -> Option<i64> {
        let used = self.used_lin_ids.entry(network_id.to_string()).or_default();
        let max_uncond = used.range(0..=59).next_back().copied();
        let start = max_uncond.map(|m| m + 1).unwrap_or(1);
        for id in start..=59 {
            if used.insert(id) {
                return Some(id);
            }
        }
        for id in 0..start.min(60) {
            if used.insert(id) {
                return Some(id);
            }
        }
        (60..=63).find(|&id| used.insert(id))
    }

    pub(super) fn alloc_can_id(&mut self, network_id: &str) -> Option<(i64, IdFormat)> {
        let used = self.used_can_ids.entry(network_id.to_string()).or_default();
        let max_std = used.range(0..=0x7FF).next_back().copied();
        let start = max_std.map(|m| m + 1).unwrap_or(0x100).max(0x100);
        for id in start..=0x7FF {
            if used.insert(id) {
                return Some((id, IdFormat::Standard));
            }
        }
        for id in (1..start.min(0x800)).chain(std::iter::once(0)) {
            if used.insert(id) {
                return Some((id, IdFormat::Standard));
            }
        }
        let max_ext = used.range(0x800..=0x1FFF_FFFF).next_back().copied();
        let ext_start = max_ext.map(|m| m + 1).unwrap_or(0x800).max(0x800);
        for id in ext_start..=0x1FFF_FFFF {
            if used.insert(id) {
                return Some((id, IdFormat::Extended));
            }
        }
        for id in 0x800..ext_start {
            if used.insert(id) {
                return Some((id, IdFormat::Extended));
            }
        }
        None
    }
}

fn pick_host_in_cidr(cidr: IpCidr, used: &BTreeSet<Ipv4Addr>) -> Option<Ipv4Addr> {
    let mask = if cidr.prefix_len == 0 {
        0u32
    } else {
        u32::MAX << (32 - u32::from(cidr.prefix_len))
    };
    let network = u32::from(cidr.addr) & mask;
    let broadcast = network | !mask;
    let (first_host, last_host) = if cidr.prefix_len >= 31 {
        (network, broadcast)
    } else {
        (network.saturating_add(1), broadcast.saturating_sub(1))
    };
    let preferred_start = if cidr.prefix_len <= 24 {
        network.saturating_add(10).min(last_host)
    } else {
        first_host
    };
    (preferred_start..=last_host)
        .chain(first_host..preferred_start)
        .map(Ipv4Addr::from)
        .find(|ip| !ip.is_multicast() && !used.contains(ip))
}
