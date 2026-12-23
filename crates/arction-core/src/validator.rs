use crate::diagnostics::{Diagnostic, Severity};
use crate::model::{ComputeResources, LoadedProject, PowerLimit, RuleSeverity};
use std::collections::{BTreeMap, BTreeSet};

const MANIFEST_FILENAME: &str = "arction.yaml";
const CONFIGURABLE_RULES: &[&str] = &[
    "unowned_element",
    "domain_missing_default_owner",
    "unallocated_function",
    "interface_missing_producer",
    "interface_no_consumers",
    "network_budget_warning",
    "network_budget_exceeded",
    "link_budget_warning",
    "link_budget_exceeded",
    "power_rail_budget_warning",
    "power_rail_budget_exceeded",
    "power_channel_budget_warning",
    "power_channel_budget_exceeded",
    "compute_node_budget_warning",
    "compute_node_budget_exceeded",
    "compute_partition_budget_warning",
    "compute_partition_budget_exceeded",
];

pub struct ValidationOutput {
    pub resolved_owners: BTreeMap<String, String>,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn validate_project(project: &LoadedProject) -> ValidationOutput {
    let mut diagnostics = Vec::new();
    validate_manifest(project, &mut diagnostics);
    validate_ids(project, &mut diagnostics);
    validate_numeric_fields(project, &mut diagnostics);
    validate_references(project, &mut diagnostics);
    let resolved_owners = resolve_and_validate_owners(project, &mut diagnostics);
    validate_warnings(project, &mut diagnostics);

    ValidationOutput {
        resolved_owners,
        diagnostics,
    }
}

fn validate_manifest(project: &LoadedProject, diagnostics: &mut Vec<Diagnostic>) {
    if let Some(meta) = &project.manifest.project {
        if !is_valid_slug(&meta.id) {
            diagnostics.push(Diagnostic {
                code: "invalid_slug_id".to_string(),
                severity: Severity::Error,
                message: format!(
                    "Project id '{}' in {MANIFEST_FILENAME} is not a valid slug",
                    meta.id
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: Some(meta.id.clone()),
            });
        }
    }

    if project.manifest.power_modes.is_empty() {
        diagnostics.push(Diagnostic {
            code: "invalid_power_modes".to_string(),
            severity: Severity::Error,
            message: format!(
                "'power_modes' in {MANIFEST_FILENAME} must declare at least one PowerMode"
            ),
            file: Some(MANIFEST_FILENAME.to_string()),
            line: None,
            entity_id: None,
        });
    } else {
        let mut seen_modes: BTreeSet<&str> = BTreeSet::new();
        for mode in &project.manifest.power_modes {
            if !is_valid_slug(mode) {
                diagnostics.push(Diagnostic {
                    code: "invalid_slug_id".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "PowerMode '{mode}' in {MANIFEST_FILENAME} is not a valid slug"
                    ),
                    file: Some(MANIFEST_FILENAME.to_string()),
                    line: None,
                    entity_id: Some(mode.clone()),
                });
            }
            if !seen_modes.insert(mode.as_str()) {
                diagnostics.push(Diagnostic {
                    code: "invalid_power_modes".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "duplicate PowerMode '{mode}' in {MANIFEST_FILENAME}"
                    ),
                    file: Some(MANIFEST_FILENAME.to_string()),
                    line: None,
                    entity_id: Some(mode.clone()),
                });
            }
        }
    }

    let declared_modes: BTreeSet<&str> = project
        .manifest
        .power_modes
        .iter()
        .map(String::as_str)
        .collect();

