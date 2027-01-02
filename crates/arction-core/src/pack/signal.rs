use super::*;

const DEFAULT_VARIABLE_PDU_MAX_BYTES: u64 = 1472;
fn round_ms(ms: f64) -> f64 {
    (ms * 1_000_000.0).round() / 1_000_000.0
}

fn valid_can_fd_length(bytes: u64) -> u64 {
    Frame::next_valid_can_fd_length(bytes)
}

fn find_bus_entry_node<'a>(
    project: &'a LoadedProject,
    producer_node: &'a str,
    bus_net_id: &'a str,
    route: &ResolvedInterfaceRoute,
    links_by_id: &BTreeMap<&'a str, &'a Link>,
    port_networks: &PortNetworks<'a>,
) -> Option<&'a str> {
    let mut bus_attached_nodes: BTreeSet<&str> = BTreeSet::new();
    for link in &project.links {
        if port_networks.effective(&link.item) == Some(bus_net_id) {
            bus_attached_nodes.insert(link.item.from_node.as_str());
            if let Some(to) = link.item.to_node.as_deref() {
                bus_attached_nodes.insert(to);
            }
        }
    }
    find_first_matching_node_on_route(producer_node, &bus_attached_nodes, route, links_by_id)
        .or_else(|| bus_attached_nodes.into_iter().next())
}

