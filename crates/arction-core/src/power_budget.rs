use crate::diagnostics::{
    CheckStatus, Diagnostic, PowerBudgetReport, PowerChannelUtilization, PowerModeThresholds,
    PowerModeUtilization, PowerRailUtilization, Severity,
};
use crate::model::{LoadedProject, Node, PowerChannel, PowerLimit, PowerRail, Sourced};
use crate::validator::rule_severity;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const VOLTAGE_EPSILON: f64 = 1e-6;
const THRESHOLD_EPSILON: f64 = 1e-9;

#[derive(Debug, Clone, Copy)]
enum PowerResourceKind {
    PowerRail,
    PowerChannel,
}

impl PowerResourceKind {
    fn label(self) -> &'static str {
        match self {
            Self::PowerRail => "PowerRail",
            Self::PowerChannel => "PowerChannel",
        }
    }

    fn warn_code(self) -> &'static str {
        match self {
            Self::PowerRail => "power_rail_budget_warning",
            Self::PowerChannel => "power_channel_budget_warning",
        }
    }

    fn err_code(self) -> &'static str {
        match self {
            Self::PowerRail => "power_rail_budget_exceeded",
            Self::PowerChannel => "power_channel_budget_exceeded",
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct ChannelPower {
    output_w: f64,
    input_w: f64,
}

#[derive(Debug, Clone, Copy)]
struct PowerMeasurement {
    power_w: f64,
    input_power_w: Option<f64>,
    current_a: Option<f64>,
}

struct PowerModeEvalContext<'a> {
    kind: PowerResourceKind,
    id: &'a str,
    file: &'a str,
    mode: &'a str,
    thresholds: Option<PowerModeThresholds>,
}

