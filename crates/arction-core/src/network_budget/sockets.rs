use super::{BandwidthDemand, BandwidthLoad};
use crate::addressing::segment_links_between;
use crate::model::{LengthKind, Link, LoadedProject, PortNetworks, SocketConnection, SocketProtocol};
use crate::problems::{Problem, Severity};
use std::collections::{BTreeMap, BTreeSet};

const ETH_MTU_BYTES: u64 = 1500;
const IPV4_HEADER_BYTES: u64 = 20;
const UDP_HEADER_BYTES: u64 = 8;
const TCP_HEADER_BYTES: u64 = 20;
const TCP_MSS_BYTES: u64 = ETH_MTU_BYTES - IPV4_HEADER_BYTES - TCP_HEADER_BYTES; // 1460
const ETH_L2_UNTAGGED_BYTES: u64 = 18; // 14 B MAC+EtherType + 4 B FCS
const ETH_L2_VLAN_TAG_BYTES: u64 = 4; // 802.1Q tag
const ETH_MIN_FRAME_BYTES: u64 = 64;
const IPV4_MAX_FRAG_PAYLOAD: u64 = ((ETH_MTU_BYTES - IPV4_HEADER_BYTES) / 8) * 8; // 1480

fn eth_l2_bytes(has_vlan: bool) -> u64 {
    ETH_L2_UNTAGGED_BYTES + if has_vlan { ETH_L2_VLAN_TAG_BYTES } else { 0 }
}

fn udp_wire_bytes(pdu_len: u64, has_vlan: bool) -> (f64, bool) {
    let l2 = eth_l2_bytes(has_vlan);
    let ip_payload = UDP_HEADER_BYTES + pdu_len;
    if ip_payload + IPV4_HEADER_BYTES <= ETH_MTU_BYTES {
        let frame = (ip_payload + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES);
        (frame as f64, false)
    } else {
        let full_frags = ip_payload / IPV4_MAX_FRAG_PAYLOAD;
        let rem = ip_payload % IPV4_MAX_FRAG_PAYLOAD;
        let full_frame = (IPV4_MAX_FRAG_PAYLOAD + IPV4_HEADER_BYTES + l2) as f64;
        let rem_frame = if rem > 0 {
            (rem + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES) as f64
        } else {
            0.0
        };
        ((full_frags as f64) * full_frame + rem_frame, true)
    }
}

fn tcp_wire_bytes(pdu_len: u64, has_vlan: bool, overhead_factor: Option<f64>) -> f64 {
    if let Some(factor) = overhead_factor.filter(|f| f.is_finite() && *f >= 1.0) {
        return (pdu_len as f64) * factor;
    }
    let l2 = eth_l2_bytes(has_vlan);
    let segments = pdu_len.div_ceil(TCP_MSS_BYTES).max(1);
    let full_segs = segments - 1;
    let last_len = pdu_len - full_segs * TCP_MSS_BYTES;
    let full_seg_bytes = (TCP_MSS_BYTES + TCP_HEADER_BYTES + IPV4_HEADER_BYTES + l2) as f64;
    let last_seg_bytes =
        (last_len + TCP_HEADER_BYTES + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES) as f64;
    let ack_bytes = (TCP_HEADER_BYTES + IPV4_HEADER_BYTES + l2).max(ETH_MIN_FRAME_BYTES) as f64;
    let data_bytes = (full_segs as f64) * full_seg_bytes + last_seg_bytes;
    // Default 1 pure ACK per 2 segments; segment count is used only for overhead estimation.
    data_bytes + (segments as f64 * 0.5) * ack_bytes
}

pub(super) type ResourcePduEntries<'a> =
    BTreeMap<(&'a str, &'a str), Vec<(&'a str, BandwidthDemand)>>;

enum SignalPacking<'a> {
    Opaque {
        pdus: BTreeSet<&'a str>,
    },
    Structured {
        total_bits: u64,
        elements: Vec<(u64, BTreeSet<&'a str>)>,
    },
}

struct SocketPduCost<'a> {
    socket: &'a SocketConnection,
    unit_key: String,
    demand: BandwidthDemand,
}

#[derive(Default)]
pub(super) struct SocketPacking<'a> {
    signals: BTreeMap<&'a str, SignalPacking<'a>>,
    by_pdu: BTreeMap<&'a str, Vec<SocketPduCost<'a>>>,
}

