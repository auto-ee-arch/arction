use crate::diagnostics::{
    CheckStatus, ComputeBudgetReport, ComputeDimensionUtilization, ComputeNodeUtilization,
    ComputePartitionUtilization, Diagnostic, Severity,
};
use crate::model::{
    ComputePartition, ComputeResources, LoadedProject, LogicalFunction, Node, Sourced,
};
use crate::validator::rule_severity;
use std::collections::{BTreeMap, BTreeSet};

const THRESHOLD_EPSILON: f64 = 1e-9;

type DimensionGetter = fn(&ComputeResources) -> Option<f64>;

struct ComputeDimension {
    name: &'static str,
    getter: DimensionGetter,
}

const COMPUTE_DIMENSIONS: [ComputeDimension; 4] = [
    ComputeDimension {
        name: "cpu_cores",
        getter: |r| r.cpu_cores,
    },
    ComputeDimension {
        name: "ram_mb",
        getter: |r| r.ram_mb,
    },
    ComputeDimension {
        name: "flash_mb",
        getter: |r| r.flash_mb,
    },
    ComputeDimension {
        name: "npu_tops",
        getter: |r| r.npu_tops,
    },
];

#[derive(Debug, Clone, Copy)]
enum ComputeTarget<'a> {
    Node { node_id: &'a str },
    Partition { node_id: &'a str, part_id: &'a str },
}

impl<'a> ComputeTarget<'a> {
    fn warn_code(self) -> &'static str {
        match self {
            Self::Node { .. } => "compute_node_budget_warning",
            Self::Partition { .. } => "compute_partition_budget_warning",
        }
    }

    fn err_code(self) -> &'static str {
        match self {
            Self::Node { .. } => "compute_node_budget_exceeded",
            Self::Partition { .. } => "compute_partition_budget_exceeded",
        }
    }

    fn entity_id(self) -> &'a str {
        match self {
            Self::Node { node_id } => node_id,
            Self::Partition { part_id, .. } => part_id,
        }
    }

    fn describe(self) -> String {
        match self {
            Self::Node { node_id } => format!("Node '{node_id}'"),
            Self::Partition { node_id, part_id } => {
                format!("ComputePartition '{part_id}' on Node '{node_id}'")
            }
        }
    }
}

pub struct ComputeBudgetOutput {
    pub report: ComputeBudgetReport,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Default, Clone)]
struct DemandAccumulator {
    totals: BTreeMap<&'static str, f64>,
    functions: BTreeSet<String>,
}

impl DemandAccumulator {
    fn add_function(&mut self, func: &LogicalFunction) {
        self.functions.insert(func.id.clone());
        if let Some(demand) = &func.compute_demand {
            for dim in &COMPUTE_DIMENSIONS {
                if let Some(val) = (dim.getter)(demand).filter(|v| v.is_finite() && *v >= 0.0) {
                    *self.totals.entry(dim.name).or_insert(0.0) += val;
                }
            }
        }
    }

    fn get(&self, dim: &str) -> f64 {
        self.totals.get(dim).copied().unwrap_or(0.0)
    }
}