pub struct PowerBudgetOutput {
    pub report: PowerBudgetReport,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn evaluate_power_budget(project: &LoadedProject) -> PowerBudgetOutput {
    let mut diagnostics = Vec::new();
    let (warning_pct, error_pct) = project.manifest.budgets.power_thresholds();

    let mut power_modes: Vec<String> = Vec::new();
    let mut seen_modes: BTreeSet<&str> = BTreeSet::new();
    for mode in &project.manifest.power_modes {
        if seen_modes.insert(mode.as_str()) {
            power_modes.push(mode.clone());
        }
    }

    let mut mode_thresholds: BTreeMap<String, PowerModeThresholds> = BTreeMap::new();
    for mode in &power_modes {
        let (warn, err) = project.manifest.budgets.power.mode_thresholds(mode);
        mode_thresholds.insert(
            mode.clone(),
            PowerModeThresholds {
                warning_pct: warn,
                error_pct: err,
            },
        );
    }

    let mut nodes_by_id: BTreeMap<&str, &Sourced<Node>> = BTreeMap::new();
    for s in &project.nodes {
        nodes_by_id.entry(s.item.id.as_str()).or_insert(s);
    }

    let mut rails_by_id: BTreeMap<&str, &Sourced<PowerRail>> = BTreeMap::new();
    for s in &project.power_rails {
        rails_by_id.entry(s.item.id.as_str()).or_insert(s);
    }

    let mut channels_by_id: BTreeMap<&str, &Sourced<PowerChannel>> = BTreeMap::new();
    for s in &project.power_channels {
        channels_by_id.entry(s.item.id.as_str()).or_insert(s);
    }

    // Deduplicated valid targets per channel and incoming feeds per target node
    let mut channel_targets: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut node_in_channels: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut node_out_channels: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut rail_channels: BTreeMap<&str, Vec<&str>> = BTreeMap::new();

    for (&ch_id, ch) in &channels_by_id {
        let targets: Vec<&str> = ch
            .item
            .targets
            .iter()
            .map(String::as_str)
            .filter(|t| nodes_by_id.contains_key(*t))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let has_valid_source = rails_by_id.contains_key(ch.item.source.as_str())
            || nodes_by_id.contains_key(ch.item.source.as_str());
        if has_valid_source {
            for &tgt in &targets {
                node_in_channels.entry(tgt).or_default().push(ch_id);
            }
        }
        channel_targets.insert(ch_id, targets);

        if rails_by_id.contains_key(ch.item.source.as_str()) {
            rail_channels
                .entry(ch.item.source.as_str())
                .or_default()
                .push(ch_id);
        } else if nodes_by_id.contains_key(ch.item.source.as_str()) {
            node_out_channels
                .entry(ch.item.source.as_str())
                .or_default()
                .push(ch_id);
        }
    }

    validate_share_ratio_totals(&nodes_by_id, &channels_by_id, &node_in_channels, &mut diagnostics);

    // Build node-to-node directed adjacency for cycle detection and topological sort
    let mut indegree: BTreeMap<&str, usize> =
        nodes_by_id.keys().map(|&id| (id, 0usize)).collect();
    let mut node_adj: BTreeMap<&str, Vec<(&str, &str)>> = BTreeMap::new();
    for (&src_node, ch_ids) in &node_out_channels {
        for &ch_id in ch_ids {
            if let Some(targets) = channel_targets.get(ch_id) {
                for &tgt_node in targets {
                    node_adj.entry(src_node).or_default().push((tgt_node, ch_id));
                    if let Some(deg) = indegree.get_mut(tgt_node) {
                        *deg += 1;
                    }
                }
            }
        }
    }

    // Detect power distribution cycles deterministically via Tarjan's SCC
    detect_power_cycles(&nodes_by_id, &channels_by_id, &node_adj, &mut diagnostics);

    // Topological sort of acyclic nodes (Kahn's algorithm)
    let mut queue: VecDeque<&str> = indegree
        .iter()
        .filter_map(|(&id, &deg)| (deg == 0).then_some(id))
        .collect();
    let mut topo_order: Vec<&str> = Vec::with_capacity(nodes_by_id.len());
    while let Some(u) = queue.pop_front() {
        topo_order.push(u);
        if let Some(neighbors) = node_adj.get(u) {
            for &(v, _) in neighbors {
                if let Some(deg) = indegree.get_mut(v) {
                    *deg -= 1;
                    if *deg == 0 {
                        queue.push_back(v);
                    }
                }
            }
        }
    }

    // Top-down voltage propagation & voltage-domain mismatch validation
    let mut voltage = VoltageResolver::new(&nodes_by_id, &mut diagnostics);
    let mut checked_channels: BTreeSet<&str> = BTreeSet::new();

    for (&rail_id, ch_ids) in &rail_channels {
        let rail_v = rails_by_id
            .get(rail_id)
            .map(|r| r.item.voltage_v)
            .filter(|v| v.is_finite() && *v > 0.0);
        for &ch_id in ch_ids {
            checked_channels.insert(ch_id);
            voltage.evaluate_channel(ch_id, channels_by_id[ch_id], rail_v, &channel_targets[ch_id]);
        }
    }

    for &node_id in &topo_order {
        let src_v = voltage.node_voltage(node_id);
        if let Some(ch_ids) = node_out_channels.get(node_id) {
            for &ch_id in ch_ids {
                checked_channels.insert(ch_id);
                voltage.evaluate_channel(
                    ch_id,
                    channels_by_id[ch_id],
                    src_v,
                    &channel_targets[ch_id],
                );
            }
        }
    }

    for (&ch_id, ch) in &channels_by_id {
        if checked_channels.contains(ch_id) {
            continue;
        }
        let src_v = voltage.node_voltage(ch.item.source.as_str());
        voltage.evaluate_channel(ch_id, ch, src_v, &channel_targets[ch_id]);
    }

    let (resolved_node_voltage, resolved_channel_voltage) = voltage.finalize(&channels_by_id);

    // Bottom-up power rollup per mode (acyclic DAG nodes)
    let mut channel_powers: BTreeMap<(&str, &str), ChannelPower> = BTreeMap::new();

    for mode in &power_modes {
        let mode_str = mode.as_str();
        let mut node_total_power: BTreeMap<&str, f64> = BTreeMap::new();

        for &node_id in topo_order.iter().rev() {
            let node = &nodes_by_id[node_id].item;
            let own_power =
                node_own_power(node, mode_str, resolved_node_voltage.get(node_id).copied());
            let mut downstream_power = 0.0;

            if let Some(ch_ids) = node_out_channels.get(node_id) {
                for &ch_id in ch_ids {
                    let power = compute_channel_power(
                        &channels_by_id[ch_id].item,
                        &channel_targets[ch_id],
                        &node_in_channels,
                        &node_total_power,
                    );
                    channel_powers.insert((ch_id, mode_str), power);
                    downstream_power += power.input_w;
                }
            }

            node_total_power.insert(node_id, own_power + downstream_power);
        }

        for (&ch_id, ch) in &channels_by_id {
            if channel_powers.contains_key(&(ch_id, mode_str)) {
                continue;
            }
            let power = compute_channel_power(
                &ch.item,
                &channel_targets[ch_id],
                &node_in_channels,
                &node_total_power,
            );
            channel_powers.insert((ch_id, mode_str), power);
        }
    }

    let mut channel_reports: BTreeMap<String, PowerChannelUtilization> = BTreeMap::new();
    for (&ch_id, ch) in &channels_by_id {
        let output_voltage = resolved_channel_voltage.get(ch_id).copied();
        let eff = effective_efficiency(ch.item.efficiency);
        let targets = channel_targets[ch_id]
            .iter()
            .map(|s| (*s).to_string())
            .collect();

        let mut modes_map = BTreeMap::new();
        let mut overall_status = CheckStatus::Ok;
        for mode in &power_modes {
            let power = channel_powers
                .get(&(ch_id, mode.as_str()))
                .copied()
                .unwrap_or_default();
            let measurement = PowerMeasurement {
                power_w: power.output_w,
                input_power_w: Some(power.input_w),
                current_a: output_voltage.map(|v| power.output_w / v),
            };
            let limit = resolve_mode_limits(
                ch.item.max_power_w,
                ch.item.max_current_a,
                &ch.item.mode_limits,
                mode,
            );
            let ctx = PowerModeEvalContext {
                kind: PowerResourceKind::PowerChannel,
                id: ch_id,
                file: &ch.file,
                mode,
                thresholds: valid_thresholds(mode_thresholds.get(mode)),
            };
            let util =
                evaluate_mode_utilization(project, &ctx, measurement, &limit, &mut diagnostics);
            overall_status = worst_status(overall_status, util.status);
            modes_map.insert(mode.clone(), util);
        }

        channel_reports.insert(
            ch_id.to_string(),
            PowerChannelUtilization {
                id: ch_id.to_string(),
                source: ch.item.source.clone(),
                targets,
                voltage_v: output_voltage,
                efficiency: eff,
                share_ratio: ch.item.share_ratio,
                modes: modes_map,
                status: overall_status,
            },
        );
    }

    let mut rail_reports: BTreeMap<String, PowerRailUtilization> = BTreeMap::new();
    for (&rail_id, rail) in &rails_by_id {
        let valid_v = rail.item.voltage_v.is_finite() && rail.item.voltage_v > 0.0;
        let ch_list = rail_channels.get(rail_id).cloned().unwrap_or_default();

        let mut modes_map = BTreeMap::new();
        let mut overall_status = CheckStatus::Ok;
        for mode in &power_modes {
            let total_power: f64 = ch_list
                .iter()
                .map(|&ch_id| {
                    channel_powers
                        .get(&(ch_id, mode.as_str()))
                        .map_or(0.0, |p| p.input_w)
                })
                .sum();
            let measurement = PowerMeasurement {
                power_w: total_power,
                input_power_w: None,
                current_a: valid_v.then_some(total_power / rail.item.voltage_v),
            };
            let limit = resolve_mode_limits(
                rail.item.max_power_w,
                rail.item.max_current_a,
                &rail.item.mode_limits,
                mode,
            );
            let ctx = PowerModeEvalContext {
                kind: PowerResourceKind::PowerRail,
                id: rail_id,
                file: &rail.file,
                mode,
                thresholds: valid_thresholds(mode_thresholds.get(mode)),
            };
            let util =
                evaluate_mode_utilization(project, &ctx, measurement, &limit, &mut diagnostics);
            overall_status = worst_status(overall_status, util.status);
            modes_map.insert(mode.clone(), util);
        }

        rail_reports.insert(
            rail_id.to_string(),
            PowerRailUtilization {
                id: rail_id.to_string(),
                voltage_v: rail.item.voltage_v,
                modes: modes_map,
                status: overall_status,
                channels: ch_list.into_iter().map(str::to_string).collect(),
            },
        );
    }

    PowerBudgetOutput {
        report: PowerBudgetReport {
            power_modes,
            warning_pct,
            error_pct,
            mode_thresholds,
            rails: rail_reports,
            channels: channel_reports,
        },
        diagnostics,
    }
}

fn validate_share_ratio_totals<'a>(
    nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
    channels_by_id: &BTreeMap<&'a str, &'a Sourced<PowerChannel>>,
    node_in_channels: &BTreeMap<&'a str, Vec<&'a str>>,
    diagnostics: &mut Vec<Diagnostic>,
) {
    for (&node_id, feeds) in node_in_channels {
        if feeds.len() <= 1 {
            continue;
        }
        let mut has_invalid_ratio = false;
        let mut total_share = 0.0;
        let mut feed_summary = Vec::with_capacity(feeds.len());
        for &ch_id in feeds {
            let ch = &channels_by_id[ch_id].item;
            match ch.share_ratio {
                Some(r) if r.is_finite() && (0.0..=1.0).contains(&r) => {
                    total_share += r;
                    feed_summary.push(format!("{ch_id} ({r:.2})"));
                }
                Some(_) => {
                    has_invalid_ratio = true;
                }
                None => {
                    total_share += 1.0;
                    feed_summary.push(format!("{ch_id} (1.00 default)"));
                }
            }
        }
        if !has_invalid_ratio && total_share < 1.0 - THRESHOLD_EPSILON {
            if let Some(node) = nodes_by_id.get(node_id) {
                diagnostics.push(Diagnostic {
                    code: "power_share_ratio_under_allocated".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "multi-fed Node '{node_id}' has supply PowerChannel share_ratio sum {total_share:.2} < 1.00 ({})",
                        feed_summary.join(", ")
                    ),
                    file: Some(node.file.clone()),
                    line: None,
                    entity_id: Some(node_id.to_string()),
                });
            }
        }
    }
}

