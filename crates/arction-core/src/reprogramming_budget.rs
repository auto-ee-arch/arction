use crate::bandwidth::BandwidthUnit;
use crate::budget_common::{
    compute_pct, resolve_utilization_breach, resolve_zero_capacity_breach, severity_to_status,
    BudgetThresholds,
};
use crate::diagnostics::{DiagnosticRouteKind, ResolvedDiagnosticRoute};
use crate::model::{Link, LoadedProject, Network, Node, ReprogrammingBudgetConfig, Sourced};
use crate::problems::{
    CheckStatus, Problem, ReprogrammingBottleneckKind, ReprogrammingBudgetReport,
    ReprogrammingNodeBudget, Severity,
};
use std::collections::BTreeMap;

pub(crate) fn link_nominal_capacity_mbps(
    link: &Link,
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
) -> Option<f64> {
    if let Some(cap) = link.max_bandwidth_mbps.filter(|c| c.is_finite() && *c >= 0.0) {
        return Some(cap);
    }
    let port_cap = |node_id: &str, port_id: Option<&str>| -> Option<f64> {
        let port_id = port_id?;
        let node = nodes_by_id.get(node_id)?;
        let port = node.item.ports.iter().find(|p| p.id == port_id)?;
        port.capacity_mbps()
    };
    let mut best: Option<f64> = None;
    for cap in [
        port_cap(&link.from_node, link.from_port.as_deref()),
        link.to_node
            .as_deref()
            .and_then(|to| port_cap(to, link.to_port.as_deref())),
    ]
    .into_iter()
    .flatten()
    {
        best = Some(best.map_or(cap, |cur| cur.min(cap)));
    }
    best
}

fn route_bottleneck(
    route: &ResolvedDiagnosticRoute,
    networks_by_id: &BTreeMap<&str, &Sourced<Network>>,
    links_by_id: &BTreeMap<&str, &Link>,
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
) -> Option<(ReprogrammingBottleneckKind, String, f64)> {
    const TIE_EPS: f64 = 1e-12;
    let mut best: Option<(ReprogrammingBottleneckKind, String, f64)> = None;

    let mut consider = |kind: ReprogrammingBottleneckKind, id: &str, cap: f64| match &best {
        None => best = Some((kind, id.to_string(), cap)),
        Some((best_kind, _, best_cap)) => {
            if cap < *best_cap - TIE_EPS
                || ((cap - *best_cap).abs() <= TIE_EPS
                    && kind == ReprogrammingBottleneckKind::Network
                    && *best_kind == ReprogrammingBottleneckKind::Link)
            {
                best = Some((kind, id.to_string(), cap));
            }
        }
    };

    for net_id in &route.traversed_networks {
        if let Some(net) = networks_by_id.get(net_id.as_str()) {
            if let Some(cap) = net
                .item
                .capacity_mbps()
                .filter(|c| c.is_finite() && *c >= 0.0)
            {
                consider(ReprogrammingBottleneckKind::Network, net_id, cap);
            }
        }
    }

    for link_id in &route.traversed_links {
        if let Some(link) = links_by_id.get(link_id.as_str()) {
            if let Some(cap) = link_nominal_capacity_mbps(link, nodes_by_id) {
                consider(ReprogrammingBottleneckKind::Link, link_id, cap);
            }
        }
    }

    best
}

