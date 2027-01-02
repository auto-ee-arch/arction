mod communication;
mod service_binding;
mod tsn;
use crate::codeowners::is_valid_github_team;
use crate::problems::{Problem, Severity};
use crate::model::{
    CommunicationPort, ComputeResources, Link, LoadedProject, NodeKind, PowerLimit, RuleSeverity,
    Sourced,
};
use crate::ownership::{OwnerResolutionIssue, OwnerResolver};
use std::collections::{BTreeMap, BTreeSet};

const MANIFEST_FILENAME: &str = "arction.yaml";
pub(crate) const V2_ONLY_RULES: &[&str] = &[
    "unpacked_interface",
    "partially_packed",
    "udp_fragmentation",
    "reprogramming_budget_warning",
    "reprogramming_budget_exceeded",
];

pub const CONFIGURABLE_RULES: &[&str] = &[
    "unowned_element",
    "domain_missing_default_owner",
    "unallocated_function",
    "interface_missing_producer",
    "interface_no_consumers",
    "unattached_network",
    "unpacked_interface",
    "partially_packed",
    "udp_fragmentation",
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
    "reprogramming_budget_warning",
    "reprogramming_budget_exceeded",
];

pub struct ValidationOutput {
    pub resolved_owners: BTreeMap<String, String>,
    pub problems: Vec<Problem>,
}

pub fn validate_project(project: &LoadedProject) -> ValidationOutput {
    let budget = if project.interfaces.iter().any(|i| i.item.tsn_stream.is_some())
        || !project.frames.is_empty()
    {
        crate::network_budget::evaluate_network_budget(project).report
    } else {
        Default::default()
    };
    validate_with_budget(project, &budget)
}

pub(crate) fn validate_with_budget(
    project: &LoadedProject,
    budget: &crate::problems::NetworkBudgetReport,
) -> ValidationOutput {
    let mut problems = Vec::new();
    validate_manifest(project, &mut problems);
    communication::validate(project, budget, &mut problems);
    validate_ids(project, &mut problems);
    validate_names_and_handles(project, &mut problems);
    let networks = project.port_networks();
    tsn::validate(project, &networks, budget, &mut problems);
    validate_numeric_fields(project, &networks, &mut problems);
    validate_references(project, &networks, &mut problems);
    let resolved_owners = resolve_and_validate_owners(project, &mut problems);
    validate_warnings(project, &mut problems);

    ValidationOutput {
        resolved_owners,
        problems,
    }
}