fn compute_channel_power(
    ch: &PowerChannel,
    targets: &[&str],
    node_in_channels: &BTreeMap<&str, Vec<&str>>,
    node_total_power: &BTreeMap<&str, f64>,
) -> ChannelPower {
    let eff = effective_efficiency(ch.efficiency);
    let output_w: f64 = targets
        .iter()
        .map(|&tgt| {
            let feed_count = node_in_channels.get(tgt).map_or(0, Vec::len);
            let factor = target_share_factor(ch.share_ratio, feed_count);
            node_total_power.get(tgt).copied().unwrap_or(0.0) * factor
        })
        .sum();
    ChannelPower {
        output_w,
        input_w: output_w / eff,
    }
}

struct VoltageResolver<'a, 'd> {
    nodes_by_id: &'a BTreeMap<&'a str, &'a Sourced<Node>>,
    resolved_node_voltage: BTreeMap<&'a str, f64>,
    resolved_channel_voltage: BTreeMap<&'a str, f64>,
    inferred_node_voltages: BTreeMap<&'a str, Vec<(&'a str, f64)>>,
    diagnostics: &'d mut Vec<Diagnostic>,
}

impl<'a, 'd> VoltageResolver<'a, 'd> {
    fn new(
        nodes_by_id: &'a BTreeMap<&'a str, &'a Sourced<Node>>,
        diagnostics: &'d mut Vec<Diagnostic>,
    ) -> Self {
        let mut resolved_node_voltage = BTreeMap::new();
        for (&node_id, s) in nodes_by_id {
            if let Some(v) = s.item.voltage_v.filter(|v| v.is_finite() && *v > 0.0) {
                resolved_node_voltage.insert(node_id, v);
            }
        }
        Self {
            nodes_by_id,
            resolved_node_voltage,
            resolved_channel_voltage: BTreeMap::new(),
            inferred_node_voltages: BTreeMap::new(),
            diagnostics,
        }
    }