impl<'a> SocketPacking<'a> {
    pub fn new(
        project: &'a LoadedProject,
        interface_demands: &BTreeMap<&'a str, BandwidthDemand>,
        problems: &mut Vec<Problem>,
    ) -> Self {
        let mut result = Self::default();
        if !project.manifest.supports_v2_packing() || project.socket_connections.is_empty() {
            return result;
        }
        let signals = project.signal_index();
        let pdus_by_id: BTreeMap<&'a str, &'a crate::model::Pdu> = project
            .pdus
            .iter()
            .map(|p| (p.item.id.as_str(), &p.item))
            .collect();

        let mut pdu_rates: BTreeMap<&'a str, (f64, f64)> = BTreeMap::new();
        let mut pdu_var_demands: BTreeMap<&'a str, BandwidthDemand> = BTreeMap::new();
        let mut pdu_has_iface_vlan: BTreeMap<&'a str, bool> = BTreeMap::new();
        let mut opaque_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();
        let mut element_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();

        for p in &project.pdus {
            let pdu = &p.item;
            let mut avg_hz = 0.0f64;
            let mut peak_hz = 0.0f64;
            let mut var_avg = 0.0f64;
            let mut var_peak = 0.0f64;
            let mut seen_var_ifaces = BTreeSet::new();
            let mut has_vlan = false;

            for m in &pdu.mappings {
                let Some(target) = signals.resolve(m) else {
                    continue;
                };
                if let Some(element) = target.element {
                    element_pdus
                        .entry(element.id.as_str())
                        .or_default()
                        .insert(pdu.id.as_str());
                } else {
                    opaque_pdus
                        .entry(target.signal.id.as_str())
                        .or_default()
                        .insert(pdu.id.as_str());
                }
                if target.signal.vlan_id.is_some() {
                    has_vlan = true;
                }
                if pdu.length_kind == LengthKind::Fixed {
                    let (sig_avg, sig_peak) = target.signal.pdu_rate_hz(pdu.length_bytes);
                    avg_hz = avg_hz.max(sig_avg);
                    peak_hz = peak_hz.max(sig_peak);
                } else if seen_var_ifaces.insert(target.signal.id.as_str()) {
                    if let Some(&d) = interface_demands.get(target.signal.id.as_str()) {
                        var_avg += d.avg_mbps;
                        var_peak += d.peak_mbps;
                    }
                }
            }
            pdu_rates.insert(pdu.id.as_str(), (avg_hz, peak_hz));
            pdu_var_demands.insert(
                pdu.id.as_str(),
                BandwidthDemand {
                    avg_mbps: var_avg,
                    peak_mbps: var_peak,
                },
            );
            pdu_has_iface_vlan.insert(pdu.id.as_str(), has_vlan);
        }

        for signal in &project.interfaces {
            let s = &signal.item;
            if !s.data_elements.is_empty() {
                let total_bits: u64 = s.data_elements.iter().map(|e| e.length_bits).sum();
                let elements = s
                    .data_elements
                    .iter()
                    .map(|e| {
                        (
                            e.length_bits,
                            element_pdus.remove(e.id.as_str()).unwrap_or_default(),
                        )
                    })
                    .collect();
                result.signals.insert(
                    s.id.as_str(),
                    SignalPacking::Structured {
                        total_bits,
                        elements,
                    },
                );
            } else if let Some(pdus) = opaque_pdus.remove(s.id.as_str()) {
                result
                    .signals
                    .insert(s.id.as_str(), SignalPacking::Opaque { pdus });
            }
        }

        let frag_severity =
            crate::validator::rule_severity(project, "udp_fragmentation", Severity::Warning);

        for sourced in &project.socket_connections {
            let sc = &sourced.item;
            for pdu_id in &sc.pdus {
                let Some(&pdu) = pdus_by_id.get(pdu_id.as_str()) else {
                    continue;
                };
                let has_vlan =
                    sc.vlan_id.is_some() || pdu_has_iface_vlan.get(pdu.id.as_str()).copied().unwrap_or(false);

                let demand = match pdu.length_kind {
                    LengthKind::Variable => pdu_var_demands
                        .get(pdu.id.as_str())
                        .copied()
                        .unwrap_or(BandwidthDemand {
                            avg_mbps: 0.0,
                            peak_mbps: 0.0,
                        }),
                    LengthKind::Fixed => {
                        let Some(len) = pdu.length_bytes.filter(|&n| n > 0) else {
                            continue;
                        };
                        let (avg_hz, peak_hz) = pdu_rates
                            .get(pdu.id.as_str())
                            .copied()
                            .unwrap_or((0.0, 0.0));
                        let wire_bytes = match sc.protocol {
                            SocketProtocol::Udp => {
                                let (bytes, fragmented) = udp_wire_bytes(len, has_vlan);
                                if fragmented {
                                    if let Some(severity) = frag_severity {
                                        let datagram_bytes = len + UDP_HEADER_BYTES + IPV4_HEADER_BYTES;
                                        problems.push(Problem {
                                            code: "udp_fragmentation".into(),
                                            severity,
                                            message: format!(
                                                "SocketConnection '{}' UDP PDU '{}' ({datagram_bytes} B IP datagram) exceeds {ETH_MTU_BYTES} B MTU and requires IP fragmentation",
                                                sc.id, pdu.id
                                            ),
                                            file: Some(sourced.file.clone()),
                                            line: sourced.span.map(|sp| sp.start_line),
                                            entity_id: Some(sc.id.clone()),
                                        });
                                    }
                                }
                                bytes
                            }
                            SocketProtocol::Tcp => tcp_wire_bytes(
                                len,
                                has_vlan,
                                sc.tcp.as_ref().and_then(|t| t.overhead_factor),
                            ),
                        };
                        let avg_mbps = wire_bytes * 8.0 * avg_hz / 1_000_000.0;
                        let peak_mbps = wire_bytes * 8.0 * peak_hz / 1_000_000.0;
                        if !avg_mbps.is_finite() || !peak_mbps.is_finite() {
                            continue;
                        }
                        BandwidthDemand {
                            avg_mbps,
                            peak_mbps,
                        }
                    }
                };

                result.by_pdu.entry(pdu.id.as_str()).or_default().push(SocketPduCost {
                    socket: sc,
                    unit_key: format!("{}:{}", sc.id, pdu.id),
                    demand,
                });
            }
        }

        result
    }

