use super::{
    normalize_zero, opt_f64_changed, union_keys, BudgetDeltas, BudgetStateChange,
    ComputeBudgetDelta, ComputeResourceKind, NetworkBudgetDelta, NetworkResourceKind,
    PowerBudgetDelta, PowerResourceKind, ReprogrammingBudgetDelta,
};
use crate::problems::{
    BandwidthUtilization, BudgetReport, ComputeBudgetReport, ComputeDimensionUtilization,
    NetworkBudgetReport, PowerBudgetReport, PowerModeUtilization, ReprogrammingBudgetReport,
};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn diff_budgets(base: &BudgetReport, head: &BudgetReport) -> BudgetDeltas {
    BudgetDeltas {
        network: diff_network_budgets(&base.network, &head.network),
        power: diff_power_budgets(&base.power, &head.power),
        compute: diff_compute_budgets(&base.compute, &head.compute),
        reprogramming: diff_reprogramming_budgets(&base.reprogramming, &head.reprogramming),
    }
}

fn opt_utilization_delta(before: Option<f64>, after: Option<f64>) -> Option<f64> {
    match (before, after) {
        (Some(b), Some(a)) => Some(normalize_zero(a - b)),
        _ => None,
    }
}

fn opt_quantity_delta(
    resource_before_exists: bool,
    resource_after_exists: bool,
    before: Option<f64>,
    after: Option<f64>,
) -> Option<f64> {
    match (before, after) {
        (Some(b), Some(a)) => Some(normalize_zero(a - b)),
        (None, Some(a)) if !resource_before_exists => Some(normalize_zero(a)),
        (Some(b), None) if !resource_after_exists => Some(normalize_zero(-b)),
        _ => None,
    }
}

fn diff_network_budgets(
    base: &NetworkBudgetReport,
    head: &NetworkBudgetReport,
) -> Vec<NetworkBudgetDelta> {
    let mut out = Vec::new();
    diff_bandwidth_map(
        NetworkResourceKind::Network,
        &base.networks,
        &head.networks,
        &mut out,
    );
    diff_bandwidth_map(
        NetworkResourceKind::Link,
        &base.links,
        &head.links,
        &mut out,
    );
    out.sort_by(|a, b| (a.kind, a.id.as_str()).cmp(&(b.kind, b.id.as_str())));
    out
}