    fn node_voltage(&self, node_id: &str) -> Option<f64> {
        self.resolved_node_voltage.get(node_id).copied()
    }

    fn evaluate_channel(
        &mut self,
        ch_id: &'a str,
        ch: &'a Sourced<PowerChannel>,
        source_voltage: Option<f64>,
        targets: &[&'a str],
    ) {
        let explicit_ch_v = ch.item.voltage_v.filter(|v| v.is_finite() && *v > 0.0);

        if let (Some(v_src), Some(v_ch)) = (source_voltage, explicit_ch_v) {
            if (v_src - v_ch).abs() > VOLTAGE_EPSILON && ch.item.efficiency.is_none() {
                self.diagnostics.push(Diagnostic {
                    code: "voltage_domain_mismatch".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "PowerChannel '{ch_id}' declares {v_ch}V output from {v_src}V source '{}' without DC-DC conversion (set 'efficiency' to model voltage conversion)",
                        ch.item.source
                    ),
                    file: Some(ch.file.clone()),
                    line: None,
                    entity_id: Some(ch_id.to_string()),
                });
            }
        }

        let output_voltage = explicit_ch_v.or(source_voltage);
        if let Some(v_out) = output_voltage {
            self.resolved_channel_voltage.insert(ch_id, v_out);
            for &tgt in targets {
                let Some(node) = self.nodes_by_id.get(tgt) else {
                    continue;
                };
                if let Some(v_tgt) = node.item.voltage_v.filter(|v| v.is_finite() && *v > 0.0) {
                    if (v_out - v_tgt).abs() > VOLTAGE_EPSILON {
                        self.diagnostics.push(Diagnostic {
                            code: "voltage_domain_mismatch".to_string(),
                            severity: Severity::Error,
                            message: format!(
                                "PowerChannel '{ch_id}' supplies {v_out}V to Node '{tgt}' which expects {v_tgt}V"
                            ),
                            file: Some(ch.file.clone()),
                            line: None,
                            entity_id: Some(ch_id.to_string()),
                        });
                    }
                } else {
                    self.inferred_node_voltages
                        .entry(tgt)
                        .or_default()
                        .push((ch_id, v_out));
                    self.resolved_node_voltage.entry(tgt).or_insert(v_out);
                }
            }
        }
    }