    for (budget_name, (warn, err)) in [
        ("network", project.manifest.budgets.network_thresholds()),
        ("power", project.manifest.budgets.power_thresholds()),
        ("compute", project.manifest.budgets.compute_thresholds()),
    ] {
        if !warn.is_finite() || !err.is_finite() || warn < 0.0 || err < 0.0 || warn > err {
            diagnostics.push(Diagnostic {
                code: "invalid_budget_threshold".to_string(),
                severity: Severity::Error,
                message: format!(
                    "budget '{budget_name}' has invalid thresholds (warning_pct={warn}, error_pct={err}); expected finite values with 0 <= warning_pct <= error_pct"
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            });
        }
    }

    for mode in project.manifest.budgets.power.modes.keys() {
        if !declared_modes.contains(mode.as_str()) {
            diagnostics.push(Diagnostic {
                code: "unknown_power_mode".to_string(),
                severity: Severity::Error,
                message: format!(
                    "power budget threshold references undeclared PowerMode '{mode}' in {MANIFEST_FILENAME}"
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: Some(mode.clone()),
            });
        }
        let (warn, err) = project.manifest.budgets.power.mode_thresholds(mode);
        if !warn.is_finite() || !err.is_finite() || warn < 0.0 || err < 0.0 || warn > err {
            diagnostics.push(Diagnostic {
                code: "invalid_budget_threshold".to_string(),
                severity: Severity::Error,
                message: format!(
                    "budget 'power.modes.{mode}' has invalid thresholds (warning_pct={warn}, error_pct={err}); expected finite values with 0 <= warning_pct <= error_pct"
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: Some(mode.clone()),
            });
        }
    }

    for rule_name in project.manifest.rules.keys() {
        if !CONFIGURABLE_RULES.contains(&rule_name.as_str()) {
            diagnostics.push(Diagnostic {
                code: "unknown_rule_code".to_string(),
                severity: Severity::Error,
                message: format!(
                    "unknown or non-configurable rule '{rule_name}' in {MANIFEST_FILENAME} (supported: {})",
                    CONFIGURABLE_RULES.join(", ")
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            });
        }
    }
}

fn check_positive(
    diagnostics: &mut Vec<Diagnostic>,
    file: &str,
    entity_id: &str,
    field: &str,
    value: Option<f64>,
) {
    if let Some(v) = value {
        if !v.is_finite() || v <= 0.0 {
            diagnostics.push(Diagnostic {
                code: "invalid_numeric_value".to_string(),
                severity: Severity::Error,
                message: format!(
                    "field '{field}' on '{entity_id}' must be a finite positive number (got {v})"
                ),
                file: Some(file.to_string()),
                line: None,
                entity_id: Some(entity_id.to_string()),
            });
        }
    }
}

fn check_non_negative(
    diagnostics: &mut Vec<Diagnostic>,
    file: &str,
    entity_id: &str,
    field: &str,
    value: Option<f64>,
) {
    if let Some(v) = value {
        if !v.is_finite() || v < 0.0 {
            diagnostics.push(Diagnostic {
                code: "invalid_numeric_value".to_string(),
                severity: Severity::Error,
                message: format!(
                    "field '{field}' on '{entity_id}' must be a finite non-negative number (got {v})"
                ),
                file: Some(file.to_string()),
                line: None,
                entity_id: Some(entity_id.to_string()),
            });
        }
    }
}

fn check_mode_limits(
    diagnostics: &mut Vec<Diagnostic>,
    declared_modes: &BTreeSet<&str>,
    kind: &str,
    file: &str,
    entity_id: &str,
    mode_limits: &BTreeMap<String, PowerLimit>,
) {
    for (mode, limit) in mode_limits {
        if !declared_modes.contains(mode.as_str()) {
            diagnostics.push(Diagnostic {
                code: "unknown_power_mode".to_string(),
                severity: Severity::Error,
                message: format!(
                    "mode_limits on {kind} '{entity_id}' references undeclared PowerMode '{mode}'"
                ),
                file: Some(file.to_string()),
                line: None,
                entity_id: Some(entity_id.to_string()),
            });
        }
        check_non_negative(
            diagnostics,
            file,
            entity_id,
            &format!("mode_limits.{mode}.max_current_a"),
            limit.max_current_a,
        );
        check_non_negative(
            diagnostics,
            file,
            entity_id,
            &format!("mode_limits.{mode}.max_power_w"),
            limit.max_power_w,
        );
    }
}

fn check_compute_resources(
    diagnostics: &mut Vec<Diagnostic>,
    file: &str,
    entity_id: &str,
    prefix: &str,
    res: &ComputeResources,
) {
    check_non_negative(
        diagnostics,
        file,
        entity_id,
        &format!("{prefix}.cpu_cores"),
        res.cpu_cores,
    );
    check_non_negative(
        diagnostics,
        file,
        entity_id,
        &format!("{prefix}.ram_mb"),
        res.ram_mb,
    );
    check_non_negative(
        diagnostics,
        file,
        entity_id,
        &format!("{prefix}.flash_mb"),
        res.flash_mb,
    );
    check_non_negative(
        diagnostics,
        file,
        entity_id,
        &format!("{prefix}.npu_tops"),
        res.npu_tops,
    );
}

fn validate_numeric_fields(project: &LoadedProject, diagnostics: &mut Vec<Diagnostic>) {
    for s in &project.functions {
        if let Some(res) = &s.item.compute_demand {
            check_compute_resources(diagnostics, &s.file, &s.item.id, "compute_demand", res);
        }
    }
    for s in &project.interfaces {
        check_non_negative(diagnostics, &s.file, &s.item.id, "rate_hz", s.item.rate_hz);
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "overhead_factor",
            s.item.overhead_factor,
        );
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "bandwidth_mbps",
            s.item.bandwidth_mbps,
        );
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "avg_mbps",
            s.item.avg_mbps,
        );
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "peak_mbps",
            s.item.peak_mbps,
        );
    }
    let declared_modes: BTreeSet<&str> = project
        .manifest
        .power_modes
        .iter()
        .map(String::as_str)
        .collect();