    pub fn plan_interface(
        &'a self,
        signal: &'a str,
        traversed_links: &BTreeSet<&'a str>,
        traversed_networks: &BTreeSet<&'a str>,
        links: &BTreeMap<&'a str, &'a Link>,
        bindings: &PortNetworks<'a>,
    ) -> InterfaceSocketPlan<'a> {
        let mut plan = InterfaceSocketPlan::default();
        let Some(packing) = self.signals.get(signal) else {
            return plan;
        };
        let pdu_ids: BTreeSet<&'a str> = match packing {
            SignalPacking::Opaque { pdus } => pdus.clone(),
            SignalPacking::Structured { elements, .. } => {
                elements.iter().flat_map(|(_, pdus)| pdus.iter().copied()).collect()
            }
        };

        for pdu_id in pdu_ids {
            let Some(entries) = self.by_pdu.get(pdu_id) else {
                continue;
            };
            for entry in entries {
                let mut seg_links: BTreeSet<&'a str> = BTreeSet::new();
                for consumer in &entry.socket.consumers {
                    if let Some(path_links) = segment_links_between(
                        entry.socket.provider.node.as_str(),
                        consumer.node.as_str(),
                        traversed_links,
                        links,
                    ) {
                        seg_links.extend(path_links);
                    }
                }
                if seg_links.is_empty() {
                    continue;
                }
                let mut seg_nets: BTreeSet<&'a str> = BTreeSet::new();
                for &link_id in &seg_links {
                    if let Some(link) = links.get(link_id) {
                        if let Some(net_id) = bindings.effective(link) {
                            seg_nets.insert(net_id);
                        }
                    }
                }
                if let Some(net_id) = entry.socket.network.as_deref() {
                    if traversed_networks.contains(net_id) {
                        seg_nets.insert(net_id);
                    }
                }
                for link_id in seg_links {
                    plan.link_entries
                        .entry((link_id, pdu_id))
                        .or_default()
                        .push((entry.unit_key.as_str(), entry.demand));
                }
                for net_id in seg_nets {
                    plan.network_entries
                        .entry((net_id, pdu_id))
                        .or_default()
                        .push((entry.unit_key.as_str(), entry.demand));
                }
            }
        }
        plan
    }

    pub fn charge_resource(
        &self,
        load: &mut BandwidthLoad,
        resource_id: &str,
        signal: &str,
        estimate: BandwidthDemand,
        entries: &ResourcePduEntries<'_>,
    ) {
        let Some(packing) = self.signals.get(signal) else {
            load.estimated = true;
            load.add(signal, estimate);
            return;
        };
        match packing {
            SignalPacking::Opaque { pdus } => {
                let mut packed = false;
                for &pdu in pdus {
                    if let Some(items) = entries.get(&(resource_id, pdu)) {
                        packed = true;
                        for &(unit_key, demand) in items {
                            load.add_socket(unit_key, demand);
                        }
                    }
                }
                if packed {
                    load.interfaces.insert(signal.into());
                } else {
                    load.estimated = true;
                    load.add(signal, estimate);
                }
            }
            SignalPacking::Structured {
                total_bits,
                elements,
            } => {
                let mut unpacked_bits = 0u64;
                let mut any_packed = false;
                for (bits, pdus) in elements {
                    let mut element_packed = false;
                    for &pdu in pdus {
                        if let Some(items) = entries.get(&(resource_id, pdu)) {
                            element_packed = true;
                            any_packed = true;
                            for &(unit_key, demand) in items {
                                load.add_socket(unit_key, demand);
                            }
                        }
                    }
                    if !element_packed {
                        unpacked_bits += *bits;
                    }
                }
                if !any_packed {
                    load.estimated = true;
                    load.add(signal, estimate);
                } else if unpacked_bits > 0 && *total_bits > 0 {
                    let fraction = unpacked_bits as f64 / *total_bits as f64;
                    load.estimated = true;
                    load.add(
                        signal,
                        BandwidthDemand {
                            avg_mbps: estimate.avg_mbps * fraction,
                            peak_mbps: estimate.peak_mbps * fraction,
                        },
                    );
                } else {
                    load.interfaces.insert(signal.into());
                }
            }
        }
    }
}

#[derive(Default)]
pub(super) struct InterfaceSocketPlan<'a> {
    pub network_entries: ResourcePduEntries<'a>,
    pub link_entries: ResourcePduEntries<'a>,
}
