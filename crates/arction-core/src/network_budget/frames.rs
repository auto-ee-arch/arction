use super::{BandwidthDemand, BandwidthLoad};
use crate::model::{Frame, FrameFields, IdFormat, LoadedProject, Network, SendType};
use std::collections::{BTreeMap, BTreeSet};

// Express wire time in equivalent bits at the Network budget's capacity.
// Unknown payload contents use the conservative dynamic stuffing bound.
fn can_bits(network: &Network, frame: &Frame, extended: bool, fd: bool, brs: bool) -> f64 {
    let payload = 8 * frame.length_bytes;
    let stuff = |bits: u64| (bits - 1) / 4;
    let (slow, fast) = if fd {
        let header = if extended { 36 } else { 17 }; // SOF through BRS
        let data = 5 + payload; // ESI, DLC and payload
        let crc = if frame.length_bytes <= 16 {
            17 + 6
        } else {
            21 + 7
        }; // includes fixed stuff bits
        let nominal = header + stuff(header) + 13; // delimiter, ACK, EOF and intermission
        let switched = data + stuff(header + data) - stuff(header) + 4 + crc;
        (nominal, switched)
    } else {
        let stuffed = 34 + payload + if extended { 20 } else { 0 }; // SOF through CRC sequence
        (stuffed + stuff(stuffed) + 13, 0)
    };
    if let Some(rates) = &network.can_fd {
        let arb = rates.arbitration_bitrate_kbps;
        let data = if brs { rates.data_bitrate_kbps } else { arb };
        if arb > 0. && data > 0. {
            return (slow as f64 / arb + fast as f64 / data)
                * network.capacity_mbps().unwrap_or_default()
                * 1000.;
        }
    }
    (slow + fast) as f64
}

#[derive(Default)]
pub(super) struct Packing<'a> {
    pdus: BTreeMap<&'a str, BTreeSet<&'a str>>,
    costs: BTreeMap<(&'a str, &'a str), (&'a str, BandwidthDemand)>,
}

impl<'a> Packing<'a> {
    pub fn new(project: &'a LoadedProject) -> Self {
        let mut result = Self::default();
        if project.frames.is_empty() {
            return result;
        }
        let signals = project.signal_index();
        let networks: BTreeMap<_, _> = project
            .networks
            .iter()
            .map(|n| (&n.item.id, &n.item))
            .collect();
        let mut rates = BTreeMap::new();
        let mut mapped = BTreeSet::new();
        for p in &project.pdus {
            let mut avg_hz = 0f64;
            let mut peak_hz = 0f64;
            let payload_bits = p.item.length_bytes.unwrap_or_default().max(1) as f64 * 8.;
            for m in &p.item.mappings {
                if let Some(target) = signals.resolve(m) {
                    if let Some(element) = target.element {
                        mapped.insert(&element.id);
                    }
                    result
                        .pdus
                        .entry(&target.signal.id)
                        .or_default()
                        .insert(&p.item.id);
                    let signal = target.signal;
                    let frequency = |mbps: Option<f64>| {
                        signal.rate_hz.unwrap_or_else(|| {
                            mbps.or(signal.bandwidth_mbps).unwrap_or_default() * 1_000_000.
                                / payload_bits
                        })
                    };
                    avg_hz = avg_hz.max(frequency(signal.avg_mbps));
                    peak_hz = peak_hz.max(frequency(signal.peak_mbps));
                }
            }
            rates.insert(&p.item.id, (avg_hz, peak_hz));
        }
        for signal in &project.interfaces {
            if signal
                .item
                .data_elements
                .iter()
                .any(|e| !mapped.contains(&e.id))
            {
                result.pdus.remove(signal.item.id.as_str());
            }
        }
        let mut lin_rates = BTreeMap::new();
        for table in &project.schedule_tables {
            let cycle: f64 = table.item.slots.iter().map(|s| s.delay_ms).sum();
            if cycle > 0. {
                let mut frequencies = BTreeMap::new();
                for slot in &table.item.slots {
                    *frequencies.entry(&slot.frame).or_insert(0.) += 1000. / cycle;
                }
                for (id, hz) in frequencies {
                    let rate = lin_rates.entry((&table.item.network, id)).or_insert(0f64);
                    *rate = rate.max(hz);
                }
            }
        }
        for f in &project.frames {
            let f = &f.item;
            let Some(net) = networks.get(&f.network) else {
                continue;
            };
            let (bits, avg_hz, peak_hz) = match &f.fields {
                FrameFields::Can {
                    id_format,
                    fd,
                    brs,
                    cycle_ms,
                    send_type,
                    ..
                } => {
                    if f.length_bytes > 64 {
                        continue;
                    }
                    let cyclic = cycle_ms.filter(|ms| *ms > 0.).map_or(0., |ms| 1000. / ms);
                    let (avg, peak) = rates.get(&f.pdu).copied().unwrap_or_default();
                    let hz = |event: f64| {
                        if *send_type == SendType::Cyclic {
                            cyclic
                        } else {
                            cyclic.max(event)
                        }
                    };
                    (
                        can_bits(net, f, *id_format == IdFormat::Extended, *fd, *brs),
                        hz(avg),
                        hz(peak),
                    )
                }
                FrameFields::Lin { .. } => {
                    let hz = lin_rates
                        .get(&(&f.network, &f.id))
                        .copied()
                        .unwrap_or_default();
                    (f.lin_bits(), hz, hz)
                }
            };
            let avg_mbps = bits * avg_hz / 1_000_000.;
            let peak_mbps = bits * peak_hz / 1_000_000.;
            if peak_mbps > 0. && peak_mbps.is_finite() && avg_mbps.is_finite() {
                result.costs.insert(
                    (&f.network, &f.pdu),
                    (
                        &f.id,
                        BandwidthDemand {
                            avg_mbps,
                            peak_mbps,
                        },
                    ),
                );
            }
        }
        result
    }