pub fn evaluate_compute_budget(project: &LoadedProject) -> ComputeBudgetOutput {
    let mut diagnostics = Vec::new();
    let (warning_pct, error_pct) = project.manifest.budgets.compute_thresholds();
    let thresholds = (warning_pct.is_finite()
        && error_pct.is_finite()
        && warning_pct >= 0.0
        && error_pct >= 0.0
        && warning_pct <= error_pct)
        .then_some((warning_pct, error_pct));

    let mut functions_by_id: BTreeMap<&str, &Sourced<LogicalFunction>> = BTreeMap::new();
    for s in &project.functions {
        functions_by_id.entry(s.item.id.as_str()).or_insert(s);
    }

    let mut nodes_by_id: BTreeMap<&str, &Sourced<Node>> = BTreeMap::new();
    let mut node_partitions_by_id: BTreeMap<&str, BTreeMap<&str, &ComputePartition>> =
        BTreeMap::new();
    for s in &project.nodes {
        let node_id = s.item.id.as_str();
        if nodes_by_id.contains_key(node_id) {
            continue;
        }
        nodes_by_id.insert(node_id, s);
        let mut parts: BTreeMap<&str, &ComputePartition> = BTreeMap::new();
        for part in &s.item.partitions {
            parts.entry(part.id.as_str()).or_insert(part);
        }
        node_partitions_by_id.insert(node_id, parts);
    }

    let mut node_demands: BTreeMap<&str, DemandAccumulator> = BTreeMap::new();
    let mut partition_demands: BTreeMap<(&str, &str), DemandAccumulator> = BTreeMap::new();
    let mut seen_allocated_fns: BTreeSet<&str> = BTreeSet::new();

    for alloc in &project.function_allocations {
        let fn_id = alloc.item.function.as_str();
        let Some(func) = functions_by_id.get(fn_id) else {
            continue;
        };
        if !seen_allocated_fns.insert(fn_id) {
            continue;
        }
        let node_id = alloc.item.node.as_str();
        let Some(sourced_node) = nodes_by_id.get(node_id) else {
            continue;
        };

        let node = &sourced_node.item;
        if node.partitions.is_empty() {
            if alloc.item.partition.is_some() {
                continue;
            }
            node_demands
                .entry(node_id)
                .or_default()
                .add_function(&func.item);
        } else {
            let Some(part_id) = alloc.item.partition.as_deref() else {
                continue;
            };
            if !node_partitions_by_id
                .get(node_id)
                .is_some_and(|parts| parts.contains_key(part_id))
            {
                continue;
            }
            partition_demands
                .entry((node_id, part_id))
                .or_default()
                .add_function(&func.item);
            node_demands
                .entry(node_id)
                .or_default()
                .add_function(&func.item);
        }
    }

    let mut node_reports: BTreeMap<String, ComputeNodeUtilization> = BTreeMap::new();
    for (&node_id, sourced_node) in &nodes_by_id {
        let node = &sourced_node.item;
        let parts_map = node_partitions_by_id.get(node_id);

        let mut partition_reports: BTreeMap<String, ComputePartitionUtilization> = BTreeMap::new();
        let mut node_status = CheckStatus::Ok;
        let mut node_max_util: Option<f64> = None;
        let mut partition_dim_worst_status: BTreeMap<&'static str, CheckStatus> = BTreeMap::new();

        if let Some(parts) = parts_map {
            for (&part_id, part) in parts {
                let acc = partition_demands
                    .get(&(node_id, part_id))
                    .cloned()
                    .unwrap_or_default();
                let mut part_dims = BTreeMap::new();
                let mut part_max_util: Option<f64> = None;
                let mut part_status = CheckStatus::Ok;
                let target = ComputeTarget::Partition { node_id, part_id };

                for dim in &COMPUTE_DIMENSIONS {
                    let demand = acc.get(dim.name);
                    let capacity = part
                        .compute_capacity
                        .as_ref()
                        .and_then(dim.getter)
                        .filter(|v| v.is_finite() && *v >= 0.0);
                    if demand == 0.0 && capacity.is_none() {
                        continue;
                    }
                    let ctx = DimensionEvalContext {
                        target,
                        file: &sourced_node.file,
                        dim_name: dim.name,
                        enforce_threshold: true,
                        thresholds,
                    };
                    let dim_util =
                        evaluate_dimension(project, &ctx, demand, capacity, &mut diagnostics);
                    if let Some(pct) = dim_util.utilization_pct {
                        part_max_util = Some(part_max_util.map_or(pct, |cur| cur.max(pct)));
                    }
                    part_status = worst_status(part_status, dim_util.status);
                    partition_dim_worst_status
                        .entry(dim.name)
                        .and_modify(|s| *s = worst_status(*s, dim_util.status))
                        .or_insert(dim_util.status);
                    part_dims.insert(dim.name.to_string(), dim_util);
                }

                if let Some(pct) = part_max_util {
                    node_max_util = Some(node_max_util.map_or(pct, |cur| cur.max(pct)));
                }
                node_status = worst_status(node_status, part_status);
                partition_reports.insert(
                    part_id.to_string(),
                    ComputePartitionUtilization {
                        id: part_id.to_string(),
                        dimensions: part_dims,
                        max_utilization_pct: part_max_util,
                        status: part_status,
                        functions: acc.functions.into_iter().collect(),
                    },
                );
            }
        }

        let node_acc = node_demands.remove(node_id).unwrap_or_default();
        let mut node_dims = BTreeMap::new();
        let node_target = ComputeTarget::Node { node_id };

        for dim in &COMPUTE_DIMENSIONS {
            let demand = node_acc.get(dim.name);
            let explicit_cap = node
                .compute_capacity
                .as_ref()
                .and_then(dim.getter)
                .filter(|v| v.is_finite() && *v >= 0.0);

            let (capacity, enforce_threshold) = match explicit_cap {
                Some(cap) => (Some(cap), true),
                None if !node.partitions.is_empty() => (
                    parts_map.and_then(|parts| {
                        aggregate_partition_capacity(parts, node_id, dim, &partition_demands)
                    }),
                    false,
                ),
                None => (None, false),
            };

            if demand == 0.0 && capacity.is_none() {
                continue;
            }
            let ctx = DimensionEvalContext {
                target: node_target,
                file: &sourced_node.file,
                dim_name: dim.name,
                enforce_threshold,
                thresholds,
            };
            let mut dim_util = evaluate_dimension(project, &ctx, demand, capacity, &mut diagnostics);
            if let Some(&part_dim_status) = partition_dim_worst_status.get(dim.name) {
                dim_util.status = worst_status(dim_util.status, part_dim_status);
            }
            if let Some(pct) = dim_util.utilization_pct {
                node_max_util = Some(node_max_util.map_or(pct, |cur| cur.max(pct)));
            }
            node_status = worst_status(node_status, dim_util.status);
            node_dims.insert(dim.name.to_string(), dim_util);
        }

        node_reports.insert(
            node_id.to_string(),
            ComputeNodeUtilization {
                id: node_id.to_string(),
                dimensions: node_dims,
                max_utilization_pct: node_max_util,
                status: node_status,
                functions: node_acc.functions.into_iter().collect(),
                partitions: partition_reports,
            },
        );
    }

    ComputeBudgetOutput {
        report: ComputeBudgetReport {
            warning_pct,
            error_pct,
            nodes: node_reports,
        },
        diagnostics,
    }
}

