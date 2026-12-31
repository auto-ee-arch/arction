use crate::model::{L4Port, LoadedProject, SocketProtocol, TcpRole};
use crate::problems::{Problem, ResolvedInterfaceRoute, RouteKind, Severity};
use std::collections::{BTreeMap, BTreeSet};
use std::net::Ipv4Addr;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IpCidr {
    pub addr: Ipv4Addr,
    pub prefix_len: u8,
}

impl IpCidr {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed != raw || trimmed.is_empty() {
            return Err(format!("invalid CIDR subnet '{raw}'"));
        }
        let Some((ip_part, prefix_part)) = trimmed.split_once('/') else {
            return Err(format!(
                "invalid CIDR subnet '{raw}' (expected '<ipv4>/<prefix_len>')"
            ));
        };
        let addr: Ipv4Addr = ip_part
            .parse()
            .map_err(|_| format!("invalid IPv4 address '{ip_part}' in CIDR subnet '{raw}'"))?;
        if prefix_part.is_empty() || !prefix_part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!(
                "invalid prefix length '{prefix_part}' in CIDR subnet '{raw}'"
            ));
        }
        let prefix_len: u8 = prefix_part
            .parse()
            .map_err(|_| format!("invalid prefix length '{prefix_part}' in CIDR subnet '{raw}'"))?;
        if prefix_len > 32 {
            return Err(format!(
                "CIDR prefix length '/{prefix_len}' exceeds /32 in '{raw}'"
            ));
        }
        Ok(Self { addr, prefix_len })
    }

    pub fn is_multicast(&self) -> bool {
        self.addr.is_multicast()
    }

    pub fn contains(&self, ip: Ipv4Addr) -> bool {
        if self.prefix_len == 0 {
            return true;
        }
        let mask = u32::MAX << (32 - u32::from(self.prefix_len));
        (u32::from(self.addr) & mask) == (u32::from(ip) & mask)
    }
}

pub fn parse_ip(raw: &str) -> Result<Ipv4Addr, String> {
    let trimmed = raw.trim();
    if trimmed != raw || trimmed.is_empty() {
        return Err(format!("invalid IPv4 address '{raw}'"));
    }
    trimmed
        .parse::<Ipv4Addr>()
        .map_err(|_| format!("invalid IPv4 address '{raw}'"))
}

#[derive(Debug, Clone)]
pub struct AddressingEndpoint<'a> {
    pub node: &'a str,
    pub ip: &'a str,
    pub l4_port: L4Port,
    pub protocol: SocketProtocol,
    pub is_provider: bool,
    pub is_server_or_listen: bool,
}

#[derive(Debug, Clone)]
pub struct AddressingSubject<'a> {
    pub entity_kind: &'static str,
    pub entity_id: &'a str,
    pub file: &'a str,
    pub line: Option<usize>,
    pub network: Option<&'a str>,
    pub vlan_id: Option<u16>,
    pub interface_ids: Vec<&'a str>,
    pub endpoints: Vec<AddressingEndpoint<'a>>,
}

pub fn socket_connection_subjects<'a>(project: &'a LoadedProject) -> Vec<AddressingSubject<'a>> {
    let signals = project.signal_index();
    let pdus: BTreeMap<_, _> = project
        .pdus
        .iter()
        .map(|p| (p.item.id.as_str(), &p.item))
        .collect();

    project
        .socket_connections
        .iter()
        .map(|sourced| {
            let sc = &sourced.item;
            let mut iface_set = BTreeSet::new();
            let mut iface_vlans = BTreeSet::new();
            for pdu_id in &sc.pdus {
                if let Some(pdu) = pdus.get(pdu_id.as_str()) {
                    for signal in signals.pdu_interfaces(pdu) {
                        iface_set.insert(signal.id.as_str());
                        if let Some(vid) = signal.vlan_id {
                            iface_vlans.insert(vid);
                        }
                    }
                }
            }
            let effective_vlan = sc.vlan_id.or_else(|| {
                if iface_vlans.len() == 1 {
                    iface_vlans.iter().next().copied()
                } else {
                    None
                }
            });

            let (provider_is_listen, consumer_is_listen) = match sc.protocol {
                SocketProtocol::Udp => (false, true),
                SocketProtocol::Tcp => match sc.tcp.as_ref().and_then(|t| t.role) {
                    Some(TcpRole::Client) => (false, true),
                    Some(TcpRole::Server) | None => (true, false),
                },
            };

            let mut endpoints = Vec::with_capacity(1 + sc.consumers.len());
            endpoints.push(AddressingEndpoint {
                node: sc.provider.node.as_str(),
                ip: sc.provider.ip.as_str(),
                l4_port: sc.provider.l4_port,
                protocol: sc.protocol,
                is_provider: true,
                is_server_or_listen: provider_is_listen,
            });
            for consumer in &sc.consumers {
                endpoints.push(AddressingEndpoint {
                    node: consumer.node.as_str(),
                    ip: consumer.ip.as_str(),
                    l4_port: consumer.l4_port,
                    protocol: sc.protocol,
                    is_provider: false,
                    is_server_or_listen: consumer_is_listen,
                });
            }

            AddressingSubject {
                entity_kind: "SocketConnection",
                entity_id: sc.id.as_str(),
                file: sourced.file.as_str(),
                line: sourced.span.map(|sp| sp.start_line),
                network: sc.network.as_deref(),
                vlan_id: effective_vlan,
                interface_ids: iface_set.into_iter().collect(),
                endpoints,
            }
        })
        .collect()
}