    pub fn charge(
        &self,
        load: &mut BandwidthLoad,
        network: &str,
        signal: &str,
        estimate: BandwidthDemand,
    ) {
        let Some(pdus) = self
            .pdus
            .get(signal)
            .filter(|ps| ps.iter().all(|p| self.costs.contains_key(&(network, *p))))
        else {
            load.estimated = true;
            load.add(signal, estimate);
            return;
        };
        load.interfaces.insert(signal.into());
        for &pdu in pdus {
            let (frame, demand) = self.costs[&(network, pdu)];
            if load.frames.insert(frame.into()) {
                load.add(signal, demand);
            }
        }
    }
}

// Check a gateway only once an author has started framing the PDU.
// Entirely unpacked routes retain the estimate-only behavior.
pub(super) fn check_gateway_segments(
    project: &LoadedProject,
    routes: &BTreeMap<String, super::ResolvedInterfaceRoute>,
    problems: &mut Vec<super::Problem>,
) {
    if project.frames.is_empty() {
        return;
    }
    let buses: BTreeSet<_> = project
        .networks
        .iter()
        .filter(|n| {
            matches!(
                n.item
                    .technology
                    .as_deref()
                    .unwrap_or_default()
                    .to_ascii_lowercase()
                    .as_str(),
                "can" | "can_fd" | "canfd" | "can-fd" | "lin"
            )
        })
        .map(|n| &n.item.id)
        .collect();
    let mut segments = BTreeMap::<_, BTreeSet<_>>::new();
    for frame in &project.frames {
        segments
            .entry(&frame.item.pdu)
            .or_default()
            .insert(&frame.item.network);
    }
    let signals = project.signal_index();
    for pdu in &project.pdus {
        let Some(framed) = segments.get(&pdu.item.id) else {
            continue;
        };
        let traversed: BTreeSet<_> = pdu
            .item
            .mappings
            .iter()
            .filter_map(|m| signals.resolve(m))
            .filter_map(|target| routes.get(&target.signal.id))
            .flat_map(|r| &r.traversed_networks)
            .filter(|id| buses.contains(id))
            .collect();
        if traversed.len() < 2 {
            continue;
        }
        for network in traversed.difference(framed) {
            problems.push(super::Problem {
                code: "missing_frame_segment".into(),
                severity: super::Severity::Error,
                entity_id: Some(pdu.item.id.clone()),
                message: format!(
                    "PDU '{}' crosses a gateway and needs a Frame on Network '{network}'",
                    pdu.item.id
                ),
                file: Some(pdu.file.clone()),
                line: pdu.span.map(|s| s.start_line),
            });
        }
    }
}
