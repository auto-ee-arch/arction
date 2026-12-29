use super::{BandwidthDemand, BandwidthLoad};
use crate::model::LoadedProject;
use std::collections::{BTreeMap, BTreeSet};

pub(super) enum SignalPacking<'a> {
    Opaque {
        pdus: BTreeSet<&'a str>,
    },
    Structured {
        total_bits: u64,
        elements: Vec<(u64, BTreeSet<&'a str>)>,
    },
}

#[derive(Default)]
pub(super) struct SignalPackingIndex<'a> {
    signals: BTreeMap<&'a str, SignalPacking<'a>>,
}

impl<'a> SignalPackingIndex<'a> {
    pub fn build(project: &'a LoadedProject) -> Self {
        let signals = project.signal_index();
        let mut opaque_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();
        let mut element_pdus: BTreeMap<&'a str, BTreeSet<&'a str>> = BTreeMap::new();

        for p in &project.pdus {
            for m in &p.item.mappings {
                let Some(target) = signals.resolve(m) else {
                    continue;
                };
                if let Some(element) = target.element {
                    element_pdus
                        .entry(element.id.as_str())
                        .or_default()
                        .insert(p.item.id.as_str());
                } else {
                    opaque_pdus
                        .entry(target.signal.id.as_str())
                        .or_default()
                        .insert(p.item.id.as_str());
                }
            }
        }

        let mut index = BTreeMap::new();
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
                index.insert(
                    s.id.as_str(),
                    SignalPacking::Structured {
                        total_bits,
                        elements,
                    },
                );
            } else if let Some(pdus) = opaque_pdus.remove(s.id.as_str()) {
                index.insert(s.id.as_str(), SignalPacking::Opaque { pdus });
            }
        }

        Self { signals: index }
    }

    pub fn pdu_ids(&self, signal: &str) -> BTreeSet<&'a str> {
        match self.signals.get(signal) {
            Some(SignalPacking::Opaque { pdus }) => pdus.clone(),
            Some(SignalPacking::Structured { elements, .. }) => elements
                .iter()
                .flat_map(|(_, pdus)| pdus.iter().copied())
                .collect(),
            None => BTreeSet::new(),
        }
    }

    pub fn charge(
        &self,
        load: &mut BandwidthLoad,
        signal: &str,
        estimate: BandwidthDemand,
        mut charge_pdu: impl FnMut(&mut BandwidthLoad, &'a str) -> bool,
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
                    if charge_pdu(load, pdu) {
                        packed = true;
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
                        if charge_pdu(load, pdu) {
                            element_packed = true;
                            any_packed = true;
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