const SOMEIP_SD_DEFAULT_PORT: u16 = 30490;
/// Fallback fixed UDP port for multicast eventgroups that omit an explicit `multicast_port`,
/// so VLAN multicast reachability checks still run without tripping `invalid_l4_port` (port 0).
const MULTICAST_FALLBACK_PORT: u16 = 1;

fn push_multicast_consumers<'a>(
    endpoints: &mut Vec<AddressingEndpoint<'a>>,
    consumers: &'a [crate::model::ServiceEndpoint],
    multicast_ip: Option<&'a str>,
    port: u16,
) {
    let Some(mcast_ip) = multicast_ip else {
        return;
    };
    if !parse_ip(mcast_ip).is_ok_and(|ip| ip.is_multicast()) {
        return;
    }
    for consumer in consumers {
        endpoints.push(AddressingEndpoint {
            node: consumer.node.as_str(),
            ip: mcast_ip,
            l4_port: L4Port::Fixed(port),
            protocol: SocketProtocol::Udp,
            is_provider: false,
            is_server_or_listen: true,
        });
    }
}

pub fn service_binding_subjects<'a>(project: &'a LoadedProject) -> Vec<AddressingSubject<'a>> {
    let iface_by_id: BTreeMap<&str, &crate::model::Interface> = project
        .interfaces
        .iter()
        .map(|i| (i.item.id.as_str(), &i.item))
        .collect();

    project
        .service_bindings
        .iter()
        .map(|sourced| {
            let sb = &sourced.item;
            let iface = iface_by_id.get(sb.interface.as_str()).copied();
            let effective_vlan = sb.vlan_id.or_else(|| iface.and_then(|i| i.vlan_id));

            let mut endpoints = Vec::with_capacity(1 + sb.consumers.len());
            endpoints.push(AddressingEndpoint {
                node: sb.provider.node.as_str(),
                ip: sb.provider.ip.as_str(),
                l4_port: sb.provider.l4_port,
                protocol: sb.provider.l4_protocol,
                is_provider: true,
                is_server_or_listen: true,
            });
            for consumer in &sb.consumers {
                endpoints.push(AddressingEndpoint {
                    node: consumer.node.as_str(),
                    ip: consumer.ip.as_str(),
                    l4_port: consumer.l4_port,
                    protocol: consumer.l4_protocol,
                    is_provider: false,
                    is_server_or_listen: false,
                });
            }

            if let Some(someip) = &sb.someip {
                for eg in &someip.eventgroups {
                    let port = eg
                        .multicast_port
                        .filter(|&p| p > 0)
                        .unwrap_or(MULTICAST_FALLBACK_PORT);
                    push_multicast_consumers(
                        &mut endpoints,
                        &sb.consumers,
                        eg.multicast_ip.as_deref(),
                        port,
                    );
                }
                if let Some(sd) = &someip.sd {
                    let port = sd
                        .port
                        .filter(|&p| p > 0)
                        .unwrap_or(SOMEIP_SD_DEFAULT_PORT);
                    push_multicast_consumers(
                        &mut endpoints,
                        &sb.consumers,
                        sd.multicast_ip.as_deref(),
                        port,
                    );
                }
            }

            AddressingSubject {
                entity_kind: "ServiceBinding",
                entity_id: sb.id.as_str(),
                file: sourced.file.as_str(),
                line: sourced.span.map(|sp| sp.start_line),
                network: sb.network.as_deref(),
                vlan_id: effective_vlan,
                interface_ids: iface.map(|i| vec![i.id.as_str()]).unwrap_or_default(),
                endpoints,
            }
        })
        .collect()
}