impl Planner<'_> {
    pub(super) fn signal_pdus(&mut self, iface: &Interface, bus_nets: &[&Network]) -> Vec<String> {
        let crosses_can_fd = bus_nets
            .iter()
            .any(|n| n.bus_protocol() == Some(BusProtocol::CanFd));

        let mut iface_pdus: Vec<_> = self
            .coverage
            .pdu_ids(&iface.id)
            .into_iter()
            .map(str::to_owned)
            .collect();

        // 1. Draft PDU for unmapped DataElements or unmapped opaque Signal.
        if !iface.data_elements.is_empty() {
            let unmapped: Vec<_> = iface
                .data_elements
                .iter()
                .filter(|e| !self.coverage.is_mapped(&e.id))
                .collect();
            if !unmapped.is_empty() {
                let mut start_bit = 0u64;
                let mut mappings = Vec::with_capacity(unmapped.len());
                for elem in &unmapped {
                    mappings.push(SignalMapping {
                        element: Some(elem.id.clone()),
                        interface: None,
                        start_bit,
                        byte_order: ByteOrder::LittleEndian,
                    });
                    let Some(end_bit) = start_bit.checked_add(elem.length_bits) else {
                        self.draft.conflict_messages.push(format!(
                            "DataElement bit offset overflow on Signal '{}'",
                            iface.id
                        ));
                        return iface_pdus;
                    };
                    start_bit = end_bit;
                }
                let min_bytes = start_bit.div_ceil(8).max(1);
                let raw_bytes = if unmapped.len() == iface.data_elements.len() {
                    iface.payload_bytes.unwrap_or(min_bytes).max(min_bytes)
                } else {
                    min_bytes
                };
                let length_bytes = if crosses_can_fd {
                    valid_can_fd_length(raw_bytes)
                } else {
                    raw_bytes
                };
                let pdu_id = alloc_entity_id(
                    "pdu",
                    &iface_stem(&iface.id),
                    &mut self.allocator.used_entity_ids,
                );
                let pdu = Pdu {
                    id: pdu_id.clone(),
                    name: iface.name.clone(),
                    owner: None,
                    domain: None,
                    length_kind: LengthKind::Fixed,
                    length_bytes: Some(length_bytes),
                    max_length_bytes: None,
                    e2e: None,
                    secoc: None,
                    mappings,
                };
                self.pdu_lengths.insert(pdu_id.clone(), Some(length_bytes));
                iface_pdus.push(pdu_id.clone());
                self.draft.planned.push(PlannedPackEntity {
                    kind: EntityKind::Pdu,
                    id: pdu_id,
                    name: pdu.name.clone(),
                    target_file: self.draft.target_file.clone(),
                    interface_id: iface.id.clone(),
                    summary: format!(
                        "fixed {length_bytes} B ({} DataElement mapping(s))",
                        pdu.mappings.len()
                    ),
                });
                self.draft.records.push(EntityRecord::Pdu(pdu));
            }
        } else if iface_pdus.is_empty() {
            let is_variable_media = iface.payload_bytes.is_none() && bus_nets.is_empty();
            let pdu_id = alloc_entity_id(
                "pdu",
                &iface_stem(&iface.id),
                &mut self.allocator.used_entity_ids,
            );
            let (length_kind, length_bytes, max_length_bytes, summary) = if is_variable_media {
                (
                    LengthKind::Variable,
                    None,
                    Some(DEFAULT_VARIABLE_PDU_MAX_BYTES),
                    format!("variable (max {DEFAULT_VARIABLE_PDU_MAX_BYTES} B, opaque Signal)"),
                )
            } else {
                let raw_bytes = iface.payload_bytes.unwrap_or(8).max(1);
                let len = if crosses_can_fd {
                    valid_can_fd_length(raw_bytes)
                } else {
                    raw_bytes
                };
                (
                    LengthKind::Fixed,
                    Some(len),
                    None,
                    format!("fixed {len} B (opaque Signal)"),
                )
            };
            let pdu = Pdu {
                id: pdu_id.clone(),
                name: iface.name.clone(),
                owner: None,
                domain: None,
                length_kind,
                length_bytes,
                max_length_bytes,
                e2e: None,
                secoc: None,
                mappings: vec![SignalMapping {
                    element: None,
                    interface: Some(iface.id.clone()),
                    start_bit: 0,
                    byte_order: ByteOrder::LittleEndian,
                }],
            };
            self.pdu_lengths.insert(pdu_id.clone(), length_bytes);
            iface_pdus.push(pdu_id.clone());
            self.draft.planned.push(PlannedPackEntity {
                kind: EntityKind::Pdu,
                id: pdu_id,
                name: pdu.name.clone(),
                target_file: self.draft.target_file.clone(),
                interface_id: iface.id.clone(),
                summary,
            });
            self.draft.records.push(EntityRecord::Pdu(pdu));
        }

        iface_pdus
    }
    pub(super) fn frames(
        &mut self,
        iface: &Interface,
        route: &ResolvedInterfaceRoute,
        producer_node: &str,
        iface_pdus: &[String],
        bus_nets: &[&Network],
    ) {
        // 2. Draft Frames for uncovered bus segments.
        let payload: u128 = iface_pdus.iter()
            .filter_map(|id| self.pdu_lengths.get(id).copied().flatten())
            .map(u128::from).sum();
        let (_, peak_hz) = iface.pdu_rate_hz(Some(payload));
        for pdu_id in iface_pdus {
            let Some(Some(pdu_len)) = self.pdu_lengths.get(pdu_id).copied() else {
                continue;
            };
            for net in bus_nets {
                if self.coverage.has_frame(pdu_id, &net.id) {
                    continue;
                }
                let Some(sender) = find_bus_entry_node(
                    self.project,
                    producer_node,
                    &net.id,
                    route,
                    &self.links_by_id,
                    &self.port_networks,
                ) else {
                    let msg = format!(
                        "cannot determine transmitter Node for '{}' on Network '{}'",
                        iface.id, net.id
                    );
                    self.draft.conflict_messages.push(msg);
                    continue;
                };
                let (fields, summary) = match net.bus_protocol() {
                    Some(BusProtocol::Can | BusProtocol::CanFd) => {
                        let Some((can_id, id_format)) = self.allocator.alloc_can_id(&net.id) else {
                            self.draft
                                .conflict_messages
                                .push(format!("no free CAN IDs remaining on Network '{}'", net.id));
                            continue;
                        };
                        let fd = net.bus_protocol() == Some(BusProtocol::CanFd);
                        let brs = fd
                            && net
                                .can_fd
                                .as_ref()
                                .is_none_or(|c| c.data_bitrate_kbps > c.arbitration_bitrate_kbps);
                        let (send_type, cycle_ms) = if peak_hz > 0.0 {
                            (SendType::Cyclic, Some(round_ms(1000.0 / peak_hz)))
                        } else {
                            (SendType::Event, None)
                        };

                        (
                            FrameFields::Can {
                                can_id,
                                id_format,
                                fd,
                                brs,
                                send_type,
                                cycle_ms,
                                transmitter: sender.to_owned(),
                            },
                            format!(
                                "{} on {} (CAN ID 0x{can_id:X}, {pdu_len} B, tx {sender})",
                                if fd { "CAN-FD" } else { "CAN" },
                                net.id
                            ),
                        )
                    }
                    Some(BusProtocol::Lin) => {
                        let Some(lin_id) = self.allocator.alloc_lin_id(&net.id) else {
                            self.draft.conflict_messages.push(format!(
                                "no free LIN frame IDs remaining on Network '{}'",
                                net.id
                            ));
                            continue;
                        };

                        (
                            FrameFields::Lin {
                                frame_id: lin_id,
                                publisher: sender.to_owned(),
                            },
                            format!(
                                "LIN on {} (frame ID {lin_id}, {pdu_len} B, pub {sender})",
                                net.id
                            ),
                        )
                    }
                    None => continue,
                };
                let frame_stem = if bus_nets.len() > 1 {
                    format!(
                        "{}-{}",
                        iface_stem(&iface.id),
                        slugify(net.id.strip_prefix("net-").unwrap_or(&net.id))
                    )
                } else {
                    iface_stem(&iface.id)
                };
                let frame_id =
                    alloc_entity_id("frame", &frame_stem, &mut self.allocator.used_entity_ids);
                let frame = Frame {
                    id: frame_id.clone(),
                    name: iface.name.clone(),
                    network: net.id.clone(),
                    pdu: pdu_id.to_owned(),
                    length_bytes: pdu_len,
                    owner: None,
                    fields,
                };
                if matches!(frame.fields, FrameFields::Lin { .. }) {
                    match lin::PendingLinSlot::new(&frame, iface, net, peak_hz) {
                        Ok(slot) => self
                            .pending_lin_slots
                            .entry(net.id.clone())
                            .or_default()
                            .push(slot),
                        Err(message) => {
                            self.draft.conflict_messages.push(message);
                            continue;
                        }
                    }
                }
                self.coverage.add_frame(pdu_id, &net.id);
                self.draft.planned.push(PlannedPackEntity {
                    kind: EntityKind::Frame,
                    id: frame_id,
                    name: frame.name.clone(),
                    target_file: self.draft.target_file.clone(),
                    interface_id: iface.id.clone(),
                    summary,
                });
                self.draft.records.push(EntityRecord::Frame(frame));
            }
        }
    }
}