fn diff_bandwidth_map(
    kind: NetworkResourceKind,
    base: &BTreeMap<String, BandwidthUtilization>,
    head: &BTreeMap<String, BandwidthUtilization>,
    out: &mut Vec<NetworkBudgetDelta>,
) {
    for id in union_keys(Some(base), Some(head)) {
        let b = base.get(id);
        let h = head.get(id);

        let before_avg = b.map(|u| u.avg_mbps);
        let after_avg = h.map(|u| u.avg_mbps);
        let before_peak = b.map(|u| u.peak_mbps);
        let after_peak = h.map(|u| u.peak_mbps);
        let before_max = b.and_then(|u| u.max_bandwidth_mbps);
        let after_max = h.and_then(|u| u.max_bandwidth_mbps);
        let before_avg_pct = b.and_then(|u| u.avg_utilization_pct);
        let after_avg_pct = h.and_then(|u| u.avg_utilization_pct);
        let before_peak_pct = b.and_then(|u| u.peak_utilization_pct);
        let after_peak_pct = h.and_then(|u| u.peak_utilization_pct);
        let before_status = b.map(|u| u.status);
        let after_status = h.map(|u| u.status);

        let base_ifaces: BTreeSet<&str> = b
            .map(|u| u.interfaces.iter().map(String::as_str).collect())
            .unwrap_or_default();
        let head_ifaces: BTreeSet<&str> = h
            .map(|u| u.interfaces.iter().map(String::as_str).collect())
            .unwrap_or_default();
        let added_interfaces: Vec<String> = head_ifaces
            .difference(&base_ifaces)
            .map(|s| (*s).to_string())
            .collect();
        let removed_interfaces: Vec<String> = base_ifaces
            .difference(&head_ifaces)
            .map(|s| (*s).to_string())
            .collect();

        let changed = b.is_none()
            || h.is_none()
            || opt_f64_changed(before_avg, after_avg)
            || opt_f64_changed(before_peak, after_peak)
            || opt_f64_changed(before_max, after_max)
            || opt_f64_changed(before_avg_pct, after_avg_pct)
            || opt_f64_changed(before_peak_pct, after_peak_pct)
            || before_status != after_status
            || !added_interfaces.is_empty()
            || !removed_interfaces.is_empty();

        if !changed {
            continue;
        }

        out.push(NetworkBudgetDelta {
            kind,
            id: id.to_string(),
            before_avg_mbps: before_avg,
            after_avg_mbps: after_avg,
            delta_avg_mbps: normalize_zero(after_avg.unwrap_or(0.0) - before_avg.unwrap_or(0.0)),
            before_peak_mbps: before_peak,
            after_peak_mbps: after_peak,
            delta_peak_mbps: normalize_zero(after_peak.unwrap_or(0.0) - before_peak.unwrap_or(0.0)),
            before_max_bandwidth_mbps: before_max,
            after_max_bandwidth_mbps: after_max,
            before_avg_utilization_pct: before_avg_pct,
            after_avg_utilization_pct: after_avg_pct,
            delta_avg_utilization_pct: opt_utilization_delta(before_avg_pct, after_avg_pct),
            before_peak_utilization_pct: before_peak_pct,
            after_peak_utilization_pct: after_peak_pct,
            delta_peak_utilization_pct: opt_utilization_delta(before_peak_pct, after_peak_pct),
            before_status,
            after_status,
            state_change: BudgetStateChange::classify(before_status, after_status),
            added_interfaces,
            removed_interfaces,
        });
    }
}

fn diff_power_budgets(
    base: &PowerBudgetReport,
    head: &PowerBudgetReport,
) -> Vec<PowerBudgetDelta> {
    let mut out = Vec::new();

    diff_power_resource_map(
        PowerResourceKind::PowerRail,
        &base.rails,
        &head.rails,
        |r| &r.modes,
        &mut out,
    );
    diff_power_resource_map(
        PowerResourceKind::PowerChannel,
        &base.channels,
        &head.channels,
        |c| &c.modes,
        &mut out,
    );

    out.sort_by(|a, b| {
        (a.kind, a.id.as_str(), a.mode.as_str()).cmp(&(b.kind, b.id.as_str(), b.mode.as_str()))
    });
    out
}

fn diff_power_resource_map<T, F>(
    kind: PowerResourceKind,
    base: &BTreeMap<String, T>,
    head: &BTreeMap<String, T>,
    modes_of: F,
    out: &mut Vec<PowerBudgetDelta>,
) where
    F: Fn(&T) -> &BTreeMap<String, PowerModeUtilization>,
{
    for id in union_keys(Some(base), Some(head)) {
        let base_modes = base.get(id).map(&modes_of);
        let head_modes = head.get(id).map(&modes_of);
        diff_power_modes(kind, id, base_modes, head_modes, out);
    }
}