fn validate_manifest(project: &LoadedProject, problems: &mut Vec<Problem>) {
    if let Some(meta) = &project.manifest.project {
        if !is_valid_slug(&meta.id) {
            problems.push(Problem {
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
        if meta.name.trim().is_empty() {
            problems.push(Problem {
                code: "invalid_name".to_string(),
                severity: Severity::Error,
                message: format!(
                    "Project '{}' in {MANIFEST_FILENAME} must have a non-empty 'name'",
                    meta.id
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: Some(meta.id.clone()),
            });
        }
    }

    if project.manifest.power_modes.is_empty() {
        problems.push(Problem {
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
                problems.push(Problem {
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
                problems.push(Problem {
                    code: "invalid_power_modes".to_string(),
                    severity: Severity::Error,
                    message: format!("duplicate PowerMode '{mode}' in {MANIFEST_FILENAME}"),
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
        (
            "reprogramming",
            project.manifest.budgets.reprogramming_thresholds(),
        ),
    ] {
        if crate::budget_common::BudgetThresholds::valid(warn, err).is_none() {
            problems.push(Problem {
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

    if !project.manifest.supports_v2_packing() && project.manifest.budgets.reprogramming.is_some() {
        problems.push(Problem {
            code: "requires_schema_v2".to_string(),
            severity: Severity::Error,
            message: format!(
                "budget 'reprogramming' in {MANIFEST_FILENAME} requires schema_version: 2"
            ),
            file: Some(MANIFEST_FILENAME.to_string()),
            line: None,
            entity_id: None,
        });
    }

    if let Some(eff) = project
        .manifest
        .budgets
        .reprogramming
        .as_ref()
        .and_then(|cfg| cfg.efficiency)
    {
        if !crate::model::ReprogrammingBudgetConfig::is_valid_efficiency(eff) {
            problems.push(Problem {
                code: "invalid_numeric_value".to_string(),
                severity: Severity::Error,
                message: format!(
                    "field 'budgets.reprogramming.efficiency' in {MANIFEST_FILENAME} must be in (0.0, 1.0] (got {eff})"
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            });
        }
    }

    for mode in project.manifest.budgets.power.modes.keys() {
        if !declared_modes.contains(mode.as_str()) {
            problems.push(Problem {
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
            problems.push(Problem {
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

    let supported: Vec<_> = CONFIGURABLE_RULES
        .iter()
        .copied()
        .filter(|rule| project.manifest.supports_v2_packing() || !V2_ONLY_RULES.contains(rule))
        .collect();
    for rule_name in project.manifest.rules.keys() {
        if !supported.contains(&rule_name.as_str()) {
            problems.push(Problem {
                code: "unknown_rule_code".to_string(),
                severity: Severity::Error,
                message: format!(
                    "unknown or non-configurable rule '{rule_name}' in {MANIFEST_FILENAME} (supported: {})",
                    supported.join(", ")
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            });
        }
    }
}

#[derive(Clone, Copy)]
struct ProblemSite<'a> {
    file: &'a str,
    line: Option<usize>,
}

impl<'a> ProblemSite<'a> {
    fn new(file: &'a str, line: Option<usize>) -> Self {
        Self { file, line }
    }

    fn from_sourced<T>(sourced: &'a Sourced<T>) -> Self {
        Self {
            file: &sourced.file,
            line: sourced.span.map(|sp| sp.start_line),
        }
    }
}

fn check_positive(
    problems: &mut Vec<Problem>,
    site: ProblemSite<'_>,
    entity_id: &str,
    field: &str,
    value: Option<f64>,
) {
    if let Some(v) = value {
        if !v.is_finite() || v <= 0.0 {
            problems.push(Problem {
                code: "invalid_numeric_value".to_string(),
                severity: Severity::Error,
                message: format!(
                    "field '{field}' on '{entity_id}' must be a finite positive number (got {v})"
                ),
                file: Some(site.file.to_string()),
                line: site.line,
                entity_id: Some(entity_id.to_string()),
            });
        }
    }
}

fn check_non_negative(
    problems: &mut Vec<Problem>,
    site: ProblemSite<'_>,
    entity_id: &str,
    field: &str,
    value: Option<f64>,
) {
    if let Some(v) = value {
        if !v.is_finite() || v < 0.0 {
            problems.push(Problem {
                code: "invalid_numeric_value".to_string(),
                severity: Severity::Error,
                message: format!(
                    "field '{field}' on '{entity_id}' must be a finite non-negative number (got {v})"
                ),
                file: Some(site.file.to_string()),
                line: site.line,
                entity_id: Some(entity_id.to_string()),
            });
        }
    }
}

fn check_mode_limits(
    problems: &mut Vec<Problem>,
    declared_modes: &BTreeSet<&str>,
    kind: &str,
    site: ProblemSite<'_>,
    entity_id: &str,
    mode_limits: &BTreeMap<String, PowerLimit>,
) {
    for (mode, limit) in mode_limits {
        if !declared_modes.contains(mode.as_str()) {
            problems.push(Problem {
                code: "unknown_power_mode".to_string(),
                severity: Severity::Error,
                message: format!(
                    "mode_limits on {kind} '{entity_id}' references undeclared PowerMode '{mode}'"
                ),
                file: Some(site.file.to_string()),
                line: site.line,
                entity_id: Some(entity_id.to_string()),
            });
        }
        check_non_negative(
            problems,
            site,
            entity_id,
            &format!("mode_limits.{mode}.max_current_a"),
            limit.max_current_a,
        );
        check_non_negative(
            problems,
            site,
            entity_id,
            &format!("mode_limits.{mode}.max_power_w"),
            limit.max_power_w,
        );
    }
}

fn check_compute_resources(
    problems: &mut Vec<Problem>,
    site: ProblemSite<'_>,
    entity_id: &str,
    prefix: &str,
    res: &ComputeResources,
) {
    for (dim_name, value) in res.dimensions() {
        check_non_negative(
            problems,
            site,
            entity_id,
            &format!("{prefix}.{dim_name}"),
            value,
        );
    }
}

fn check_non_empty_name(
    problems: &mut Vec<Problem>,
    kind: &str,
    site: ProblemSite<'_>,
    entity_id: &str,
    name: &str,
) {
    if name.trim().is_empty() {
        problems.push(Problem {
            code: "invalid_name".to_string(),
            severity: Severity::Error,
            message: format!("{kind} '{entity_id}' must have a non-empty 'name'"),
            file: Some(site.file.to_string()),
            line: site.line,
            entity_id: Some(entity_id.to_string()),
        });
    }
}

fn check_slice_names<T>(
    items: &[Sourced<T>],
    kind: &str,
    id_of: impl Fn(&T) -> &str,
    name_of: impl Fn(&T) -> &str,
    problems: &mut Vec<Problem>,
) {
    for s in items {
        check_non_empty_name(
            problems,
            kind,
            ProblemSite::from_sourced(s),
            id_of(&s.item),
            name_of(&s.item),
        );
    }
}

fn validate_names_and_handles(project: &LoadedProject, problems: &mut Vec<Problem>) {
    for s in &project.teams {
        let site = ProblemSite::from_sourced(s);
        check_non_empty_name(problems, "Team", site, &s.item.id, &s.item.name);
        if let Some(handle) = s.item.github_team.as_deref() {
            if !is_valid_github_team(handle) {
                problems.push(Problem {
                    code: "invalid_github_team".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "Team '{}' declares invalid 'github_team' handle '{handle}' (expected a GitHub user, '@org/team', or email without whitespace or '#')",
                        s.item.id
                    ),
                    file: Some(site.file.to_string()),
                    line: site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }
    check_slice_names(
        &project.domains,
        "Domain",
        |v| &v.id,
        |v| &v.name,
        problems,
    );
    check_slice_names(
        &project.functions,
        "LogicalFunction",
        |v| &v.id,
        |v| &v.name,
        problems,
    );
    check_slice_names(
        &project.interfaces,
        "Interface",
        |v| &v.id,
        |v| &v.name,
        problems,
    );
    if project.manifest.supports_v2_packing() {
        check_slice_names(&project.pdus, "PDU", |p| &p.id, |p| &p.name, problems);
        check_slice_names(&project.frames, "Frame", |p| &p.id, |p| &p.name, problems);
        check_slice_names(
            &project.schedule_tables,
            "ScheduleTable",
            |p| &p.id,
            |p| &p.name,
            problems,
        );
        check_slice_names(
            &project.socket_connections,
            "SocketConnection",
            |p| &p.id,
            |p| &p.name,
            problems,
        );
        check_slice_names(
            &project.service_bindings,
            "ServiceBinding",
            |p| &p.id,
            |p| &p.name,
            problems,
        );
    }
    for (node_idx, s) in project.nodes.iter().enumerate() {
        let node_site = ProblemSite::from_sourced(s);
        check_non_empty_name(problems, "Node", node_site, &s.item.id, &s.item.name);
        for (part_idx, part) in s.item.partitions.iter().enumerate() {
            let part_site =
                ProblemSite::new(&s.file, project.partition_start_line(node_idx, part_idx));
            check_non_empty_name(
                problems,
                "ComputePartition",
                part_site,
                &part.id,
                &part.name,
            );
        }
        for port in &s.item.ports {
            if let Some(port_name) = port.name.as_deref() {
                if port_name.trim().is_empty() {
                    problems.push(Problem {
                        code: "invalid_name".to_string(),
                        severity: Severity::Error,
                        message: format!(
                            "CommunicationPort '{}' on Node '{}' must have a non-empty 'name' when specified",
                            port.id, s.item.id
                        ),
                        file: Some(node_site.file.to_string()),
                        line: node_site.line,
                        entity_id: Some(s.item.id.clone()),
                    });
                }
            }
        }
    }
    check_slice_names(
        &project.networks,
        "Network",
        |v| &v.id,
        |v| &v.name,
        problems,
    );
    check_slice_names(&project.links, "Link", |v| &v.id, |v| &v.name, problems);
    check_slice_names(
        &project.power_rails,
        "PowerRail",
        |v| &v.id,
        |v| &v.name,
        problems,
    );
    check_slice_names(
        &project.power_channels,
        "PowerChannel",
        |v| &v.id,
        |v| &v.name,
        problems,
    );
}

fn protocol_error(site: ProblemSite<'_>, id: &str, message: &str) -> Problem {
    Problem {
        code: "invalid_protocol".into(),
        severity: Severity::Error,
        message: format!("{id}: {message}"),
        file: Some(site.file.into()),
        line: site.line,
        entity_id: Some(id.into()),
    }
}

fn check_protocol(
    problems: &mut Vec<Problem>,
    site: ProblemSite<'_>,
    id: &str,
    technology: Option<&str>,
    fd: Option<&crate::model::CanFd>,
    has_ethernet: bool,
) {
    let mut fail = |message| problems.push(protocol_error(site, id, message));
    if let Some(fd) = fd {
        if !technology.is_some_and(|t| {
            matches!(
                t.to_ascii_lowercase().as_str(),
                "can_fd" | "can-fd" | "canfd"
            )
        }) {
            fail("can_fd requires CAN-FD technology");
        }
        if !fd.arbitration_bitrate_kbps.is_finite()
            || !fd.data_bitrate_kbps.is_finite()
            || fd.arbitration_bitrate_kbps <= 0.0
            || fd.data_bitrate_kbps < fd.arbitration_bitrate_kbps
        {
            fail("can_fd requires data_bitrate_kbps >= arbitration_bitrate_kbps > 0");
        }
    }
    if has_ethernet && !technology.is_some_and(crate::model::is_ethernet) {
        fail("ethernet requires Ethernet technology");
    }
}

fn validate_queues(
    queues: &[crate::model::EthernetQueue],
    catalog: &BTreeSet<u16>,
) -> Result<(), String> {
    let mut ids = BTreeSet::new();
    for q in queues {
        if q.id > 7 || !ids.insert(q.id) || q.name.as_deref().is_some_and(|s| s.trim().is_empty()) {
            return Err(
                "Queue requires a unique id in 0..7 and a non-empty name if provided".into(),
            );
        }
        if let Some(vid) = q.vlan_id {
            if !catalog.contains(&vid) {
                return Err(format!(
                    "Queue {} references undeclared Network VLAN {vid}",
                    q.id
                ));
            }
        }
    }
    Ok(())
}

fn validate_membership(
    catalogs: &BTreeMap<&str, BTreeSet<u16>>,
    network: Option<&str>,
    members: impl Iterator<Item = u16>,
    queues: &[crate::model::EthernetQueue],
) -> Result<(), String> {
    let empty = BTreeSet::new();
    let catalog = match network {
        Some(id) => catalogs
            .get(id)
            .ok_or_else(|| format!("'{id}' is not an Ethernet Network"))?,
        None => &empty,
    };
    let mut seen = BTreeSet::new();
    for vid in members {
        if !seen.insert(vid) {
            return Err(format!("VLAN {vid} occurs twice in the same membership list or as both tagged and untagged"));
        }
        if !catalog.contains(&vid) {
            return Err(format!(
                "VLAN {vid} is missing from Ethernet Network '{}'",
                network.unwrap_or("unassigned")
            ));
        }
    }
    validate_queues(queues, catalog)
}

fn validate_numeric_fields(
    project: &LoadedProject,
    networks: &crate::model::PortNetworks,
    problems: &mut Vec<Problem>,
) {
    let mut catalogs = BTreeMap::new();
    for net in &project.networks {
        let n = &net.item;
        if !n.is_ethernet() {
            continue;
        }
        let mut vlans = BTreeSet::new();
        if let Some(eth) = &n.ethernet {
            let site = ProblemSite::from_sourced(net);
            for v in &eth.vlans {
                let message = if !(1..=4094).contains(&v.id) {
                    format!("VLAN ID {} must be in 1..4094", v.id)
                } else if !vlans.insert(v.id) {
                    format!("VLAN {} is already defined on this Network", v.id)
                } else if v.name.as_deref().is_some_and(|s| s.trim().is_empty()) {
                    format!("VLAN {} name cannot be blank", v.id)
                } else if let Some(raw_subnet) = v.subnet.as_deref() {
                    if !project.manifest.supports_v2_packing() {
                        problems.push(Problem {
                            code: "requires_schema_v2".into(),
                            severity: Severity::Error,
                            message: format!(
                                "Network '{}' VLAN {} 'subnet' requires schema_version: 2 in arction.yaml",
                                n.id, v.id
                            ),
                            file: Some(site.file.into()),
                            line: site.line,
                            entity_id: Some(n.id.clone()),
                        });
                        continue;
                    }
                    match crate::addressing::IpCidr::parse(raw_subnet) {
                        Err(err) => format!("VLAN {}: {err}", v.id),
                        Ok(cidr) if cidr.is_multicast() => format!(
                            "VLAN {} subnet '{raw_subnet}' cannot be a multicast range",
                            v.id
                        ),
                        Ok(_) => continue,
                    }
                } else {
                    continue;
                };
                problems.push(protocol_error(site, &n.id, &message));
            }
            if let Err(message) = validate_queues(&eth.queues, &vlans) {
                problems.push(protocol_error(site, &n.id, &message));
            }
        }
        catalogs.insert(n.id.as_str(), vlans);
    }
    let mut bindings = BTreeMap::new();
    for link in &project.links {
        let l = &link.item;
        if let Err(message) = networks.inherited(l) {
            problems.push(protocol_error(
                ProblemSite::from_sourced(link),
                &l.id,
                &message,
            ));
            continue;
        }
        if let Some(net) = networks.effective(l) {
            if let Some(port) = &l.from_port {
                bindings.insert((&l.from_node, port), net);
            }
            if let Some(pair) = l.to_node.as_ref().zip(l.to_port.as_ref()) {
                bindings.insert(pair, net);
            }
        }
    }
    for s in &project.functions {
        if let Some(res) = &s.item.compute_demand {
            check_compute_resources(
                problems,
                ProblemSite::from_sourced(s),
                &s.item.id,
                "compute_demand",
                res,
            );
        }
    }
    for s in &project.interfaces {
        let site = ProblemSite::from_sourced(s);
        check_positive(
            problems,
            site,
            &s.item.id,
            "max_latency_ms",
            s.item.max_latency_ms,
        );
        if s.item.vlan_id.is_some_and(|v| !(1..=4094).contains(&v)) {
            problems.push(protocol_error(
                site,
                &s.item.id,
                "vlan_id must be in 1..4094",
            ));
        }
        if s.item.priority.is_some_and(|p| p > 7) {
            problems.push(protocol_error(site, &s.item.id, "priority must be in 0..7"));
        }
        check_non_negative(problems, site, &s.item.id, "rate_hz", s.item.rate_hz);
        check_non_negative(
            problems,
            site,
            &s.item.id,
            "overhead_factor",
            s.item.overhead_factor,
        );
        check_non_negative(
            problems,
            site,
            &s.item.id,
            "bandwidth_mbps",
            s.item.bandwidth_mbps,
        );
        check_non_negative(problems, site, &s.item.id, "avg_mbps", s.item.avg_mbps);
        check_non_negative(problems, site, &s.item.id, "peak_mbps", s.item.peak_mbps);
    }
    let declared_modes: BTreeSet<&str> = project
        .manifest
        .power_modes
        .iter()
        .map(String::as_str)
        .collect();

    for (node_idx, s) in project.nodes.iter().enumerate() {
        let node_site = ProblemSite::from_sourced(s);
        check_positive(
            problems,
            node_site,
            &s.item.id,
            "voltage_v",
            s.item.voltage_v,
        );
        if let Some(res) = &s.item.compute_capacity {
            check_compute_resources(problems, node_site, &s.item.id, "compute_capacity", res);
        }
        for (mode, draw) in &s.item.power_draw {
            if !declared_modes.contains(mode.as_str()) {
                problems.push(Problem {
                    code: "unknown_power_mode".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "power_draw on Node '{}' references undeclared PowerMode '{mode}'",
                        s.item.id
                    ),
                    file: Some(node_site.file.to_string()),
                    line: node_site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
            if draw.power_w.is_some() && draw.current_a.is_some() {
                problems.push(Problem {
                    code: "invalid_power_draw".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "power_draw.{mode} on Node '{}' must specify either 'power_w' or 'current_a', not both",
                        s.item.id
                    ),
                    file: Some(node_site.file.to_string()),
                    line: node_site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            } else if draw.power_w.is_none() && draw.current_a.is_none() {
                problems.push(Problem {
                    code: "invalid_power_draw".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "power_draw.{mode} on Node '{}' must specify 'power_w' or 'current_a'",
                        s.item.id
                    ),
                    file: Some(node_site.file.to_string()),
                    line: node_site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
            check_non_negative(
                problems,
                node_site,
                &s.item.id,
                &format!("power_draw.{mode}.power_w"),
                draw.power_w,
            );
            check_non_negative(
                problems,
                node_site,
                &s.item.id,
                &format!("power_draw.{mode}.current_a"),
                draw.current_a,
            );
        }
        for (part_idx, part) in s.item.partitions.iter().enumerate() {
            if let Some(res) = &part.compute_capacity {
                let part_site =
                    ProblemSite::new(&s.file, project.partition_start_line(node_idx, part_idx));
                check_compute_resources(problems, part_site, &part.id, "compute_capacity", res);
            }
        }
        for port in &s.item.ports {
            check_protocol(
                problems,
                node_site,
                &s.item.id,
                port.technology.as_deref(),
                port.can_fd.as_ref(),
                port.ethernet.is_some(),
            );
            if let Some(eth) = &port.ethernet {
                let bound = bindings.get(&(&s.item.id, &port.id)).copied();
                let explicit = eth.vlan_network.as_deref();
                let result = if bound.is_some() && explicit.is_some() && bound != explicit {
                    Err("vlan_network conflicts with the attached Link Network".to_string())
                } else {
                    validate_membership(
                        &catalogs,
                        bound.or(explicit),
                        eth.pvid.into_iter().chain(eth.tagged_vlans.iter().copied()),
                        &eth.queues,
                    )
                };
                if let Err(message) = result {
                    problems.push(protocol_error(
                        node_site,
                        &s.item.id,
                        &format!("Port '{}': {message}", port.id),
                    ));
                }
            }
            check_non_negative(
                problems,
                node_site,
                &s.item.id,
                &format!("ports.{}.max_bandwidth_mbps", port.id),
                port.max_bandwidth_mbps,
            );
        }
    }
    for s in &project.networks {
        check_protocol(
            problems,
            ProblemSite::from_sourced(s),
            &s.item.id,
            s.item.technology.as_deref(),
            s.item.can_fd.as_ref(),
            s.item.ethernet.is_some(),
        );
        check_non_negative(
            problems,
            ProblemSite::from_sourced(s),
            &s.item.id,
            "max_bandwidth_mbps",
            s.item.max_bandwidth_mbps,
        );
    }
    for s in &project.links {
        if let Some(eth) = &s.item.ethernet {
            let network = networks.effective(&s.item);
            let technology = network
                .and_then(|id| project.networks.iter().find(|n| n.item.id == id))
                .and_then(|n| n.item.technology.as_deref())
                .unwrap_or("ethernet");
            check_protocol(
                problems,
                ProblemSite::from_sourced(s),
                &s.item.id,
                Some(technology),
                None,
                true,
            );
            if let Err(message) = validate_membership(
                &catalogs,
                network,
                eth.allowed_vlans.iter().flatten().copied(),
                &eth.queues,
            ) {
                problems.push(protocol_error(
                    ProblemSite::from_sourced(s),
                    &s.item.id,
                    &message,
                ));
            }
            for (node, port) in [
                (Some(&s.item.from_node), s.item.from_port.as_ref()),
                (s.item.to_node.as_ref(), s.item.to_port.as_ref()),
            ] {
                let tech = project
                    .nodes
                    .iter()
                    .find(|n| Some(&n.item.id) == node)
                    .and_then(|n| n.item.ports.iter().find(|p| Some(&p.id) == port))
                    .and_then(|p| p.technology.as_deref());
                if tech.is_some_and(|t| !crate::model::is_ethernet(t)) {
                    problems.push(protocol_error(
                        ProblemSite::from_sourced(s),
                        &s.item.id,
                        "ethernet conflicts with endpoint port technology",
                    ));
                }
            }
        }
        check_non_negative(
            problems,
            ProblemSite::from_sourced(s),
            &s.item.id,
            "max_bandwidth_mbps",
            s.item.max_bandwidth_mbps,
        );
    }
    for s in &project.power_rails {
        let site = ProblemSite::from_sourced(s);
        check_positive(
            problems,
            site,
            &s.item.id,
            "voltage_v",
            Some(s.item.voltage_v),
        );
        check_non_negative(
            problems,
            site,
            &s.item.id,
            "max_current_a",
            s.item.max_current_a,
        );
        check_non_negative(
            problems,
            site,
            &s.item.id,
            "max_power_w",
            s.item.max_power_w,
        );
        check_mode_limits(
            problems,
            &declared_modes,
            "PowerRail",
            site,
            &s.item.id,
            &s.item.mode_limits,
        );
    }
    for s in &project.power_channels {
        let site = ProblemSite::from_sourced(s);
        check_positive(problems, site, &s.item.id, "voltage_v", s.item.voltage_v);
        check_non_negative(
            problems,
            site,
            &s.item.id,
            "max_current_a",
            s.item.max_current_a,
        );
        check_non_negative(
            problems,
            site,
            &s.item.id,
            "max_power_w",
            s.item.max_power_w,
        );
        check_mode_limits(
            problems,
            &declared_modes,
            "PowerChannel",
            site,
            &s.item.id,
            &s.item.mode_limits,
        );
        if let Some(eff) = s.item.efficiency {
            if !eff.is_finite() || eff <= 0.0 || eff > 1.0 {
                problems.push(Problem {
                    code: "invalid_numeric_value".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "field 'efficiency' on '{}' must be in (0.0, 1.0] (got {eff})",
                        s.item.id
                    ),
                    file: Some(site.file.to_string()),
                    line: site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
        if let Some(ratio) = s.item.share_ratio {
            if !ratio.is_finite() || !(0.0..=1.0).contains(&ratio) {
                problems.push(Problem {
                    code: "invalid_numeric_value".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "field 'share_ratio' on '{}' must be in [0.0, 1.0] (got {ratio})",
                        s.item.id
                    ),
                    file: Some(site.file.to_string()),
                    line: site.line,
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
    problems: &mut Vec<Problem>,
    kind: &'static str,
    id: &'a str,
    site: ProblemSite<'a>,
) {
    if !is_valid_slug(id) {
        problems.push(Problem {
            code: "invalid_slug_id".to_string(),
            severity: Severity::Error,
            message: format!(
                "{kind} id '{id}' is not a valid slug (expected lowercase ASCII letters, digits, '-', or '_', starting with a letter or digit)"
            ),
            file: Some(site.file.to_string()),
            line: site.line,
            entity_id: Some(id.to_string()),
        });
    }

    if let Some((first_kind, first_file)) = seen.get(id) {
        problems.push(Problem {
            code: "duplicate_id".to_string(),
            severity: Severity::Error,
            message: format!(
                "duplicate id '{id}' on {kind} (already defined on {first_kind} in {first_file})"
            ),
            file: Some(site.file.to_string()),
            line: site.line,
            entity_id: Some(id.to_string()),
        });
    } else {
        seen.insert(id, (kind, site.file));
    }
}

fn register_slice_ids<'a, T>(
    items: &'a [Sourced<T>],
    kind: &'static str,
    id_of: impl Fn(&'a T) -> &'a str,
    seen: &mut BTreeMap<&'a str, (&'static str, &'a str)>,
    problems: &mut Vec<Problem>,
) {
    for s in items {
        register_id(
            seen,
            problems,
            kind,
            id_of(&s.item),
            ProblemSite::from_sourced(s),
        );
    }
}

fn validate_ids(project: &LoadedProject, problems: &mut Vec<Problem>) {
    let mut seen: BTreeMap<&str, (&'static str, &str)> = BTreeMap::new();

    register_slice_ids(&project.teams, "Team", |v| &v.id, &mut seen, problems);
    register_slice_ids(
        &project.domains,
        "Domain",
        |v| &v.id,
        &mut seen,
        problems,
    );
    register_slice_ids(
        &project.functions,
        "LogicalFunction",
        |v| &v.id,
        &mut seen,
        problems,
    );
    register_slice_ids(
        &project.interfaces,
        "Interface",
        |v| &v.id,
        &mut seen,
        problems,
    );
    if project.manifest.supports_v2_packing() {
        register_slice_ids(&project.pdus, "PDU", |p| &p.id, &mut seen, problems);
        register_slice_ids(&project.frames, "Frame", |p| &p.id, &mut seen, problems);
        register_slice_ids(
            &project.schedule_tables,
            "ScheduleTable",
            |p| &p.id,
            &mut seen,
            problems,
        );
        register_slice_ids(
            &project.socket_connections,
            "SocketConnection",
            |p| &p.id,
            &mut seen,
            problems,
        );
        register_slice_ids(
            &project.service_bindings,
            "ServiceBinding",
            |p| &p.id,
            &mut seen,
            problems,
        );
        for s in &project.interfaces {
            for e in &s.item.data_elements {
                let site = ProblemSite::new(&s.file, e.source_span.map(|sp| sp.start_line));
                register_id(&mut seen, problems, "DataElement", &e.id, site);
            }
        }
    }
    for (node_idx, s) in project.nodes.iter().enumerate() {
        let node_site = ProblemSite::from_sourced(s);
        register_id(&mut seen, problems, "Node", &s.item.id, node_site);
        for (part_idx, part) in s.item.partitions.iter().enumerate() {
            let part_site =
                ProblemSite::new(&s.file, project.partition_start_line(node_idx, part_idx));
            register_id(
                &mut seen,
                problems,
                "ComputePartition",
                &part.id,
                part_site,
            );
        }
        let mut seen_ports: BTreeSet<&str> = BTreeSet::new();
        for port in &s.item.ports {
            if !is_valid_slug(&port.id) {
                problems.push(Problem {
                    code: "invalid_slug_id".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "CommunicationPort id '{}' on Node '{}' is not a valid slug",
                        port.id, s.item.id
                    ),
                    file: Some(node_site.file.to_string()),
                    line: node_site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
            if !seen_ports.insert(port.id.as_str()) {
                problems.push(Problem {
                    code: "duplicate_id".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "duplicate CommunicationPort id '{}' on Node '{}'",
                        port.id, s.item.id
                    ),
                    file: Some(node_site.file.to_string()),
                    line: node_site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }
    register_slice_ids(
        &project.networks,
        "Network",
        |v| &v.id,
        &mut seen,
        problems,
    );
    register_slice_ids(&project.links, "Link", |v| &v.id, &mut seen, problems);
    register_slice_ids(
        &project.power_rails,
        "PowerRail",
        |v| &v.id,
        &mut seen,
        problems,
    );
    register_slice_ids(
        &project.power_channels,
        "PowerChannel",
        |v| &v.id,
        &mut seen,
        problems,
    );
    register_slice_ids(
        &project.function_allocations,
        "FunctionAllocation",
        |v| &v.id,
        &mut seen,
        problems,
    );
    register_slice_ids(
        &project.interface_routes,
        "InterfaceRoute",
        |v| &v.id,
        &mut seen,
        problems,
    );
    if project.manifest.supports_v2_packing() {
        register_slice_ids(
            &project.diagnostic_routes,
            "DiagnosticRoute",
            |v| &v.id,
            &mut seen,
            problems,
        );
    }
}

fn push_dangling(
    problems: &mut Vec<Problem>,
    site: ProblemSite<'_>,
    entity_id: &str,
    field: &str,
    target_kind: &str,
    target_id: &str,
) {
    problems.push(Problem {
        code: "dangling_reference".to_string(),
        severity: Severity::Error,
        message: format!(
            "field '{field}' on '{entity_id}' references unknown {target_kind} '{target_id}'"
        ),
        file: Some(site.file.to_string()),
        line: site.line,
        entity_id: Some(entity_id.to_string()),
    });
}

fn check_owner_and_domain_refs(
    problems: &mut Vec<Problem>,
    team_ids: &BTreeSet<&str>,
    domain_ids: &BTreeSet<&str>,
    site: ProblemSite<'_>,
    entity_id: &str,
    owner: Option<&str>,
    domain: Option<&str>,
) {
    if let Some(team_id) = owner {
        if !team_ids.contains(team_id) {
            push_dangling(problems, site, entity_id, "owner", "Team", team_id);
        }
    }
    if let Some(domain_id) = domain {
        if !domain_ids.contains(domain_id) {
            push_dangling(problems, site, entity_id, "domain", "Domain", domain_id);
        }
    }
}

fn validate_references(
    project: &LoadedProject,
    networks: &crate::model::PortNetworks,
    problems: &mut Vec<Problem>,
) {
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
    let mut node_kinds: BTreeMap<&str, NodeKind> = BTreeMap::new();
    let mut node_parents: BTreeMap<&str, Option<&str>> = BTreeMap::new();
    let mut node_partitions: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut node_ports: BTreeMap<&str, BTreeMap<&str, &CommunicationPort>> = BTreeMap::new();
    for s in &project.nodes {
        node_kinds.entry(s.item.id.as_str()).or_insert(s.item.kind);
        node_parents
            .entry(s.item.id.as_str())
            .or_insert(s.item.parent_node.as_deref());
        node_partitions
            .entry(s.item.id.as_str())
            .or_insert_with(|| s.item.partitions.iter().map(|p| p.id.as_str()).collect());
        node_ports
            .entry(s.item.id.as_str())
            .or_insert_with(|| s.item.ports.iter().map(|p| (p.id.as_str(), p)).collect());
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
                    problems,
                    ProblemSite::from_sourced(s),
                    &s.item.id,
                    "default_owner",
                    "Team",
                    owner,
                );
            }
        }
    }

    if project.manifest.supports_v2_packing() {
        for p in &project.pdus {
            check_owner_and_domain_refs(
                problems,
                &team_ids,
                &domain_ids,
                ProblemSite::from_sourced(p),
                &p.item.id,
                p.item.owner.as_deref(),
                p.item.domain.as_deref(),
            );
        }
        for f in &project.frames {
            check_owner_and_domain_refs(
                problems,
                &team_ids,
                &domain_ids,
                ProblemSite::from_sourced(f),
                &f.item.id,
                f.item.owner.as_deref(),
                None,
            );
        }
        for t in &project.schedule_tables {
            check_owner_and_domain_refs(
                problems,
                &team_ids,
                &domain_ids,
                ProblemSite::from_sourced(t),
                &t.item.id,
                t.item.owner.as_deref(),
                None,
            );
        }
        for s in &project.socket_connections {
            check_owner_and_domain_refs(
                problems,
                &team_ids,
                &domain_ids,
                ProblemSite::from_sourced(s),
                &s.item.id,
                s.item.owner.as_deref(),
                None,
            );
        }
        for s in &project.service_bindings {
            check_owner_and_domain_refs(
                problems,
                &team_ids,
                &domain_ids,
                ProblemSite::from_sourced(s),
                &s.item.id,
                s.item.owner.as_deref(),
                None,
            );
        }
    }

    for s in &project.functions {
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            ProblemSite::from_sourced(s),
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    for s in &project.interfaces {
        let site = ProblemSite::from_sourced(s);
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            site,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if let Some(producer) = s.item.producer_id() {
            if !function_ids.contains(producer) {
                push_dangling(
                    problems,
                    site,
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
                    problems,
                    site,
                    &s.item.id,
                    "consumers",
                    "LogicalFunction",
                    consumer,
                );
            }
        }
    }

    for s in &project.nodes {
        let site = ProblemSite::from_sourced(s);
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            site,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if let Some(parent_id) = s.item.parent_node.as_deref() {
            if !node_ids.contains(parent_id) {
                push_dangling(
                    problems,
                    site,
                    &s.item.id,
                    "parent_node",
                    "Node",
                    parent_id,
                );
            } else if parent_id == s.item.id.as_str() {
                problems.push(Problem {
                    code: "invalid_parent_node".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "Node '{}' cannot reference itself as 'parent_node'",
                        s.item.id
                    ),
                    file: Some(site.file.to_string()),
                    line: site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            } else if s.item.kind != NodeKind::Switch {
                problems.push(Problem {
                    code: "invalid_parent_node".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "Node '{}' cannot declare 'parent_node' because only 'switch' Nodes can be integrated inside a host Node",
                        s.item.id
                    ),
                    file: Some(site.file.to_string()),
                    line: site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            } else if node_kinds.get(parent_id) == Some(&NodeKind::Switch)
                || node_parents.get(parent_id).copied().flatten().is_some()
            {
                problems.push(Problem {
                    code: "invalid_parent_node".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "switch Node '{}' cannot use '{}' as 'parent_node' because the parent must be a top-level non-switch host Node",
                        s.item.id, parent_id
                    ),
                    file: Some(site.file.to_string()),
                    line: site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }

    let attached: BTreeSet<_> = project
        .links
        .iter()
        .filter_map(|s| networks.effective(&s.item))
        .collect();
    for s in &project.networks {
        if !attached.contains(s.item.id.as_str()) {
            if let Some(severity) = rule_severity(project, "unattached_network", Severity::Warning)
            {
                problems.push(Problem {
                    code: "unattached_network".into(),
                    severity,
                    message: format!("Network '{}' has no attached Links", s.item.id),
                    file: Some(s.file.clone()),
                    line: ProblemSite::from_sourced(s).line,
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            ProblemSite::from_sourced(s),
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    let mut port_bindings: BTreeMap<(&str, &str), PortBinding<'_>> = BTreeMap::new();
    for s in &project.links {
        let site = ProblemSite::from_sourced(s);
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            site,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        let from_exists = node_ids.contains(s.item.from_node.as_str());
        if !from_exists {
            push_dangling(
                problems,
                site,
                &s.item.id,
                "from_node",
                "Node",
                &s.item.from_node,
            );
        }
        if s.item.to_node.is_none() && s.item.network.is_none() {
            problems.push(Problem {
                code: "invalid_link_endpoints".to_string(),
                severity: Severity::Error,
                message: format!(
                    "Link '{}' must specify either 'to_node' or 'network' in addition to 'from_node'",
                    s.item.id
                ),
                file: Some(site.file.to_string()),
                line: site.line,
                entity_id: Some(s.item.id.clone()),
            });
        }
        if s.item.to_node.is_none() && s.item.to_port.is_some() {
            problems.push(Problem {
                code: "invalid_link_endpoints".to_string(),
                severity: Severity::Error,
                message: format!(
                    "Link '{}' cannot specify 'to_port' without 'to_node'",
                    s.item.id
                ),
                file: Some(site.file.to_string()),
                line: site.line,
                entity_id: Some(s.item.id.clone()),
            });
        }
        let mut to_exists = false;
        if let Some(to_node) = s.item.to_node.as_deref() {
            if !node_ids.contains(to_node) {
                push_dangling(problems, site, &s.item.id, "to_node", "Node", to_node);
            } else if to_node == s.item.from_node.as_str() {
                problems.push(Problem {
                    code: "invalid_link_endpoints".to_string(),
                    severity: Severity::Error,
                    message: format!(
                        "Link '{}' cannot connect Node '{}' to itself",
                        s.item.id, to_node
                    ),
                    file: Some(site.file.to_string()),
                    line: site.line,
                    entity_id: Some(s.item.id.clone()),
                });
            } else {
                to_exists = true;
            }
        }
        if let Some(network) = s.item.network.as_deref() {
            if !network_ids.contains(network) {
                push_dangling(problems, site, &s.item.id, "network", "Network", network);
            }
        }
        if let Some(from_port_id) = s.item.from_port.as_deref() {
            if from_exists {
                validate_link_port(
                    problems,
                    &node_ports,
                    &mut port_bindings,
                    site,
                    &s.item,
                    LinkPortEndpoint {
                        field: "from_port",
                        node_id: s.item.from_node.as_str(),
                        port_id: from_port_id,
                    },
                );
            }
        }
        if let (Some(to_node), Some(to_port_id)) =
            (s.item.to_node.as_deref(), s.item.to_port.as_deref())
        {
            if to_exists {
                validate_link_port(
                    problems,
                    &node_ports,
                    &mut port_bindings,
                    site,
                    &s.item,
                    LinkPortEndpoint {
                        field: "to_port",
                        node_id: to_node,
                        port_id: to_port_id,
                    },
                );
            }
        }
    }

    for s in &project.power_rails {
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            ProblemSite::from_sourced(s),
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
    }

    for s in &project.power_channels {
        let site = ProblemSite::from_sourced(s);
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            site,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if !power_rail_ids.contains(s.item.source.as_str())
            && !node_ids.contains(s.item.source.as_str())
        {
            push_dangling(
                problems,
                site,
                &s.item.id,
                "source",
                "PowerRail or Node",
                &s.item.source,
            );
        }
        for target in &s.item.targets {
            if !node_ids.contains(target.as_str()) {
                push_dangling(problems, site, &s.item.id, "targets", "Node", target);
            }
        }
    }

    let mut allocated_functions: BTreeMap<&str, (&str, &str)> = BTreeMap::new();
    for s in &project.function_allocations {
        let site = ProblemSite::from_sourced(s);
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            site,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if !function_ids.contains(s.item.function.as_str()) {
            push_dangling(
                problems,
                site,
                &s.item.id,
                "function",
                "LogicalFunction",
                &s.item.function,
            );
        } else if let Some((first_alloc_id, first_file)) =
            allocated_functions.get(s.item.function.as_str())
        {
            problems.push(Problem {
                code: "duplicate_function_allocation".to_string(),
                severity: Severity::Error,
                message: format!(
                    "LogicalFunction '{}' is already allocated by FunctionAllocation '{}' in {first_file}",
                    s.item.function, first_alloc_id
                ),
                file: Some(site.file.to_string()),
                line: site.line,
                entity_id: Some(s.item.id.clone()),
            });
        } else {
            allocated_functions.insert(
                s.item.function.as_str(),
                (s.item.id.as_str(), s.file.as_str()),
            );
        }
        if !node_ids.contains(s.item.node.as_str()) {
            push_dangling(problems, site, &s.item.id, "node", "Node", &s.item.node);
        } else {
            let parts = node_partitions.get(s.item.node.as_str());
            match s.item.partition.as_deref() {
                Some(partition) => {
                    let valid = parts.is_some_and(|ps| ps.contains(partition));
                    if !valid {
                        push_dangling(
                            problems,
                            site,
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
                            problems.push(Problem {
                                code: "missing_compute_partition".to_string(),
                                severity: Severity::Error,
                                message: format!(
                                    "FunctionAllocation '{}' targets partitioned Node '{}' without specifying a 'partition' (available: {})",
                                    s.item.id,
                                    s.item.node,
                                    available.join(", ")
                                ),
                                file: Some(site.file.to_string()),
                                line: site.line,
                                entity_id: Some(s.item.id.clone()),
                            });
                        }
                    }
                }
            }
        }
    }

    for s in &project.interface_routes {
        let site = ProblemSite::from_sourced(s);
        check_owner_and_domain_refs(
            problems,
            &team_ids,
            &domain_ids,
            site,
            &s.item.id,
            s.item.owner.as_deref(),
            s.item.domain.as_deref(),
        );
        if !interface_ids.contains(s.item.interface.as_str()) {
            push_dangling(
                problems,
                site,
                &s.item.id,
                "interface",
                "Interface",
                &s.item.interface,
            );
        }
        for hop in &s.item.path {
            if !network_ids.contains(hop.as_str()) && !link_ids.contains(hop.as_str()) {
                push_dangling(
                    problems,
                    site,
                    &s.item.id,
                    "path",
                    "Network or Link",
                    hop,
                );
            }
        }
    }

    if project.manifest.supports_v2_packing() {
        for s in &project.diagnostic_routes {
            let site = ProblemSite::from_sourced(s);
            check_owner_and_domain_refs(
                problems,
                &team_ids,
                &domain_ids,
                site,
                &s.item.id,
                s.item.owner.as_deref(),
                s.item.domain.as_deref(),
            );
            if !node_ids.contains(s.item.tester.as_str()) {
                push_dangling(problems, site, &s.item.id, "tester", "Node", &s.item.tester);
            }
            if !node_ids.contains(s.item.target.as_str()) {
                push_dangling(problems, site, &s.item.id, "target", "Node", &s.item.target);
            }
            for hop in &s.item.path {
                if !network_ids.contains(hop.as_str()) && !link_ids.contains(hop.as_str()) {
                    push_dangling(
                        problems,
                        site,
                        &s.item.id,
                        "path",
                        "Network or Link",
                        hop,
                    );
                }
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
    problems: &mut Vec<Problem>,
) -> BTreeMap<String, String> {
    let mut check_domain = |id: &str, file: &str, line, declared: Option<&str>, inherited: Option<&str>| {
        if declared.is_some() && declared != inherited {
            problems.push(Problem {
                code: "ignored_ownership_domain".into(),
                severity: Severity::Warning,
                message: format!("'{id}' ignores conflicting legacy domain for ownership. Set owner to override inheritance."),
                file: Some(file.into()),
                line,
                entity_id: Some(id.into()),
            });
        }
    };
    let signals = project.signal_index();
    for pdu in &project.pdus {
        check_domain(&pdu.item.id, &pdu.file, pdu.span.map(|s| s.start_line),
            pdu.item.domain.as_deref(), signals.pdu_domain(&pdu.item));
    }
    let node_domains = project.node_domains();
    for route in &project.diagnostic_routes {
        check_domain(&route.item.id, &route.file, route.span.map(|s| s.start_line),
            route.item.domain.as_deref(), node_domains.get(route.item.target.as_str()).copied().flatten());
    }
    let resolver = OwnerResolver::from_project(project);
    let mut resolved = BTreeMap::new();

    project.for_each_owned_entity_with_line(|entity, line| match resolver.resolve(entity) {
        Ok(team_id) => {
            resolved
                .entry(entity.id.to_string())
                .or_insert_with(|| team_id.to_string());
        }
        Err(OwnerResolutionIssue::UnknownExplicitOwner { .. }) => {
            // Already reported as a blocking `dangling_reference` problem in validate_references.
        }
        Err(issue) => {
            if let Some(severity) = rule_severity(project, "unowned_element", Severity::Error) {
                problems.push(Problem {
                    code: "unowned_element".to_string(),
                    severity,
                    message: issue.describe(entity.id),
                    file: Some(entity.file.to_string()),
                    line,
                    entity_id: Some(entity.id.to_string()),
                });
            }
        }
    });

    resolved
}

fn validate_warnings(project: &LoadedProject, problems: &mut Vec<Problem>) {
    if let Some(severity) =
        rule_severity(project, "domain_missing_default_owner", Severity::Warning)
    {
        for s in &project.domains {
            if s.item.default_owner.is_none() {
                problems.push(Problem {
                    code: "domain_missing_default_owner".to_string(),
                    severity,
                    message: format!(
                        "Domain '{}' has no default_owner; elements in this domain must declare an explicit owner",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: s.span.map(|sp| sp.start_line),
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
                problems.push(Problem {
                    code: "unallocated_function".to_string(),
                    severity,
                    message: format!(
                        "LogicalFunction '{}' is not allocated to any Node",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: s.span.map(|sp| sp.start_line),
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
            if s.item.producer_id().is_none() {
                problems.push(Problem {
                    code: "interface_missing_producer".to_string(),
                    severity,
                    message: format!(
                        "Interface '{}' declares no producer LogicalFunction",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: s.span.map(|sp| sp.start_line),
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
                problems.push(Problem {
                    code: "interface_no_consumers".to_string(),
                    severity,
                    message: format!(
                        "Interface '{}' declares no consumer LogicalFunctions",
                        s.item.id
                    ),
                    file: Some(s.file.clone()),
                    line: s.span.map(|sp| sp.start_line),
                    entity_id: Some(s.item.id.clone()),
                });
            }
        }
    }
}

struct LinkPortEndpoint<'a> {
    field: &'static str,
    node_id: &'a str,
    port_id: &'a str,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PortBindingKind<'a> {
    PointToPoint,
    SharedNetwork(&'a str),
}

#[derive(Clone, Copy)]
struct PortBinding<'a> {
    link_id: &'a str,
    file: &'a str,
    kind: PortBindingKind<'a>,
}

fn validate_link_port<'a>(
    problems: &mut Vec<Problem>,
    node_ports: &BTreeMap<&'a str, BTreeMap<&'a str, &'a CommunicationPort>>,
    port_bindings: &mut BTreeMap<(&'a str, &'a str), PortBinding<'a>>,
    site: ProblemSite<'a>,
    link: &'a Link,
    endpoint: LinkPortEndpoint<'a>,
) {
    let port_opt = node_ports
        .get(endpoint.node_id)
        .and_then(|ports| ports.get(endpoint.port_id))
        .copied();
    match port_opt {
        None => push_dangling(
            problems,
            site,
            &link.id,
            endpoint.field,
            "CommunicationPort",
            endpoint.port_id,
        ),
        Some(port) => {
            if let (Some(link_bw), Some(port_bw)) =
                (link.max_bandwidth_mbps, port.max_bandwidth_mbps)
            {
                if link_bw.is_finite() && port_bw.is_finite() && link_bw > port_bw {
                    problems.push(Problem {
                        code: "port_bandwidth_mismatch".to_string(),
                        severity: Severity::Error,
                        message: format!(
                            "Link '{}' max_bandwidth_mbps ({link_bw}) exceeds port '{}.{}' max_bandwidth_mbps ({port_bw})",
                            link.id, endpoint.node_id, endpoint.port_id
                        ),
                        file: Some(site.file.to_string()),
                        line: site.line,
                        entity_id: Some(link.id.clone()),
                    });
                }
            }
            let kind = if link.to_node.is_some() {
                PortBindingKind::PointToPoint
            } else if let Some(net) = link.network.as_deref() {
                PortBindingKind::SharedNetwork(net)
            } else {
                return;
            };
            match port_bindings.get(&(endpoint.node_id, endpoint.port_id)) {
                Some(&other) => {
                    let detail = match (kind, other.kind) {
                        (
                            PortBindingKind::SharedNetwork(net),
                            PortBindingKind::SharedNetwork(other_net),
                        ) if net == other_net => return,
                        (
                            PortBindingKind::SharedNetwork(net),
                            PortBindingKind::SharedNetwork(other_net),
                        ) => format!(
                            "Link '{}' binds port '{}.{}' to Network '{net}', conflicting with Link '{}' bound to Network '{other_net}' in {}",
                            link.id, endpoint.node_id, endpoint.port_id, other.link_id, other.file
                        ),
                        _ => format!(
                            "Link '{}' reuses port '{}.{}' already bound by Link '{}' in {}",
                            link.id, endpoint.node_id, endpoint.port_id, other.link_id, other.file
                        ),
                    };
                    problems.push(Problem {
                        code: "port_conflict".to_string(),
                        severity: Severity::Error,
                        message: detail,
                        file: Some(site.file.to_string()),
                        line: site.line,
                        entity_id: Some(link.id.clone()),
                    });
                }
                None => {
                    port_bindings.insert(
                        (endpoint.node_id, endpoint.port_id),
                        PortBinding {
                            link_id: link.id.as_str(),
                            file: site.file,
                            kind,
                        },
                    );
                }
            }
        }
    }
}