pub fn all_addressing_subjects<'a>(project: &'a LoadedProject) -> Vec<AddressingSubject<'a>> {
    let mut subjects = socket_connection_subjects(project);
    subjects.extend(service_binding_subjects(project));
    subjects
}

fn push_error(
    problems: &mut Vec<Problem>,
    subject: &AddressingSubject<'_>,
    code: &str,
    message: String,
) {
    problems.push(Problem {
        code: code.to_string(),
        severity: Severity::Error,
        message: format!("{} '{}': {message}", subject.entity_kind, subject.entity_id),
        file: Some(subject.file.to_string()),
        line: subject.line,
        entity_id: Some(subject.entity_id.to_string()),
    });
}

enum VlanResolution<'a> {
    Resolved(Option<&'a str>, Option<IpCidr>),
    UndeclaredVlan(u16, Option<&'a str>),
    AmbiguousNetwork(u16, Vec<&'a str>),
}

fn resolve_vlan_subnet<'a>(
    project: &'a LoadedProject,
    network: Option<&'a str>,
    vlan_id: Option<u16>,
) -> VlanResolution<'a> {
    let Some(vid) = vlan_id else {
        return VlanResolution::Resolved(network, None);
    };
    if !(1..=4094).contains(&vid) {
        return VlanResolution::Resolved(network, None);
    }
    if let Some(net_id) = network {
        let Some(net) = project
            .networks
            .iter()
            .find(|n| n.item.id == net_id && n.item.is_ethernet())
        else {
            return VlanResolution::Resolved(Some(net_id), None);
        };
        let Some(vlan) = net
            .item
            .ethernet
            .as_ref()
            .and_then(|eth| eth.vlans.iter().find(|v| v.id == vid))
        else {
            return VlanResolution::UndeclaredVlan(vid, Some(net_id));
        };
        let cidr = vlan
            .subnet
            .as_deref()
            .and_then(|raw| IpCidr::parse(raw).ok());
        return VlanResolution::Resolved(Some(net_id), cidr);
    }
    let matches: Vec<_> = project
        .networks
        .iter()
        .filter(|n| n.item.is_ethernet())
        .filter_map(|n| {
            let vlan = n.item.ethernet.as_ref()?.vlans.iter().find(|v| v.id == vid)?;
            Some((n.item.id.as_str(), vlan.subnet.as_deref()))
        })
        .collect();
    match matches.as_slice() {
        [] => VlanResolution::UndeclaredVlan(vid, None),
        [(net_id, raw_subnet)] => {
            let cidr = raw_subnet.and_then(|raw| IpCidr::parse(raw).ok());
            VlanResolution::Resolved(Some(net_id), cidr)
        }
        many => VlanResolution::AmbiguousNetwork(vid, many.iter().map(|(id, _)| *id).collect()),
    }
}

type NodeVlanKey<'a> = (&'a str, Option<&'a str>, Option<u16>);
type NodeVlanIpMap<'a> = BTreeMap<NodeVlanKey<'a>, (Ipv4Addr, &'a str)>;
type StaticVlanScope<'a> = (Option<&'a str>, Option<u16>);
type RouteNodeVlanIpMap<'a> = BTreeMap<NodeVlanKey<'a>, (Ipv4Addr, &'a str, StaticVlanScope<'a>)>;