    for s in &project.nodes {
        check_positive(
            diagnostics,
            &s.file,
            &s.item.id,
            "voltage_v",
            s.item.voltage_v,
        );
        if let Some(res) = &s.item.compute_capacity {
            check_compute_resources(diagnostics, &s.file, &s.item.id, "compute_capacity", res);
        }
        for (mode, draw) in &s.item.power_draw {
            if !declared_modes.contains(mode.as_str()) {
                diagnostics.push(Diagnostic {
                    code: "unknown_power_mode".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "power_draw on Node '{}' references undeclared PowerMode '{mode}'",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
            if draw.power_w.is_some() && draw.current_a.is_some() {
                diagnostics.push(Diagnostic {
                    code: "invalid_power_draw".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "power_draw.{mode} on Node '{}' must specify either 'power_w' or 'current_a', not both",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            } else if draw.power_w.is_none() && draw.current_a.is_none() {
                diagnostics.push(Diagnostic {
                    code: "invalid_power_draw".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "power_draw.{mode} on Node '{}' must specify 'power_w' or 'current_a'",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
            check_non_negative(
                diagnostics,
                &s.file,
                &s.item.id,
                &format!("power_draw.{mode}.power_w"),
                draw.power_w,
            );
            check_non_negative(
                diagnostics,
                &s.file,
                &s.item.id,
                &format!("power_draw.{mode}.current_a"),
                draw.current_a,
            );
        }
        for part in &s.item.partitions {
            if let Some(res) = &part.compute_capacity {
                check_compute_resources(diagnostics, &s.file, &part.id, "compute_capacity", res);
            }
        }
    }
    for s in &project.networks {
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "max_bandwidth_mbps",
            s.item.max_bandwidth_mbps,
        );
    }
    for s in &project.links {
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "max_bandwidth_mbps",
            s.item.max_bandwidth_mbps,
        );
    }
    for s in &project.power_rails {
        check_positive(
            diagnostics,
            &s.file,
            &s.item.id,
            "voltage_v",
            Some(s.item.voltage_v),
        );
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "max_current_a",
            s.item.max_current_a,
        );
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "max_power_w",
            s.item.max_power_w,
        );
        check_mode_limits(
            diagnostics,
            &declared_modes,
            "PowerRail",
            &s.file,
            &s.item.id,
            &s.item.mode_limits,
        );
    }
    for s in &project.power_channels {
        check_positive(
            diagnostics,
            &s.file,
            &s.item.id,
            "voltage_v",
            s.item.voltage_v,
        );
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "max_current_a",
            s.item.max_current_a,
        );
        check_non_negative(
            diagnostics,
            &s.file,
            &s.item.id,
            "max_power_w",
            s.item.max_power_w,
        );
        check_mode_limits(
            diagnostics,
            &declared_modes,
            "PowerChannel",
            &s.file,
            &s.item.id,
            &s.item.mode_limits,
        );
        if let Some(eff) = s.item.efficiency {
            if !eff.is_finite() || eff <= 0.0 || eff > 1.0 {
                diagnostics.push(Diagnostic {
                    code: "invalid_numeric_value".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "field 'efficiency' on '{}' must be in (0.0, 1.0] (got {eff})",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
        if let Some(ratio) = s.item.share_ratio {
            if !ratio.is_finite() || !(0.0..=1.0).contains(&ratio) {
                diagnostics.push(Diagnostic {
                    code: "invalid_numeric_value".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "field 'share_ratio' on '{}' must be in [0.0, 1.0] (got {ratio})",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }
}

fn is_valid_slug(id: &str) -> bool {
    let mut chars = id.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

fn register_id<'a>(
    seen: &mut BTreeMap<&'a str, (&'static str, &'a str)>,
    diagnostics: &mut Vec<Diagnostic>,
    kind: &'static str,
    id: &'a str,
    file: &'a str,
) {
    if !is_valid_slug(id) {
        diagnostics.push(Diagnostic {
            code: "invalid_slug_id".to_string(),
            severity: Severity::Error,
            message: format!(
                "{kind} id '{id}' is not a valid slug (expected lowercase ASCII letters, digits, '-', or '_', starting with a letter or digit)"
            ),
            file: Some(file.to_string()),
            line: None,
            entity_id: Some(id.to_string()),
        });
    }

    if let Some((first_kind, first_file)) = seen.get(id) {
        diagnostics.push(Diagnostic {
            code: "duplicate_id".to_string(),
            severity: Severity::Error,
            message: format!(
                "duplicate id '{id}' on {kind} (already defined on {first_kind} in {first_file})"
            ),
            file: Some(file.to_string()),
            line: None,
            entity_id: Some(id.to_string()),
        });
    } else {
        seen.insert(id, (kind, file));
    }
}

fn validate_ids(project: &LoadedProject, diagnostics: &mut Vec<Diagnostic>) {
    let mut seen: BTreeMap<&str, (&'static str, &str)> = BTreeMap::new();

    for s in &project.teams {
        register_id(&mut seen, diagnostics, "Team", &s.item.id, &s.file);
    }
    for s in &project.domains {
        register_id(&mut seen, diagnostics, "Domain", &s.item.id, &s.file);
    }
    for s in &project.functions {
        register_id(
            &mut seen,
            diagnostics,
            "LogicalFunction",
            &s.item.id,
            &s.file,
        );
    }
    for s in &project.interfaces {
        register_id(&mut seen, diagnostics, "Interface", &s.item.id, &s.file);
    }
    for s in &project.nodes {
        register_id(&mut seen, diagnostics, "Node", &s.item.id, &s.file);
        let mut seen_partitions: BTreeSet<&str> = BTreeSet::new();
        for part in &s.item.partitions {
            if !is_valid_slug(&part.id) {
                diagnostics.push(Diagnostic {
                    code: "invalid_slug_id".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "ComputePartition id '{}' on Node '{}' is not a valid slug",
                        part.id, s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(part.id.clone()),
                });
            }
            if !seen_partitions.insert(part.id.as_str()) {
                diagnostics.push(Diagnostic {
                    code: "duplicate_id".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "duplicate ComputePartition id '{}' on Node '{}'",
                        part.id, s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(part.id.clone()),
                });
            }
        }
    }
    for s in &project.networks {
        register_id(&mut seen, diagnostics, "Network", &s.item.id, &s.file);
    }
    for s in &project.links {
        register_id(&mut seen, diagnostics, "Link", &s.item.id, &s.file);
    }
    for s in &project.power_rails {
        register_id(&mut seen, diagnostics, "PowerRail", &s.item.id, &s.file);
    }
    for s in &project.power_channels {
        register_id(&mut seen, diagnostics, "PowerChannel", &s.item.id, &s.file);
    }
    for s in &project.function_allocations {
        register_id(
            &mut seen,
            diagnostics,
            "FunctionAllocation",
            &s.item.id,
            &s.file,
        );
    }
    for s in &project.interface_routes {
        register_id(
            &mut seen,
            diagnostics,
            "InterfaceRoute",
            &s.item.id,
            &s.file,
        );
    }
}

fn push_dangling(
    diagnostics: &mut Vec<Diagnostic>,
    file: &str,
    entity_id: &str,
    field: &str,
    target_kind: &str,
    target_id: &str,
) {
    diagnostics.push(Diagnostic {
        code: "dangling_reference".to_string(),
        severity: Severity::Error,
        message: format!(
            "field '{field}' on '{entity_id}' references unknown {target_kind} '{target_id}'"
        ),
        file: Some(file.to_string()),
        line: None,
        entity_id: Some(entity_id.to_string()),
    });
}

fn check_owner_and_domain_refs(
    diagnostics: &mut Vec<Diagnostic>,
    team_ids: &BTreeSet<&str>,
    domain_ids: &BTreeSet<&str>,
    file: &str,
    entity_id: &str,
    owner: Option<&str>,
    domain: Option<&str>,
) {
    if let Some(team_id) = owner {
        if !team_ids.contains(team_id) {
            push_dangling(diagnostics, file, entity_id, "owner", "Team", team_id);
        }
    }
    if let Some(domain_id) = domain {
        if !domain_ids.contains(domain_id) {
            push_dangling(diagnostics, file, entity_id, "domain", "Domain", domain_id);
        }
    }
}

fn validate_references(project: &LoadedProject, diagnostics: &mut Vec<Diagnostic>) {
    let team_ids: BTreeSet<&str> = project.teams.iter().map(|s| s.item.id.as_str()).collect();
    let domain_ids: BTreeSet<&str> = project.domains.iter().map(|s| s.item.id.as_str()).collect();
    let function_ids: BTreeSet<&str> = project
        .functions
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();
    let interface_ids: BTreeSet<&str> = project
        .interfaces
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();
    let node_ids: BTreeSet<&str> = project.nodes.iter().map(|s| s.item.id.as_str()).collect();
    let mut node_partitions: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for s in &project.nodes {
        node_partitions
            .entry(s.item.id.as_str())
            .or_insert_with(|| s.item.partitions.iter().map(|p| p.id.as_str()).collect());
    }
    let network_ids: BTreeSet<&str> = project
        .networks
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();
    let link_ids: BTreeSet<&str> = project.links.iter().map(|s| s.item.id.as_str()).collect();
    let power_rail_ids: BTreeSet<&str> = project
        .power_rails
        .iter()
        .map(|s| s.item.id.as_str())
        .collect();

    for s in &project.domains {
        if let Some(owner) = s.item.default_owner.as_deref() {
            if !team_ids.contains(owner) {
                push_dangling(
                    diagnostics,
                    &s.file,
                    &s.item.id,
                    "default_owner",
                    "Team",
                    owner,
                );
            }
        }
    }

    for s in &project.functions {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    for s in &project.interfaces {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if let Some(producer) = s.item.producer.as_deref().filter(|p| !p.trim().is_empty()) {
            if !function_ids.contains(producer) {
                push_dangling(
                    diagnostics,
                    &s.file,
                    &s.item.id,
                    "producer",
                    "LogicalFunction",
                    producer,
                );
            }
        }
        for consumer in &s.item.consumers {
            if !function_ids.contains(consumer.as_str()) {
                push_dangling(
                    diagnostics,
                    &s.file,
                    &s.item.id,
                    "consumers",
                    "LogicalFunction",
                    consumer,
                );
            }
        }
    }

    for s in &project.nodes {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    for s in &project.networks {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    for s in &project.links {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if !node_ids.contains(s.item.from_node.as_str()) {
            push_dangling(
                diagnostics,
                &s.file,
                &s.item.id,
                "from_node",
                "Node",
                &s.item.from_node,
            );
        }
        if s.item.to_node.is_none() && s.item.network.is_none() {
            diagnostics.push(Diagnostic {
                code: "invalid_link_endpoints".to_string(),
                severity: Severity::Error,
                message: format!(
                    "Link '{}' must specify either 'to_node' or 'network' in addition to 'from_node'",
                    s.item.id
                ),
                file: Some(s.file.clone()),
                line: None,
                entity_id: Some(s.item.id.clone()),
            });
        }
        if let Some(to_node) = s.item.to_node.as_deref() {
            if !node_ids.contains(to_node) {
                push_dangling(diagnostics, &s.file, &s.item.id, "to_node", "Node", to_node);
            } else if to_node == s.item.from_node.as_str() {
                diagnostics.push(Diagnostic {
                    code: "invalid_link_endpoints".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "Link '{}' cannot connect Node '{}' to itself",
                        s.item.id, to_node
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
        if let Some(network) = s.item.network.as_deref() {
            if !network_ids.contains(network) {
                push_dangling(
                    diagnostics,
                    &s.file,
                    &s.item.id,
                    "network",
                    "Network",
                    network,
                );
            }
        }
    }

    for s in &project.power_rails {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    for s in &project.power_channels {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if !power_rail_ids.contains(s.item.source.as_str())
            && !node_ids.contains(s.item.source.as_str())
        {
            push_dangling(
                diagnostics,
                &s.file,
                &s.item.id,
                "source",
                "PowerRail or Node",
                &s.item.source,
            );
        }
        for target in &s.item.targets {
            if !node_ids.contains(target.as_str()) {
                push_dangling(diagnostics, &s.file, &s.item.id, "targets", "Node", target);
            }
        }
    }

    let mut allocated_functions: BTreeMap<&str, (&str, &str)> = BTreeMap::new();
    for s in &project.function_allocations {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if !function_ids.contains(s.item.function.as_str()) {
            push_dangling(
                diagnostics,
                &s.file,
                &s.item.id,
                "function",
                "LogicalFunction",
                &s.item.function,
            );
        } else if let Some((first_alloc_id, first_file)) =
            allocated_functions.get(s.item.function.as_str())
        {
            diagnostics.push(Diagnostic {
                code: "duplicate_function_allocation".to_string(),
                severity: Severity::Error,
                message: format!(
                    "LogicalFunction '{}' is already allocated by FunctionAllocation '{}' in {first_file}",
                    s.item.function, first_alloc_id
                ),
                file: Some(s.file.clone()),
                line: None,
                entity_id: Some(s.item.id.clone()),
            });
        } else {
            allocated_functions.insert(
                s.item.function.as_str(),
                (s.item.id.as_str(), s.file.as_str()),
            );
        }
        if !node_ids.contains(s.item.node.as_str()) {
            push_dangling(
                diagnostics,
                &s.file,
                &s.item.id,
                "node",
                "Node",
                &s.item.node,
            );
        } else {
            let parts = node_partitions.get(s.item.node.as_str());
            match s.item.partition.as_deref() {
                Some(partition) => {
                    let valid = parts.is_some_and(|ps| ps.contains(partition));
                    if !valid {
                        push_dangling(
                            diagnostics,
                            &s.file,
                            &s.item.id,
                            "partition",
                            "ComputePartition",
                            partition,
                        );
                    }
                }
                None => {
                    if let Some(ps) = parts {
                        if !ps.is_empty() {
                            let available: Vec<&str> = ps.iter().copied().collect();
                            diagnostics.push(Diagnostic {
                                code: "missing_compute_partition".to_string(),
                                severity: Severity::Error,
                                message: format!(
                                    "FunctionAllocation '{}' targets partitioned Node '{}' without specifying a 'partition' (available: {})",
                                    s.item.id,
                                    s.item.node,
                                    available.join(", ")
                                ),
                                file: Some(s.file.clone()),
                                line: None,
                                entity_id: Some(s.item.id.clone()),
                            });
                        }
                    }
                }
            }
        }
    }

    for s in &project.interface_routes {
        check_owner_and_domain_refs(
            diagnostics,
            &team_ids,
            &domain_ids,
            &s.file,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if !interface_ids.contains(s.item.interface.as_str()) {
            push_dangling(
                diagnostics,
                &s.file,
                &s.item.id,
                "interface",
                "Interface",
                &s.item.interface,
            );
        }
        for hop in &s.item.path {
            if !network_ids.contains(hop.as_str()) && !link_ids.contains(hop.as_str()) {
                push_dangling(
                    diagnostics,
                    &s.file,
                    &s.item.id,
                    "path",
                    "Network or Link",
                    hop,
                );
            }
        }
    }
}

pub(crate) fn rule_severity(
    project: &LoadedProject,
    code: &str,
    default: Severity,
) -> Option<Severity> {
    match project.manifest.rules.get(code) {
        Some(RuleSeverity::Error) => Some(Severity::Error),
        Some(RuleSeverity::Warning) => Some(Severity::Warning),
        Some(RuleSeverity::Off) => None,
        None => Some(default),
    }
}

fn resolve_and_validate_owners(
    project: &LoadedProject,
    diagnostics: &mut Vec<Diagnostic>,
) -> BTreeMap<String, String> {
    let team_ids: BTreeSet<&str> = project.teams.iter().map(|s| s.item.id.as_str()).collect();
    let mut domain_by_id: BTreeMap<&str, Option<&str>> = BTreeMap::new();
    for d in &project.domains {
        domain_by_id
            .entry(d.item.id.as_str())
            .or_insert(d.item.default_owner.as_deref());
    }

    let mut resolved = BTreeMap::new();

    let mut check_element = |id: &str, file: &str, owner: Option<&str>, domain: Option<&str>| {
        if let Some(explicit) = owner {
            if team_ids.contains(explicit) {
                resolved
                    .entry(id.to_string())
                    .or_insert_with(|| explicit.to_string());
            }
            return;
        }
        if let Some(dom) = domain {
            if let Some(Some(default_owner)) = domain_by_id.get(dom) {
                if team_ids.contains(default_owner) {
                    resolved
                        .entry(id.to_string())
                        .or_insert_with(|| (*default_owner).to_string());
                    return;
                }
            }
        }

        if let Some(severity) = rule_severity(project, "unowned_element", Severity::Error) {
            let reason = match domain {
                Some(dom) => match domain_by_id.get(dom) {
                    None => format!(
                        "element '{id}' has no explicit owner and references unknown domain '{dom}'"
                    ),
                    Some(None) => format!(
                        "element '{id}' has no explicit owner and its domain '{dom}' has no default_owner"
                    ),
                    Some(Some(bad_team)) => format!(
                        "element '{id}' has no explicit owner and its domain '{dom}' references unknown default_owner '{bad_team}'"
                    ),
                },
                None => format!(
                    "element '{id}' has no explicit owner and no domain to inherit a default owner from"
                ),
            };
            diagnostics.push(Diagnostic {
                code: "unowned_element".to_string(),
                severity,
                message: reason,
                file: Some(file.to_string()),
                line: None,
                entity_id: Some(id.to_string()),
            });
        }
    };

    for s in &project.functions {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.interfaces {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.nodes {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.networks {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.links {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.power_rails {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.power_channels {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.function_allocations {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }
    for s in &project.interface_routes {
        check_element(
            &s.item.id,
            &s.file,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    resolved
}

fn validate_warnings(project: &LoadedProject, diagnostics: &mut Vec<Diagnostic>) {
    if let Some(severity) =
        rule_severity(project, "domain_missing_default_owner", Severity::Warning)
    {
        for s in &project.domains {
            if s.item.default_owner.is_none() {
                diagnostics.push(Diagnostic {
                    code: "domain_missing_default_owner".to_string(),
                    severity,
                    message: format!(
                        "Domain '{}' has no default_owner; elements in this domain must declare an explicit owner",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }

    if let Some(severity) = rule_severity(project, "unallocated_function", Severity::Warning) {
        let allocated_fns: BTreeSet<&str> = project
            .function_allocations
            .iter()
            .map(|a| a.item.function.as_str())
            .collect();
        let mut seen_fns: BTreeSet<&str> = BTreeSet::new();
        for s in &project.functions {
            if !seen_fns.insert(s.item.id.as_str()) {
                continue;
            }
            if !allocated_fns.contains(s.item.id.as_str()) {
                diagnostics.push(Diagnostic {
                    code: "unallocated_function".to_string(),
                    severity,
                    message: format!(
                        "LogicalFunction '{}' is not allocated to any Node",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }

    if let Some(severity) = rule_severity(project, "interface_missing_producer", Severity::Warning)
    {
        let mut seen_ifaces: BTreeSet<&str> = BTreeSet::new();
        for s in &project.interfaces {
            if !seen_ifaces.insert(s.item.id.as_str()) {
                continue;
            }
            let has_producer = s
                .item
                .producer
                .as_deref()
                .is_some_and(|p| !p.trim().is_empty());
            if !has_producer {
                diagnostics.push(Diagnostic {
                    code: "interface_missing_producer".to_string(),
                    severity,
                    message: format!(
                        "Interface '{}' declares no producer LogicalFunction",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }

    if let Some(severity) = rule_severity(project, "interface_no_consumers", Severity::Warning) {
        let mut seen_ifaces: BTreeSet<&str> = BTreeSet::new();
        for s in &project.interfaces {
            if !seen_ifaces.insert(s.item.id.as_str()) {
                continue;
            }
            if s.item.consumers.is_empty() {
                diagnostics.push(Diagnostic {
                    code: "interface_no_consumers".to_string(),
                    severity,
                    message: format!(
                        "Interface '{}' declares no consumer LogicalFunctions",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: None,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }
}