struct DimensionEvalContext<'a> {
    target: ComputeTarget<'a>,
    file: &'a str,
    dim_name: &'a str,
    enforce_threshold: bool,
    thresholds: Option<(f64, f64)>,
}

fn evaluate_dimension(
    project: &LoadedProject,
    ctx: &DimensionEvalContext<'_>,
    demand: f64,
    capacity: Option<f64>,
    diagnostics: &mut Vec<Diagnostic>,
) -> ComputeDimensionUtilization {
    let utilization_pct = compute_pct(demand, capacity);
    let mut status = CheckStatus::Ok;

    if ctx.enforce_threshold {
        if let (Some((warning_pct, error_pct)), Some(cap)) = (ctx.thresholds, capacity) {
            let warn_code = ctx.target.warn_code();
            let err_code = ctx.target.err_code();

            if cap == 0.0 && demand > 0.0 {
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
                            "{} dimension '{}' demands {demand:.2} against 0.00 capacity",
                            ctx.target.describe(),
                            ctx.dim_name
                        ),
                        file: Some(ctx.file.to_string()),
                        line: None,
                        entity_id: Some(ctx.target.entity_id().to_string()),
                    });
                }
            } else if let Some(util_pct) = utilization_pct {
                let breach = if util_pct > error_pct + THRESHOLD_EPSILON {
                    rule_severity(project, err_code, Severity::Error)
                        .map(|sev| (err_code, sev, "error", error_pct))
                        .or_else(|| {
                            rule_severity(project, warn_code, Severity::Warning)
                                .map(|sev| (warn_code, sev, "warning", warning_pct))
                        })
                } else if util_pct > warning_pct + THRESHOLD_EPSILON {
                    rule_severity(project, warn_code, Severity::Warning)
                        .map(|sev| (warn_code, sev, "warning", warning_pct))
                } else {
                    None
                };

                if let Some((code, sev, level_name, limit_pct)) = breach {
                    status = severity_to_status(sev);
                    diagnostics.push(Diagnostic {
                        code: code.to_string(),
                        severity: sev,
                        message: format!(
                            "{} dimension '{}' utilization {util_pct:.1}% ({demand:.2} / {cap:.2}) exceeds {level_name} threshold {limit_pct:.1}%",
                            ctx.target.describe(),
                            ctx.dim_name
                        ),
                        file: Some(ctx.file.to_string()),
                        line: None,
                        entity_id: Some(ctx.target.entity_id().to_string()),
                    });
                }
            }
        }
    }

    ComputeDimensionUtilization {
        demand,
        capacity,
        utilization_pct,
        status,
    }
}

fn aggregate_partition_capacity(
    parts: &BTreeMap<&str, &ComputePartition>,
    node_id: &str,
    dim: &ComputeDimension,
    partition_demands: &BTreeMap<(&str, &str), DemandAccumulator>,
) -> Option<f64> {
    let mut sum = 0.0;
    let mut any_cap = false;
    for (&part_id, part) in parts {
        let cap = part
            .compute_capacity
            .as_ref()
            .and_then(dim.getter)
            .filter(|v| v.is_finite() && *v >= 0.0);
        match cap {
            Some(c) => {
                sum += c;
                any_cap = true;
            }
            None => {
                let part_demand = partition_demands
                    .get(&(node_id, part_id))
                    .map_or(0.0, |a| a.get(dim.name));
                if part_demand > 0.0 {
                    return None;
                }
            }
        }
    }
    any_cap.then_some(sum)
}

fn compute_pct(demand: f64, capacity: Option<f64>) -> Option<f64> {
    match capacity {
        Some(c) if c > 0.0 && c.is_finite() => Some((demand / c) * 100.0),
        Some(c) if c == 0.0 && demand == 0.0 => Some(0.0),
        _ => None,
    }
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
