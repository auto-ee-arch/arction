use super::*;

pub(super) struct PendingLinSlot {
    frame_id: String,
    interface_id: String,
    delay_ms: f64,
    max_period_ms: f64,
}

impl PendingLinSlot {
    pub(super) fn new(frame: &Frame, iface: &Interface, net: &Network) -> Result<Self, String> {
        let speed_mbps = net
            .capacity_mbps()
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(0.0192);
        let min_delay = frame.min_lin_slot_ms(speed_mbps);
        let safe_min = (min_delay * 2.0).ceil() / 2.0;
        let (_, peak_hz) = iface.pdu_rate_hz(Some(frame.length_bytes));
        let max_period_ms = if peak_hz > 0.0 {
            1000.0 / peak_hz
        } else {
            f64::INFINITY
        };
        if min_delay > max_period_ms {
            return Err(format!("[lin_rate_violation] Interface '{}' on '{}' needs a slot of at least {min_delay:.4} ms but its period is {max_period_ms:.4} ms", iface.id, net.id));
        }
        let preferred = safe_min.max(10.0);
        let delay_ms = if max_period_ms.is_finite() && preferred > max_period_ms {
            safe_min.min(max_period_ms)
        } else {
            preferred
        };
        Ok(Self {
            frame_id: frame.id.clone(),
            interface_id: iface.id.clone(),
            delay_ms,
            max_period_ms,
        })
    }
}
impl Planner<'_> {
    pub(super) fn schedules(&mut self) {
        // Emit LIN ScheduleTables for any drafted LIN Frames, grouping into one table per LIN Network
        // whenever combined cycle time satisfies every frame's period, and splitting only if needed.
        for (net_id, slots_info) in std::mem::take(&mut self.pending_lin_slots) {
            let mut groups: Vec<Vec<PendingLinSlot>> = Vec::new();
            for item in slots_info {
                let placed = groups.iter_mut().find(|group| {
                    let next_total: f64 =
                        group.iter().map(|g| g.delay_ms).sum::<f64>() + item.delay_ms;
                    let min_period = group
                        .iter()
                        .map(|g| g.max_period_ms)
                        .fold(item.max_period_ms, f64::min);
                    next_total <= min_period + 1e-9
                });
                if let Some(group) = placed {
                    group.push(item);
                } else {
                    groups.push(vec![item]);
                }
            }

            let net_name = self
                .networks_by_id
                .get(net_id.as_str())
                .map(|n| n.name.as_str())
                .unwrap_or(net_id.as_str());
            let net_stem = slugify(net_id.strip_prefix("net-").unwrap_or(&net_id));
            for group in groups {
                let sched_id = alloc_entity_id(
                    "schedule",
                    &format!("{net_stem}-autopack"),
                    &mut self.allocator.used_entity_ids,
                );
                let primary_iface = group[0].interface_id.clone();
                let slots: Vec<ScheduleSlot> = group
                    .iter()
                    .map(|slot| ScheduleSlot {
                        frame: slot.frame_id.clone(),
                        delay_ms: slot.delay_ms,
                    })
                    .collect();
                let total_ms: f64 = slots.iter().map(|s| s.delay_ms).sum();
                let table = ScheduleTable {
                    id: sched_id.clone(),
                    name: format!("{net_name} Auto-Pack Schedule"),
                    network: net_id.clone(),
                    owner: None,
                    slots,
                };
                self.draft.planned.push(PlannedPackEntity {
                    kind: EntityKind::ScheduleTable,
                    id: sched_id,
                    name: table.name.clone(),
                    target_file: self.draft.target_file.clone(),
                    interface_id: primary_iface,
                    summary: format!(
                        "LIN schedule on {net_id} ({} slot(s), {total_ms:.1} ms cycle)",
                        table.slots.len()
                    ),
                });
                self.draft.records.push(EntityRecord::ScheduleTable(table));
            }
        }
    }
}