fn diff_power_modes(
    kind: PowerResourceKind,
    id: &str,
    base_modes: Option<&BTreeMap<String, PowerModeUtilization>>,
    head_modes: Option<&BTreeMap<String, PowerModeUtilization>>,
    out: &mut Vec<PowerBudgetDelta>,
) {
    for mode in union_keys(base_modes, head_modes) {
        let b = base_modes.and_then(|m| m.get(mode));
        let h = head_modes.and_then(|m| m.get(mode));

        let before_power = b.map(|u| u.power_w);
        let after_power = h.map(|u| u.power_w);
        let before_current = b.and_then(|u| u.current_a);
        let after_current = h.and_then(|u| u.current_a);
        let before_max_power = b.and_then(|u| u.max_power_w);
        let after_max_power = h.and_then(|u| u.max_power_w);
        let before_max_current = b.and_then(|u| u.max_current_a);
        let after_max_current = h.and_then(|u| u.max_current_a);
        let before_pct = b.and_then(|u| u.utilization_pct);
        let after_pct = h.and_then(|u| u.utilization_pct);
        let before_status = b.map(|u| u.status);
        let after_status = h.map(|u| u.status);

        let changed = b.is_none()
            || h.is_none()
            || opt_f64_changed(before_power, after_power)
            || opt_f64_changed(before_current, after_current)
            || opt_f64_changed(before_max_power, after_max_power)
            || opt_f64_changed(before_max_current, after_max_current)
            || opt_f64_changed(before_pct, after_pct)
            || before_status != after_status;

        if !changed {
            continue;
        }

        out.push(PowerBudgetDelta {
            kind,
            id: id.to_string(),
            mode: mode.to_string(),
            before_power_w: before_power,
            after_power_w: after_power,
            delta_power_w: normalize_zero(after_power.unwrap_or(0.0) - before_power.unwrap_or(0.0)),
            before_current_a: before_current,
            after_current_a: after_current,
            delta_current_a: opt_quantity_delta(
                b.is_some(),
                h.is_some(),
                before_current,
                after_current,
            ),
            before_max_power_w: before_max_power,
            after_max_power_w: after_max_power,
            before_max_current_a: before_max_current,
            after_max_current_a: after_max_current,
            before_utilization_pct: before_pct,
            after_utilization_pct: after_pct,
            delta_utilization_pct: opt_utilization_delta(before_pct, after_pct),
            before_status,
            after_status,
            state_change: BudgetStateChange::classify(before_status, after_status),
        });
    }
}

fn diff_compute_budgets(
    base: &ComputeBudgetReport,
    head: &ComputeBudgetReport,
) -> Vec<ComputeBudgetDelta> {
    let mut out = Vec::new();

    for node_id in union_keys(Some(&base.nodes), Some(&head.nodes)) {
        let b_node = base.nodes.get(node_id);
        let h_node = head.nodes.get(node_id);

        diff_compute_dimensions(
            ComputeResourceKind::Node,
            node_id,
            None,
            b_node.map(|n| &n.dimensions),
            h_node.map(|n| &n.dimensions),
            &mut out,
        );

        let part_ids = union_keys(b_node.map(|n| &n.partitions), h_node.map(|n| &n.partitions));
        for part_id in part_ids {
            let b_part = b_node.and_then(|n| n.partitions.get(part_id));
            let h_part = h_node.and_then(|n| n.partitions.get(part_id));
            diff_compute_dimensions(
                ComputeResourceKind::ComputePartition,
                node_id,
                Some(part_id),
                b_part.map(|p| &p.dimensions),
                h_part.map(|p| &p.dimensions),
                &mut out,
            );
        }
    }

    out.sort_by(|a, b| {
        (
            a.node_id.as_str(),
            a.kind,
            a.partition_id.as_deref().unwrap_or(""),
            a.dimension.as_str(),
        )
            .cmp(&(
                b.node_id.as_str(),
                b.kind,
                b.partition_id.as_deref().unwrap_or(""),
                b.dimension.as_str(),
            ))
    });
    out
}