pub(crate) fn evaluate_reprogramming_budget(
    project: &LoadedProject,
    targets: &[&Sourced<Node>],
    routes: &[ResolvedDiagnosticRoute],
    nodes_by_id: &BTreeMap<&str, &Sourced<Node>>,
    networks_by_id: &BTreeMap<&str, &Sourced<Network>>,
    problems: &mut Vec<Problem>,
) -> ReprogrammingBudgetReport {
    let efficiency = project.manifest.budgets.reprogramming_efficiency();
    let (warning_pct, error_pct) = project.manifest.budgets.reprogramming_thresholds();
    let efficiency_valid = ReprogrammingBudgetConfig::is_valid_efficiency(efficiency);
    let thresholds = BudgetThresholds::valid(warning_pct, error_pct);

    let links_by_id: BTreeMap<&str, &Link> = project
        .links
        .iter()
        .map(|s| (s.item.id.as_str(), &s.item))
        .collect();

    let mut nodes_report = BTreeMap::new();

    for target in targets {
        let Some(reprog) = target
            .item
            .diagnostics
            .as_ref()
            .and_then(|d| d.reprogramming.as_ref())
        else {
            continue;
        };
        let target_id = target.item.id.as_str();
        let line = target.span.map(|s| s.start_line);

        let inputs_valid = reprog.image_mb.is_finite()
            && reprog.image_mb > 0.0
            && reprog.max_time_min.is_finite()
            && reprog.max_time_min > 0.0;

        let target_routes: Vec<&ResolvedDiagnosticRoute> =
            routes.iter().filter(|r| r.target == target_id).collect();
        let routed: Vec<&ResolvedDiagnosticRoute> = target_routes
            .iter()
            .copied()
            .filter(|r| r.kind != DiagnosticRouteKind::Unrouted)
            .collect();

        if !inputs_valid {
            nodes_report.insert(
                target_id.to_string(),
                ReprogrammingNodeBudget::unresolved(
                    target_id,
                    routed.first().map(|r| r.tester.clone()),
                    routed.first().and_then(|r| r.route_id.clone()),
                    reprog.image_mb,
                    reprog.max_time_min,
                    efficiency,
                    CheckStatus::Error,
                ),
            );
            continue;
        }

        if routed.is_empty() {
            let status = if target_routes.is_empty() {
                problems.push(Problem {
                    code: "reprogramming_route_unavailable".to_string(),
                    severity: Severity::Warning,
                    message: format!(
                        "Node '{target_id}' declares diagnostics.reprogramming ({:.2} MB, max {:.2} min) but no Tester Node exists in the project to resolve a diagnostic path",
                        reprog.image_mb, reprog.max_time_min
                    ),
                    file: Some(target.file.clone()),
                    line,
                    entity_id: Some(target_id.to_string()),
                });
                CheckStatus::Warning
            } else {
                // Diagnostic reachability/routing already emitted an Error problem.
                CheckStatus::Error
            };
            nodes_report.insert(
                target_id.to_string(),
                ReprogrammingNodeBudget::unresolved(
                    target_id,
                    target_routes.first().map(|r| r.tester.clone()),
                    target_routes.first().and_then(|r| r.route_id.clone()),
                    reprog.image_mb,
                    reprog.max_time_min,
                    efficiency,
                    status,
                ),
            );
            continue;
        }

        // Choose conservative worst-case (lowest bottleneck capacity) routed path across Testers.
        let mut chosen_route = routed[0];
        let mut chosen_bottleneck =
            route_bottleneck(chosen_route, networks_by_id, &links_by_id, nodes_by_id);
        for &candidate in &routed[1..] {
            let cand_bn = route_bottleneck(candidate, networks_by_id, &links_by_id, nodes_by_id);
            let replace = match (&chosen_bottleneck, &cand_bn) {
                (None, Some(_)) => true,
                (Some((_, _, cur_cap)), Some((_, _, cand_cap))) => *cand_cap < *cur_cap,
                _ => false,
            };
            if replace {
                chosen_route = candidate;
                chosen_bottleneck = cand_bn;
            }
        }

        let Some((bn_kind, bn_id, bn_mbps)) = chosen_bottleneck else {
            problems.push(Problem {
                code: "reprogramming_capacity_unknown".to_string(),
                severity: Severity::Warning,
                message: format!(
                    "Node '{target_id}' declares reprogramming ({:.2} MB, max {:.2} min) but no traversed Network or Link on diagnostic path from Tester '{}' specifies nominal bandwidth capacity",
                    reprog.image_mb, reprog.max_time_min, chosen_route.tester
                ),
                file: Some(target.file.clone()),
                line,
                entity_id: Some(target_id.to_string()),
            });
            nodes_report.insert(
                target_id.to_string(),
                ReprogrammingNodeBudget::unresolved(
                    target_id,
                    Some(chosen_route.tester.clone()),
                    chosen_route.route_id.clone(),
                    reprog.image_mb,
                    reprog.max_time_min,
                    efficiency,
                    CheckStatus::Warning,
                ),
            );
            continue;
        };

        if bn_mbps == 0.0 {
            let mut status = CheckStatus::Ok;
            if let Some((code, sev)) = resolve_zero_capacity_breach(
                project,
                "reprogramming_budget_warning",
                "reprogramming_budget_exceeded",
            ) {
                status = severity_to_status(sev);
                problems.push(Problem {
                    code: code.to_string(),
                    severity: sev,
                    message: format!(
                        "Node '{target_id}' reprogramming ({:.2} MB, max {:.2} min) traverses zero-capacity {} '{bn_id}'",
                        reprog.image_mb,
                        reprog.max_time_min,
                        bn_kind.display_name()
                    ),
                    file: Some(target.file.clone()),
                    line,
                    entity_id: Some(target_id.to_string()),
                });
            }
            let mut entry = ReprogrammingNodeBudget::unresolved(
                target_id,
                Some(chosen_route.tester.clone()),
                chosen_route.route_id.clone(),
                reprog.image_mb,
                reprog.max_time_min,
                efficiency,
                status,
            );
            entry.bottleneck_kind = Some(bn_kind);
            entry.bottleneck_id = Some(bn_id);
            entry.bottleneck_mbps = Some(0.0);
            nodes_report.insert(target_id.to_string(), entry);
            continue;
        }

        let (estimated_time_min, margin_min, utilization_pct, mut status) = if efficiency_valid {
            let est_min = (reprog.image_mb * 8.0) / (bn_mbps * efficiency) / 60.0;
            let margin = reprog.max_time_min - est_min;
            let util = compute_pct(est_min, Some(reprog.max_time_min));
            (Some(est_min), Some(margin), util, CheckStatus::Ok)
        } else {
            (None, None, None, CheckStatus::Error)
        };

        if let (Some(th), Some(util_pct), Some(est_min)) =
            (thresholds, utilization_pct, estimated_time_min)
        {
            if let Some(breach) = resolve_utilization_breach(
                project,
                util_pct,
                th,
                "reprogramming_budget_warning",
                "reprogramming_budget_exceeded",
            ) {
                status = severity_to_status(breach.severity);
                let bn_disp = BandwidthUnit::for_capacity(Some(bn_mbps)).measurement(bn_mbps);
                problems.push(Problem {
                    code: breach.code.to_string(),
                    severity: breach.severity,
                    message: format!(
                        "Node '{target_id}' Reprogramming Budget utilization {util_pct:.1}% ({est_min:.2} min / {:.2} min via {} '{bn_id}' at {bn_disp}, efficiency {efficiency:.2}) exceeds {} threshold {:.1}%",
                        reprog.max_time_min,
                        bn_kind.display_name(),
                        breach.level_name,
                        breach.limit_pct
                    ),
                    file: Some(target.file.clone()),
                    line,
                    entity_id: Some(target_id.to_string()),
                });
            }
        }

        nodes_report.insert(
            target_id.to_string(),
            ReprogrammingNodeBudget {
                node_id: target_id.to_string(),
                tester_id: Some(chosen_route.tester.clone()),
                route_id: chosen_route.route_id.clone(),
                image_mb: reprog.image_mb,
                max_time_min: reprog.max_time_min,
                efficiency,
                bottleneck_kind: Some(bn_kind),
                bottleneck_id: Some(bn_id),
                bottleneck_mbps: Some(bn_mbps),
                estimated_time_min,
                margin_min,
                utilization_pct,
                status,
            },
        );
    }

    ReprogrammingBudgetReport {
        efficiency,
        warning_pct,
        error_pct,
        nodes: nodes_report,
    }
}