pub fn validate_static(
    project: &LoadedProject,
    subjects: &[AddressingSubject<'_>],
    problems: &mut Vec<Problem>,
) {
    let node_ids: BTreeSet<&str> = project.nodes.iter().map(|n| n.item.id.as_str()).collect();
    let mut node_vlan_ip: NodeVlanIpMap<'_> = BTreeMap::new();
    let mut provider_tuples: BTreeMap<(Ipv4Addr, u16, SocketProtocol), &str> = BTreeMap::new();

    for subject in subjects {
        let (resolved_net, subnet) = match resolve_vlan_subnet(project, subject.network, subject.vlan_id) {
            VlanResolution::Resolved(net, cidr) => (net, cidr),
            VlanResolution::UndeclaredVlan(vid, net_id) => {
                let message = match net_id {
                    Some(net) => format!("VLAN {vid} is not declared on Ethernet Network '{net}'"),
                    None => format!("VLAN {vid} is not declared on any Ethernet Network"),
                };
                push_error(problems, subject, "undeclared_vlan", message);
                (net_id, None)
            }
            VlanResolution::AmbiguousNetwork(vid, nets) => {
                push_error(
                    problems,
                    subject,
                    "ambiguous_socket_network",
                    format!(
                        "VLAN {vid} is declared on multiple Ethernet Networks ({}); specify 'network' explicitly",
                        nets.join(", ")
                    ),
                );
                (None, None)
            }
        };

        let mut reported_dangling_nodes: BTreeSet<&str> = BTreeSet::new();
        for ep in &subject.endpoints {
            if !node_ids.contains(ep.node) && reported_dangling_nodes.insert(ep.node) {
                push_error(
                    problems,
                    subject,
                    "dangling_reference",
                    format!("unknown endpoint Node '{}'", ep.node),
                );
            }

            match ep.l4_port {
                L4Port::Fixed(0) => {
                    push_error(
                        problems,
                        subject,
                        "invalid_l4_port",
                        format!("endpoint on Node '{}' has invalid l4_port 0 (expected 1..=65535 or 'dynamic')", ep.node),
                    );
                }
                L4Port::Dynamic if ep.is_server_or_listen => {
                    push_error(
                        problems,
                        subject,
                        "dynamic_server_port",
                        format!(
                            "server/listen endpoint on Node '{}' must declare a fixed l4_port instead of 'dynamic'",
                            ep.node
                        ),
                    );
                }
                _ => {}
            }

            let ip = match parse_ip(ep.ip) {
                Ok(ip) => ip,
                Err(msg) => {
                    push_error(problems, subject, "invalid_ip_address", msg);
                    continue;
                }
            };

            let multicast = ip.is_multicast();
            if multicast {
                if ep.protocol == SocketProtocol::Tcp {
                    push_error(
                        problems,
                        subject,
                        "tcp_multicast_forbidden",
                        format!(
                            "multicast IP '{ip}' on Node '{}' is only allowed on UDP, not TCP",
                            ep.node
                        ),
                    );
                }
            } else {
                if let Some(cidr) = subnet {
                    if !cidr.contains(ip) {
                        push_error(
                            problems,
                            subject,
                            "ip_outside_vlan_subnet",
                            format!(
                                "unicast IP '{ip}' on Node '{}' is outside VLAN {} subnet '{}/{}'",
                                ep.node,
                                subject.vlan_id.unwrap_or_default(),
                                cidr.addr,
                                cidr.prefix_len
                            ),
                        );
                    }
                }
                if node_ids.contains(ep.node) {
                    let key = (ep.node, resolved_net, subject.vlan_id);
                    if let Some(&(existing_ip, first_entity)) = node_vlan_ip.get(&key) {
                        if existing_ip != ip {
                            let vlan_desc = subject
                                .vlan_id
                                .map_or_else(|| "default VLAN".to_string(), |v| format!("VLAN {v}"));
                            push_error(
                                problems,
                                subject,
                                "node_vlan_ip_conflict",
                                format!(
                                    "Node '{}' declares conflicting unicast IP '{ip}' in {vlan_desc} (already uses '{existing_ip}' in '{first_entity}')",
                                    ep.node
                                ),
                            );
                        }
                    } else {
                        node_vlan_ip.insert(key, (ip, subject.entity_id));
                    }
                }
            }

            if ep.is_provider {
                if let L4Port::Fixed(port) = ep.l4_port {
                    if port > 0 {
                        let tuple = (ip, port, ep.protocol);
                        if let Some(&first_entity) = provider_tuples.get(&tuple) {
                            let proto = match ep.protocol {
                                SocketProtocol::Udp => "udp",
                                SocketProtocol::Tcp => "tcp",
                            };
                            push_error(
                                problems,
                                subject,
                                "duplicate_provider_endpoint",
                                format!(
                                    "provider endpoint ({ip}, {port}, {proto}) is already claimed by '{first_entity}'"
                                ),
                            );
                        } else {
                            provider_tuples.insert(tuple, subject.entity_id);
                        }
                    }
                }
            }
        }
    }
}

pub(crate) fn validate_routes(
    project: &LoadedProject,
    subjects: &[AddressingSubject<'_>],
    routes: &BTreeMap<String, ResolvedInterfaceRoute>,
    has_vlan_path: impl Fn(&str, &str, Option<&str>, Option<u16>) -> bool,
    link_permits_vlan: impl Fn(&str, Option<u16>) -> bool,
    problems: &mut Vec<Problem>,
) {
    let port_networks = project.port_networks();
    let fn_to_node: BTreeMap<&str, &str> = project
        .function_allocations
        .iter()
        .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
        .collect();
    let link_by_id: BTreeMap<&str, &crate::model::Link> = project
        .links
        .iter()
        .map(|l| (l.item.id.as_str(), &l.item))
        .collect();
    let iface_by_id: BTreeMap<&str, &crate::model::Interface> = project
        .interfaces
        .iter()
        .map(|i| (i.item.id.as_str(), &i.item))
        .collect();
    let node_ids: BTreeSet<&str> = project.nodes.iter().map(|n| n.item.id.as_str()).collect();
    let eth_net_ids: BTreeSet<&str> = project
        .networks
        .iter()
        .filter(|n| n.item.is_ethernet())
        .map(|n| n.item.id.as_str())
        .collect();

    let mut route_nodes_by_iface: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for (iface_id, route) in routes {
        if route.kind == RouteKind::Unrouted {
            continue;
        }
        let mut nodes = BTreeSet::new();
        if let Some(iface) = iface_by_id.get(iface_id.as_str()) {
            if let Some(p_fn) = iface.producer_id() {
                if let Some(&p_node) = fn_to_node.get(p_fn) {
                    nodes.insert(p_node);
                }
            }
            for c_fn in &iface.consumers {
                if let Some(&c_node) = fn_to_node.get(c_fn.as_str()) {
                    nodes.insert(c_node);
                }
            }
        }
        for link_id in &route.traversed_links {
            if let Some(link) = link_by_id.get(link_id.as_str()) {
                nodes.insert(link.from_node.as_str());
                if let Some(to_node) = link.to_node.as_deref() {
                    nodes.insert(to_node);
                }
            }
        }
        route_nodes_by_iface.insert(iface_id.as_str(), nodes);
    }

    let mut route_node_vlan_ip: RouteNodeVlanIpMap<'_> = BTreeMap::new();

    for subject in subjects {
        let (static_net, static_subnet) =
            match resolve_vlan_subnet(project, subject.network, subject.vlan_id) {
                VlanResolution::Resolved(net, cidr) => (net, cidr),
                _ => (None, None),
            };
        let static_scope = (static_net, subject.vlan_id);

        let mut resolved_scopes: BTreeSet<(Option<&str>, Option<u16>)> = BTreeSet::new();
        for &iface_id in &subject.interface_ids {
            let Some(route) = routes.get(iface_id) else {
                continue;
            };
            if route.kind == RouteKind::Unrouted {
                continue;
            }
            let eff_vlan = subject.vlan_id.or(route.vlan_id);
            let route_eth_nets: Vec<&str> = route
                .traversed_networks
                .iter()
                .map(String::as_str)
                .filter(|n| eth_net_ids.contains(n))
                .collect();
            let eff_net = static_net
                .or_else(|| {
                    match resolve_vlan_subnet(project, subject.network, eff_vlan) {
                        VlanResolution::Resolved(Some(net), _) => Some(net),
                        _ => None,
                    }
                })
                .or_else(|| {
                    if route_eth_nets.len() == 1 {
                        Some(route_eth_nets[0])
                    } else {
                        None
                    }
                });
            resolved_scopes.insert((eff_net, eff_vlan));
        }
        if resolved_scopes.is_empty() {
            resolved_scopes.insert(static_scope);
        }

        for &(eff_net, eff_vlan) in &resolved_scopes {
            let eff_subnet = match resolve_vlan_subnet(project, eff_net, eff_vlan) {
                VlanResolution::Resolved(_, cidr) => cidr,
                _ => None,
            };
            for ep in &subject.endpoints {
                let Ok(ip) = parse_ip(ep.ip) else {
                    continue;
                };
                if ip.is_multicast() {
                    continue;
                }
                if static_subnet.is_none() {
                    if let Some(cidr) = eff_subnet {
                        if !cidr.contains(ip) {
                            push_error(
                                problems,
                                subject,
                                "ip_outside_vlan_subnet",
                                format!(
                                    "unicast IP '{ip}' on Node '{}' is outside VLAN {} subnet '{}/{}'",
                                    ep.node,
                                    eff_vlan.unwrap_or_default(),
                                    cidr.addr,
                                    cidr.prefix_len
                                ),
                            );
                        }
                    }
                }
                if node_ids.contains(ep.node) {
                    let key = (ep.node, eff_net, eff_vlan);
                    if let Some(&(existing_ip, first_entity, first_static_scope)) =
                        route_node_vlan_ip.get(&key)
                    {
                        if existing_ip != ip && first_static_scope != static_scope {
                            let vlan_desc = eff_vlan
                                .map_or_else(|| "default VLAN".to_string(), |v| format!("VLAN {v}"));
                            push_error(
                                problems,
                                subject,
                                "node_vlan_ip_conflict",
                                format!(
                                    "Node '{}' declares conflicting unicast IP '{ip}' in {vlan_desc} (already uses '{existing_ip}' in '{first_entity}')",
                                    ep.node
                                ),
                            );
                        }
                    } else {
                        route_node_vlan_ip.insert(key, (ip, subject.entity_id, static_scope));
                    }
                }
            }
        }

        let provider_ep = subject.endpoints.iter().find(|ep| ep.is_provider);
        let provider_node = provider_ep.map(|ep| ep.node);
        let provider_multicast_ip = provider_ep
            .filter(|ep| ep.protocol == SocketProtocol::Udp)
            .and_then(|ep| parse_ip(ep.ip).ok())
            .filter(|ip| ip.is_multicast());

        let effective_vlan = subject.vlan_id.or_else(|| {
            subject
                .interface_ids
                .iter()
                .find_map(|id| routes.get(*id).and_then(|r| r.vlan_id))
        });

        if let Some(net_id) = subject.network {
            let mut has_routed_iface = false;
            let mut network_on_any_route = false;
            for &iface_id in &subject.interface_ids {
                if let Some(route) = routes.get(iface_id) {
                    if route.kind != RouteKind::Unrouted {
                        has_routed_iface = true;
                        if route.traversed_networks.iter().any(|n| n == net_id) {
                            network_on_any_route = true;
                        }
                    }
                }
            }
            if has_routed_iface && !network_on_any_route {
                push_error(
                    problems,
                    subject,
                    "socket_network_not_on_route",
                    format!(
                        "declared Ethernet Network '{net_id}' is not traversed by any carried Interface route"
                    ),
                );
            }
        }

        let mcast_network = subject.network.or(static_net);
        let mut checked_mcast_targets: BTreeSet<&str> = BTreeSet::new();
        let mut checked_unicast_targets: BTreeSet<&str> = BTreeSet::new();
        let mut reported_off_route: BTreeSet<(&str, &str)> = BTreeSet::new();
        let mut reported_vlan_conflict: BTreeSet<&str> = BTreeSet::new();

        if let Some(subj_vid) = subject.vlan_id {
            for &iface_id in &subject.interface_ids {
                if let Some(iface_vid) = iface_by_id.get(iface_id).and_then(|i| i.vlan_id) {
                    if subj_vid != iface_vid && reported_vlan_conflict.insert(iface_id) {
                        push_error(
                            problems,
                            subject,
                            "vlan_conflict",
                            format!(
                                "declared vlan_id {subj_vid} conflicts with Interface '{iface_id}' hard constraint vlan_id {iface_vid}"
                            ),
                        );
                    }
                }
            }
        }

        let has_routed_vlan_path = |from: &str, to: &str, net: Option<&str>, vid: u16| -> bool {
            let mut saw_routed_eth = false;
            for &iface_id in &subject.interface_ids {
                let Some(route) = routes.get(iface_id) else {
                    continue;
                };
                if route.kind == RouteKind::Unrouted {
                    continue;
                }
                let eth_links_on_route: Vec<&crate::model::Link> = route
                    .traversed_links
                    .iter()
                    .filter_map(|lid| link_by_id.get(lid.as_str()).copied())
                    .filter(|link| {
                        let eff = port_networks.effective(link);
                        net.is_none_or(|n| eff.is_none_or(|e| e == n))
                            && eff.is_none_or(|n| eth_net_ids.contains(n))
                    })
                    .collect();
                if eth_links_on_route.is_empty() {
                    continue;
                }
                saw_routed_eth = true;
                let permitted: Vec<&crate::model::Link> = eth_links_on_route
                    .into_iter()
                    .filter(|link| link_permits_vlan(link.id.as_str(), Some(vid)))
                    .collect();
                if links_connect_nodes(from, to, &permitted, &port_networks) {
                    return true;
                }
            }
            !saw_routed_eth
        };

        for ep in &subject.endpoints {
            if !node_ids.contains(ep.node) {
                continue;
            }
            for &iface_id in &subject.interface_ids {
                if let Some(route_nodes) = route_nodes_by_iface.get(iface_id) {
                    if !route_nodes.contains(ep.node)
                        && reported_off_route.insert((iface_id, ep.node))
                    {
                        push_error(
                            problems,
                            subject,
                            "endpoint_not_on_route",
                            format!(
                                "endpoint Node '{}' does not lie on Interface '{iface_id}' route",
                                ep.node
                            ),
                        );
                    }
                }
            }

            let ep_mcast_ip = parse_ip(ep.ip)
                .ok()
                .filter(|ip| ip.is_multicast() && ep.protocol == SocketProtocol::Udp);
            let mcast_ip = if !ep.is_provider {
                ep_mcast_ip.or(provider_multicast_ip)
            } else {
                None
            };
            if let Some(ip) = mcast_ip {
                if let Some(p_node) = provider_node {
                    if node_ids.contains(p_node)
                        && p_node != ep.node
                        && checked_mcast_targets.insert(ep.node)
                        && !has_vlan_path(p_node, ep.node, mcast_network, effective_vlan)
                    {
                        let vlan_label = effective_vlan
                            .map_or_else(|| "a common VLAN".to_string(), |v| format!("VLAN {v}"));
                        push_error(
                            problems,
                            subject,
                            "multicast_vlan_unreachable",
                            format!(
                                "UDP multicast endpoint '{ip}' on Node '{}' is not reachable from provider Node '{p_node}' over {vlan_label}",
                                ep.node
                            ),
                        );
                    }
                }
            } else if !ep.is_provider {
                if let (Some(p_node), Some(vid)) = (provider_node, effective_vlan) {
                    if node_ids.contains(p_node)
                        && p_node != ep.node
                        && checked_unicast_targets.insert(ep.node)
                        && (!has_vlan_path(p_node, ep.node, mcast_network, Some(vid))
                            || !has_routed_vlan_path(p_node, ep.node, mcast_network, vid))
                    {
                        push_error(
                            problems,
                            subject,
                            "vlan_unreachable",
                            format!(
                                "endpoint on Node '{}' is not reachable from provider Node '{p_node}' over VLAN {vid}",
                                ep.node
                            ),
                        );
                    }
                }
            }
        }
    }
}

fn links_connect_nodes<'a>(
    from: &str,
    to: &str,
    links: &[&'a crate::model::Link],
    port_networks: &crate::model::PortNetworks<'a>,
) -> bool {
    #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    enum Vertex<'a> {
        Node(&'a str),
        Network(&'a str),
    }

    if from == to {
        return true;
    }
    let mut adj: BTreeMap<Vertex<'a>, Vec<Vertex<'a>>> = BTreeMap::new();
    for link in links {
        let u = Vertex::Node(link.from_node.as_str());
        let v = match (link.to_node.as_deref(), port_networks.effective(link)) {
            (Some(target), _) => Vertex::Node(target),
            (None, Some(net)) => Vertex::Network(net),
            (None, None) => continue,
        };
        if u != v {
            adj.entry(u).or_default().push(v);
            adj.entry(v).or_default().push(u);
        }
    }
    let mut visited = BTreeSet::new();
    let mut queue = std::collections::VecDeque::new();
    let start = Vertex::Node(from);
    visited.insert(start);
    queue.push_back(start);
    while let Some(curr) = queue.pop_front() {
        if curr == Vertex::Node(to) {
            return true;
        }
        if let Some(neighbors) = adj.get(&curr) {
            for &next in neighbors {
                if visited.insert(next) {
                    queue.push_back(next);
                }
            }
        }
    }
    false
}