fn diff_compute_dimensions(
    kind: ComputeResourceKind,
    node_id: &str,
    partition_id: Option<&str>,
    base_dims: Option<&BTreeMap<String, ComputeDimensionUtilization>>,
    head_dims: Option<&BTreeMap<String, ComputeDimensionUtilization>>,
    out: &mut Vec<ComputeBudgetDelta>,
) {
    for dim in union_keys(base_dims, head_dims) {
        let b = base_dims.and_then(|m| m.get(dim));
        let h = head_dims.and_then(|m| m.get(dim));

        let before_demand = b.map(|u| u.demand);
        let after_demand = h.map(|u| u.demand);
        let before_capacity = b.and_then(|u| u.capacity);
        let after_capacity = h.and_then(|u| u.capacity);
        let before_pct = b.and_then(|u| u.utilization_pct);
        let after_pct = h.and_then(|u| u.utilization_pct);
        let before_status = b.map(|u| u.status);
        let after_status = h.map(|u| u.status);

        let changed = b.is_none()
            || h.is_none()
            || opt_f64_changed(before_demand, after_demand)
            || opt_f64_changed(before_capacity, after_capacity)
            || opt_f64_changed(before_pct, after_pct)
            || before_status != after_status;

        if !changed {
            continue;
        }

        out.push(ComputeBudgetDelta {
            kind,
            node_id: node_id.to_string(),
            partition_id: partition_id.map(str::to_string),
            dimension: dim.to_string(),
            before_demand,
            after_demand,
            delta_demand: normalize_zero(after_demand.unwrap_or(0.0) - before_demand.unwrap_or(0.0)),
            before_capacity,
            after_capacity,
            before_utilization_pct: before_pct,
            after_utilization_pct: after_pct,
            delta_utilization_pct: opt_utilization_delta(before_pct, after_pct),
            before_status,
            after_status,
            state_change: BudgetStateChange::classify(before_status, after_status),
        });
    }
}

fn diff_reprogramming_budgets(
    base: &ReprogrammingBudgetReport,
    head: &ReprogrammingBudgetReport,
) -> Vec<ReprogrammingBudgetDelta> {
    let mut out = Vec::new();

    for node_id in union_keys(Some(&base.nodes), Some(&head.nodes)) {
        let b = base.nodes.get(node_id);
        let h = head.nodes.get(node_id);

        let before_image_mb = b.map(|u| u.image_mb);
        let after_image_mb = h.map(|u| u.image_mb);
        let before_max_time_min = b.map(|u| u.max_time_min);
        let after_max_time_min = h.map(|u| u.max_time_min);
        let before_efficiency = b.map(|u| u.efficiency);
        let after_efficiency = h.map(|u| u.efficiency);
        let before_bottleneck_id = b.and_then(|u| u.bottleneck_id.clone());
        let after_bottleneck_id = h.and_then(|u| u.bottleneck_id.clone());
        let before_bottleneck_mbps = b.and_then(|u| u.bottleneck_mbps);
        let after_bottleneck_mbps = h.and_then(|u| u.bottleneck_mbps);
        let before_est = b.and_then(|u| u.estimated_time_min);
        let after_est = h.and_then(|u| u.estimated_time_min);
        let before_pct = b.and_then(|u| u.utilization_pct);
        let after_pct = h.and_then(|u| u.utilization_pct);
        let before_status = b.map(|u| u.status);
        let after_status = h.map(|u| u.status);

        let changed = b.is_none()
            || h.is_none()
            || opt_f64_changed(before_image_mb, after_image_mb)
            || opt_f64_changed(before_max_time_min, after_max_time_min)
            || opt_f64_changed(before_efficiency, after_efficiency)
            || before_bottleneck_id != after_bottleneck_id
            || opt_f64_changed(before_bottleneck_mbps, after_bottleneck_mbps)
            || opt_f64_changed(before_est, after_est)
            || opt_f64_changed(before_pct, after_pct)
            || before_status != after_status;

        if !changed {
            continue;
        }

        out.push(ReprogrammingBudgetDelta {
            node_id: node_id.to_string(),
            before_image_mb,
            after_image_mb,
            before_max_time_min,
            after_max_time_min,
            before_efficiency,
            after_efficiency,
            before_bottleneck_id,
            after_bottleneck_id,
            before_bottleneck_mbps,
            after_bottleneck_mbps,
            before_estimated_time_min: before_est,
            after_estimated_time_min: after_est,
            delta_estimated_time_min: opt_quantity_delta(
                b.is_some(),
                h.is_some(),
                before_est,
                after_est,
            ),
            before_utilization_pct: before_pct,
            after_utilization_pct: after_pct,
            delta_utilization_pct: opt_utilization_delta(before_pct, after_pct),
            before_status,
            after_status,
            state_change: BudgetStateChange::classify(before_status, after_status),
        });
    }

    out.sort_by(|a, b| a.node_id.cmp(&b.node_id));
    out
}