    fn finalize(
        self,
        channels_by_id: &BTreeMap<&'a str, &'a Sourced<PowerChannel>>,
    ) -> (BTreeMap<&'a str, f64>, BTreeMap<&'a str, f64>) {
        for (&node_id, feeds) in &self.inferred_node_voltages {
            if let (Some(&(_, first_v)), Some(node)) =
                (feeds.first(), self.nodes_by_id.get(node_id))
            {
                if feeds
                    .iter()
                    .any(|&(_, v)| (v - first_v).abs() > VOLTAGE_EPSILON)
                {
                    let summary: Vec<String> = feeds
                        .iter()
                        .map(|(ch_id, v)| format!("{ch_id} ({v}V)"))
                        .collect();
                    self.diagnostics.push(Diagnostic {
                        code: "voltage_domain_mismatch".to_string(),
                        severity: Severity::Error,
                        message: format!(
                            "Node '{node_id}' is fed by PowerChannels with conflicting voltages: {}",
                            summary.join(", ")
                        ),
                        file: Some(node.file.clone()),
                        line: None,
                        entity_id: Some(node_id.to_string()),
                    });
                }
            }
        }

        for (&node_id, s) in self.nodes_by_id {
            if self.resolved_node_voltage.contains_key(node_id) {
                continue;
            }
            let has_current_draw = s.item.power_draw.values().any(|draw| {
                draw.power_w.is_none()
                    && draw
                        .current_a
                        .is_some_and(|i| i.is_finite() && i >= 0.0)
            });
            if has_current_draw {
                self.diagnostics.push(Diagnostic {
                    code: "missing_power_voltage".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "Node '{node_id}' declares 'current_a' power draw but has no 'voltage_v' and no upstream PowerRail/PowerChannel voltage"
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(node_id.to_string()),
                });
            }
        }

        for (&ch_id, ch) in channels_by_id {
            if self.resolved_channel_voltage.contains_key(ch_id) {
                continue;
            }
            let has_current_limit = ch.item.max_current_a.is_some()
                || ch
                    .item
                    .mode_limits
                    .values()
                    .any(|l| l.max_current_a.is_some());
            if has_current_limit {
                self.diagnostics.push(Diagnostic {
                    code: "missing_power_voltage".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "PowerChannel '{ch_id}' declares 'max_current_a' but its voltage cannot be resolved from its source or 'voltage_v'"
                    ),
                    file: Some(ch.file.clone()),
                    line: None,
                    entity_id: Some(ch_id.to_string()),
                });
            }
        }

