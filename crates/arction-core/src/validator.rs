use crate::diagnostics::{Diagnostic, Severity};
use crate::model::{LoadedProject, RuleSeverity};
use std::collections::{BTreeMap, BTreeSet};

pub struct ValidationOutput {
    pub resolved_owners: BTreeMap<String, String>,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn validate_project(project: &LoadedProject) -> ValidationOutput {
    let mut diagnostics = Vec::new();
    validate_ids(project, &mut diagnostics);
    validate_references(project, &mut diagnostics);
    let resolved_owners = resolve_and_validate_owners(project, &mut diagnostics);
    validate_warnings(project, &mut diagnostics);

    ValidationOutput {
        resolved_owners,
        diagnostics,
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
    let node_partitions: BTreeMap<&str, BTreeSet<&str>> = project
        .nodes
        .iter()
        .map(|s| {
            (
                s.item.id.as_str(),
                s.item.partitions.iter().map(|p| p.id.as_str()).collect(),
            )
        })
        .collect();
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
        if !function_ids.contains(s.item.producer.as_str()) {
            push_dangling(
                diagnostics,
                &s.file,
                &s.item.id,
                "producer",
                "LogicalFunction",
                &s.item.producer,
            );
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
        if let Some(to_node) = s.item.to_node.as_deref() {
            if !node_ids.contains(to_node) {
                push_dangling(diagnostics, &s.file, &s.item.id, "to_node", "Node", to_node);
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
        } else if let Some(partition) = s.item.partition.as_deref() {
            let valid = node_partitions
                .get(s.item.node.as_str())
                .is_some_and(|parts| parts.contains(partition));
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

fn rule_severity(project: &LoadedProject, code: &str, default: Severity) -> Option<Severity> {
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
    let domain_defaults: BTreeMap<&str, &str> = project
        .domains
        .iter()
        .filter_map(|d| {
            d.item
                .default_owner
                .as_deref()
                .filter(|owner| team_ids.contains(*owner))
                .map(|owner| (d.item.id.as_str(), owner))
        })
        .collect();

    let mut resolved = BTreeMap::new();

    let mut check_element = |id: &str, file: &str, owner: Option<&str>, domain: Option<&str>| {
        if let Some(explicit) = owner {
            if team_ids.contains(explicit) {
                resolved.insert(id.to_string(), explicit.to_string());
            }
            return;
        }
        if let Some(dom) = domain {
            if let Some(default_owner) = domain_defaults.get(dom) {
                resolved.insert(id.to_string(), (*default_owner).to_string());
                return;
            }
        }

        if let Some(severity) = rule_severity(project, "unowned_element", Severity::Error) {
            let reason = match domain {
                Some(dom) => format!(
                    "element '{id}' has no explicit owner and its domain '{dom}' has no default_owner"
                ),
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

    if let Some(severity) = rule_severity(project, "interface_no_consumers", Severity::Warning) {
        for s in &project.interfaces {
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