        (self.resolved_node_voltage, self.resolved_channel_voltage)
    }
}

struct TarjanState<'a> {
    next_index: usize,
    indices: BTreeMap<&'a str, usize>,
    lowlink: BTreeMap<&'a str, usize>,
    on_stack: BTreeSet<&'a str>,
    stack: Vec<&'a str>,
    sccs: Vec<Vec<&'a str>>,
}

impl<'a> TarjanState<'a> {
    fn new() -> Self {
        Self {
            next_index: 0,
            indices: BTreeMap::new(),
            lowlink: BTreeMap::new(),
            on_stack: BTreeSet::new(),
            stack: Vec::new(),
            sccs: Vec::new(),
        }
    }

    fn strongconnect(&mut self, v: &'a str, adj: &BTreeMap<&'a str, Vec<(&'a str, &'a str)>>) {
        let idx = self.next_index;
        self.next_index += 1;
        self.indices.insert(v, idx);
        self.lowlink.insert(v, idx);
        self.stack.push(v);
        self.on_stack.insert(v);

        if let Some(neighbors) = adj.get(v) {
            for &(w, _) in neighbors {
                if !self.indices.contains_key(w) {
                    self.strongconnect(w, adj);
                    let low_w = self.lowlink[w];
                    let low_v = self.lowlink.get_mut(v).expect("v lowlink present");
                    *low_v = (*low_v).min(low_w);
                } else if self.on_stack.contains(w) {
                    let idx_w = self.indices[w];
                    let low_v = self.lowlink.get_mut(v).expect("v lowlink present");
                    *low_v = (*low_v).min(idx_w);
                }
            }
        }

        if self.lowlink[v] == self.indices[v] {
            let mut component = Vec::new();
            while let Some(w) = self.stack.pop() {
                self.on_stack.remove(w);
                component.push(w);
                if w == v {
                    break;
                }
            }
            component.sort_unstable();
            self.sccs.push(component);
        }
    }
}

fn detect_power_cycles<'a>(
    nodes_by_id: &BTreeMap<&'a str, &'a Sourced<Node>>,
    channels_by_id: &BTreeMap<&'a str, &'a Sourced<PowerChannel>>,
    node_adj: &BTreeMap<&'a str, Vec<(&'a str, &'a str)>>,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let mut state = TarjanState::new();
    for &node_id in nodes_by_id.keys() {
        if !state.indices.contains_key(node_id) {
            state.strongconnect(node_id, node_adj);
        }
    }

    for scc in state.sccs {
        let scc_set: BTreeSet<&str> = scc.iter().copied().collect();
        let mut cycle_channels: BTreeSet<&str> = BTreeSet::new();
        for &u in &scc {
            if let Some(neighbors) = node_adj.get(u) {
                for &(v, ch_id) in neighbors {
                    if scc_set.contains(v) {
                        cycle_channels.insert(ch_id);
                    }
                }
            }
        }

        if scc.len() > 1 || !cycle_channels.is_empty() {
            let first_ch = cycle_channels.iter().next().copied();
            let file = first_ch
                .and_then(|id| channels_by_id.get(id))
                .map(|s| s.file.clone());
            let entity_id = first_ch.map(str::to_string);
            let ch_list: Vec<&str> = cycle_channels.into_iter().collect();
            diagnostics.push(Diagnostic {
                code: "power_topology_cycle".to_string(),
                severity: Severity::Error,
                message: format!(
                    "power distribution cycle detected involving Nodes [{}] via PowerChannels [{}]",
                    scc.join(", "),
                    ch_list.join(", ")
                ),
                file,
                line: None,
                entity_id,
            });
        }
    }
}

fn effective_efficiency(eff: Option<f64>) -> f64 {
    eff.filter(|e| e.is_finite() && *e > 0.0 && *e <= 1.0)
        .unwrap_or(1.0)
}

fn target_share_factor(share_ratio: Option<f64>, feed_count: usize) -> f64 {
    if feed_count > 1 {
        share_ratio
            .filter(|r| r.is_finite() && (0.0..=1.0).contains(r))
            .unwrap_or(1.0)
    } else {
        1.0
    }
}

fn node_own_power(node: &Node, mode: &str, voltage_v: Option<f64>) -> f64 {
    let Some(draw) = node.power_draw.get(mode) else {
        return 0.0;
    };
    if draw.power_w.is_some() && draw.current_a.is_some() {
        return 0.0;
    }
    if let Some(p) = draw.power_w {
        if p.is_finite() && p >= 0.0 {
            return p;
        }
    }
    if let Some(i) = draw.current_a {
        if i.is_finite() && i >= 0.0 {
            if let Some(v) = voltage_v {
                return i * v;
            }
        }
    }
    0.0
}

fn resolve_mode_limits(
    base_power_w: Option<f64>,
    base_current_a: Option<f64>,
    mode_limits: &BTreeMap<String, PowerLimit>,
    mode: &str,
) -> PowerLimit {
    if let Some(limit) = mode_limits.get(mode) {
        if limit.max_power_w.is_some() || limit.max_current_a.is_some() {
            return limit.clone();
        }
    }
    PowerLimit {
        max_current_a: base_current_a,
        max_power_w: base_power_w,
    }
}

fn compute_pct(load: f64, cap: Option<f64>) -> Option<f64> {
    match cap {
        Some(c) if c > 0.0 && c.is_finite() => Some((load / c) * 100.0),
        Some(c) if c == 0.0 && load == 0.0 => Some(0.0),
        _ => None,
    }
}

fn valid_thresholds(t: Option<&PowerModeThresholds>) -> Option<PowerModeThresholds> {
    let &t = t?;
    (t.warning_pct.is_finite()
        && t.error_pct.is_finite()
        && t.warning_pct >= 0.0
        && t.error_pct >= 0.0
        && t.warning_pct <= t.error_pct)
        .then_some(t)
}

fn severity_to_status(severity: Severity) -> CheckStatus {
    match severity {
        Severity::Error => CheckStatus::Error,
        Severity::Warning => CheckStatus::Warning,
    }
}

fn worst_status(a: CheckStatus, b: CheckStatus) -> CheckStatus {
    match (a, b) {
        (CheckStatus::Error, _) | (_, CheckStatus::Error) => CheckStatus::Error,
        (CheckStatus::Warning, _) | (_, CheckStatus::Warning) => CheckStatus::Warning,
        _ => CheckStatus::Ok,
    }
}

fn evaluate_mode_utilization(
    project: &LoadedProject,
    ctx: &PowerModeEvalContext<'_>,
    measurement: PowerMeasurement,
    limit: &PowerLimit,
    diagnostics: &mut Vec<Diagnostic>,
) -> PowerModeUtilization {
    let power_utilization_pct = compute_pct(measurement.power_w, limit.max_power_w);
    let current_utilization_pct = measurement
        .current_a
        .and_then(|i| compute_pct(i, limit.max_current_a));
    let utilization_pct = match (power_utilization_pct, current_utilization_pct) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };

    let mut status = CheckStatus::Ok;
    if let Some(thresholds) = ctx.thresholds {
        let zero_power_breach =
            limit.max_power_w.is_some_and(|cap| cap == 0.0) && measurement.power_w > 0.0;
        let zero_current_breach = limit.max_current_a.is_some_and(|cap| cap == 0.0)
            && measurement.current_a.is_some_and(|i| i > 0.0);

        let kind_label = ctx.kind.label();
        let warn_code = ctx.kind.warn_code();
        let err_code = ctx.kind.err_code();

        if zero_power_breach || zero_current_breach {
            let alert = rule_severity(project, err_code, Severity::Error)
                .map(|sev| (err_code, sev))
                .or_else(|| {
                    rule_severity(project, warn_code, Severity::Warning)
                        .map(|sev| (warn_code, sev))
                });
            if let Some((code, sev)) = alert {
                status = severity_to_status(sev);
                diagnostics.push(Diagnostic {
                    code: code.to_string(),
                    severity: sev,
                    message: format!(
                        "{kind_label} '{}' in PowerMode '{}' draws {:.2} W{} against 0.00 capacity",
                        ctx.id,
                        ctx.mode,
                        measurement.power_w,
                        measurement
                            .current_a
                            .map(|i| format!(" ({i:.3} A)"))
                            .unwrap_or_default()
                    ),
                    file: Some(ctx.file.to_string()),
                    line: None,
                    entity_id: Some(ctx.id.to_string()),
                });
            }
        } else if let Some(util_pct) = utilization_pct {
            let breach = if util_pct > thresholds.error_pct + THRESHOLD_EPSILON {
                rule_severity(project, err_code, Severity::Error)
                    .map(|sev| (err_code, sev, "error", thresholds.error_pct))
                    .or_else(|| {
                        rule_severity(project, warn_code, Severity::Warning)
                            .map(|sev| (warn_code, sev, "warning", thresholds.warning_pct))
                    })
            } else if util_pct > thresholds.warning_pct + THRESHOLD_EPSILON {
                rule_severity(project, warn_code, Severity::Warning)
                    .map(|sev| (warn_code, sev, "warning", thresholds.warning_pct))
            } else {
                None
            };

            if let Some((code, sev, level_name, limit_pct)) = breach {
                status = severity_to_status(sev);
                let limit_summary = format_limit_summary(measurement, limit);
                diagnostics.push(Diagnostic {
                    code: code.to_string(),
                    severity: sev,
                    message: format!(
                        "{kind_label} '{}' in PowerMode '{}' utilization {util_pct:.1}% ({limit_summary}) exceeds {level_name} threshold {limit_pct:.1}%",
                        ctx.id, ctx.mode
                    ),
                    file: Some(ctx.file.to_string()),
                    line: None,
                    entity_id: Some(ctx.id.to_string()),
                });
            }
        }
    }

    PowerModeUtilization {
        power_w: measurement.power_w,
        input_power_w: measurement.input_power_w,
        current_a: measurement.current_a,
        max_power_w: limit.max_power_w,
        max_current_a: limit.max_current_a,
        power_utilization_pct,
        current_utilization_pct,
        utilization_pct,
        status,
    }
}

fn format_limit_summary(measurement: PowerMeasurement, limit: &PowerLimit) -> String {
    let mut parts = Vec::new();
    match limit.max_power_w {
        Some(cap) => parts.push(format!("{:.2} W / {cap:.2} W", measurement.power_w)),
        None => parts.push(format!("{:.2} W", measurement.power_w)),
    }
    if let Some(i) = measurement.current_a {
        match limit.max_current_a {
            Some(cap) => parts.push(format!("{i:.3} A / {cap:.3} A")),
            None => parts.push(format!("{i:.3} A")),
        }
    }
    parts.join(", ")
}
