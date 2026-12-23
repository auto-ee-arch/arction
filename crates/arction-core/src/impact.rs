use crate::diagnostics::CheckReport;
use crate::diff::{
    BudgetDeltas, ChangeKind, ComputeBudgetDelta, ComputeResourceKind, EntityDiff, EntityKind,
    EntityLayer, NetworkBudgetDelta, NetworkResourceKind, PowerBudgetDelta, PowerResourceKind,
};
use crate::model::{Interface, LoadedProject};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
pub struct DirectEntityChange {
    pub layer: EntityLayer,
    pub kind: EntityKind,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub change: ChangeKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DirectOwnerChange {
    pub team_id: String,
    pub team_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_team: Option<String>,
    pub changes: Vec<DirectEntityChange>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ImpactCategory {
    LogicalInterface,
    NetworkBudget,
    PowerTopology,
    ComputeNode,
    Allocation,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
pub struct ImpactReason {
    pub category: ImpactCategory,
    pub affected_entity_id: String,
    pub via_entity_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ImpactedTeam {
    pub team_id: String,
    pub team_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_team: Option<String>,
    pub reasons: Vec<ImpactReason>,
}

pub struct ImpactAnalysis {
    pub direct_changes: Vec<DirectOwnerChange>,
    pub impacted_teams: Vec<ImpactedTeam>,
}

struct TeamInfo {
    name: String,
    github_team: Option<String>,
}

pub(crate) fn analyze_impact(
    base_project: &LoadedProject,
    base_check: &CheckReport,
    head_project: &LoadedProject,
    head_check: &CheckReport,
    entities: &[EntityDiff],
    budgets: &BudgetDeltas,
) -> ImpactAnalysis {
    let team_info = collect_team_info(base_project, head_project);
    let direct_changes = collect_direct_changes(entities, &team_info);
    let direct_team_ids: BTreeSet<String> = direct_changes
        .iter()
        .map(|d| d.team_id.clone())
        .collect();

    let ctx = ImpactContext::build(base_project, base_check, head_project, head_check);
    let mut reasons_by_team: BTreeMap<String, BTreeSet<ImpactReason>> = BTreeMap::new();

    let mut record = |team_id: Option<&str>, reason: ImpactReason| {
        let Some(tid) = team_id else {
            return;
        };
        if direct_team_ids.contains(tid) {
            return;
        }
        reasons_by_team
            .entry(tid.to_string())
            .or_default()
            .insert(reason);
    };

    // 1. Direct entity changes propagating across logical/physical/allocation relationships
    for entity in entities {
        let verb = change_verb(entity.change);
        match entity.kind {
            EntityKind::Interface => {
                if let Some(producers) = ctx.interface_producers.get(entity.id.as_str()) {
                    for fn_id in producers {
                        record(
                            ctx.owner_of(fn_id),
                            ImpactReason {
                                category: ImpactCategory::LogicalInterface,
                                affected_entity_id: fn_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "LogicalFunction '{fn_id}' produces {verb} Interface '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
                if let Some(consumers) = ctx.interface_consumers.get(entity.id.as_str()) {
                    for fn_id in consumers {
                        record(
                            ctx.owner_of(fn_id),
                            ImpactReason {
                                category: ImpactCategory::LogicalInterface,
                                affected_entity_id: fn_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "LogicalFunction '{fn_id}' consumes {verb} Interface '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
            }
            EntityKind::LogicalFunction => {
                if let Some(ifaces) = ctx.function_interfaces.get(entity.id.as_str()) {
                    for iface_id in ifaces {
                        record(
                            ctx.owner_of(iface_id),
                            ImpactReason {
                                category: ImpactCategory::LogicalInterface,
                                affected_entity_id: iface_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Interface '{iface_id}' references {verb} LogicalFunction '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
                if let Some(nodes) = ctx.function_nodes.get(entity.id.as_str()) {
                    for node_id in nodes {
                        record(
                            ctx.owner_of(node_id),
                            ImpactReason {
                                category: ImpactCategory::ComputeNode,
                                affected_entity_id: node_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Node '{node_id}' hosts {verb} LogicalFunction '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
            }
            EntityKind::Node => {
                if let Some(fns) = ctx.node_functions.get(entity.id.as_str()) {
                    for fn_id in fns {
                        record(
                            ctx.owner_of(fn_id),
                            ImpactReason {
                                category: ImpactCategory::ComputeNode,
                                affected_entity_id: fn_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "LogicalFunction '{fn_id}' is allocated to {verb} Node '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
            }
            EntityKind::Network => {
                if let Some(ifaces) = ctx.network_interfaces.get(entity.id.as_str()) {
                    for iface_id in ifaces {
                        notify_interface_and_endpoints(
                            &ctx,
                            iface_id,
                            &entity.id,
                            ImpactCategory::NetworkBudget,
                            &format!("traverses {verb} Network '{}'", entity.id),
                            &mut record,
                        );
                    }
                }
            }
            EntityKind::Link => {
                if let Some(ifaces) = ctx.link_interfaces.get(entity.id.as_str()) {
                    for iface_id in ifaces {
                        notify_interface_and_endpoints(
                            &ctx,
                            iface_id,
                            &entity.id,
                            ImpactCategory::NetworkBudget,
                            &format!("traverses {verb} Link '{}'", entity.id),
                            &mut record,
                        );
                    }
                }
            }
            EntityKind::PowerChannel => {
                if let Some(nodes) = ctx.channel_downstream_nodes.get(entity.id.as_str()) {
                    for node_id in nodes {
                        record(
                            ctx.owner_of(node_id),
                            ImpactReason {
                                category: ImpactCategory::PowerTopology,
                                affected_entity_id: node_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Node '{node_id}' is supplied by {verb} PowerChannel '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
            }
            EntityKind::PowerRail => {
                if let Some(nodes) = ctx.rail_downstream_nodes.get(entity.id.as_str()) {
                    for node_id in nodes {
                        record(
                            ctx.owner_of(node_id),
                            ImpactReason {
                                category: ImpactCategory::PowerTopology,
                                affected_entity_id: node_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Node '{node_id}' is supplied by {verb} PowerRail '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
            }
            EntityKind::FunctionAllocation => {
                if let Some((fn_id, node_id)) = ctx.alloc_targets.get(entity.id.as_str()) {
                    record(
                        ctx.owner_of(fn_id),
                        ImpactReason {
                            category: ImpactCategory::Allocation,
                            affected_entity_id: fn_id.clone(),
                            via_entity_id: entity.id.clone(),
                            reason: format!(
                                "LogicalFunction '{fn_id}' allocation '{}' on Node '{node_id}' was {verb}",
                                entity.id
                            ),
                        },
                    );
                    record(
                        ctx.owner_of(node_id),
                        ImpactReason {
                            category: ImpactCategory::Allocation,
                            affected_entity_id: node_id.clone(),
                            via_entity_id: entity.id.clone(),
                            reason: format!(
                                "Node '{node_id}' received {verb} FunctionAllocation '{}' for LogicalFunction '{fn_id}'",
                                entity.id
                            ),
                        },
                    );
                }
            }
            EntityKind::InterfaceRoute => {
                if let Some(iface_id) = ctx.route_interfaces.get(entity.id.as_str()) {
                    notify_interface_and_endpoints(
                        &ctx,
                        iface_id,
                        &entity.id,
                        ImpactCategory::Allocation,
                        &format!("has {verb} InterfaceRoute '{}'", entity.id),
                        &mut record,
                    );
                }
            }
            EntityKind::Team | EntityKind::Domain => {}
        }
    }

    // 2. Network & Link budget deltas -> owner + traversing interfaces & their endpoints
    for delta in &budgets.network {
        let kind_label = match delta.kind {
            NetworkResourceKind::Network => "Network",
            NetworkResourceKind::Link => "Link",
        };
        let summary = format_network_delta_summary(delta);

        record(
            ctx.owner_of(&delta.id),
            ImpactReason {
                category: ImpactCategory::NetworkBudget,
                affected_entity_id: delta.id.clone(),
                via_entity_id: delta.id.clone(),
                reason: format!("{kind_label} '{}' bandwidth changed ({summary})", delta.id),
            },
        );

        let ifaces = match delta.kind {
            NetworkResourceKind::Network => ctx.network_interfaces.get(delta.id.as_str()),
            NetworkResourceKind::Link => ctx.link_interfaces.get(delta.id.as_str()),
        };
        if let Some(ifaces) = ifaces {
            for iface_id in ifaces {
                notify_interface_and_endpoints(
                    &ctx,
                    iface_id,
                    &delta.id,
                    ImpactCategory::NetworkBudget,
                    &format!(
                        "traverses {kind_label} '{}' whose bandwidth changed ({summary})",
                        delta.id
                    ),
                    &mut record,
                );
            }
        }
    }

    // 3. Power budget deltas (grouped per PowerChannel/PowerRail across modes)
    let mut power_by_res: BTreeMap<(PowerResourceKind, &str), Vec<&PowerBudgetDelta>> =
        BTreeMap::new();
    for delta in &budgets.power {
        power_by_res
            .entry((delta.kind, delta.id.as_str()))
            .or_default()
            .push(delta);
    }
    for ((kind, res_id), deltas) in power_by_res {
        let kind_label = match kind {
            PowerResourceKind::PowerRail => "PowerRail",
            PowerResourceKind::PowerChannel => "PowerChannel",
        };
        let summary = format_power_delta_summary(&deltas);

        record(
            ctx.owner_of(res_id),
            ImpactReason {
                category: ImpactCategory::PowerTopology,
                affected_entity_id: res_id.to_string(),
                via_entity_id: res_id.to_string(),
                reason: format!("{kind_label} '{res_id}' power load changed ({summary})"),
            },
        );

        let downstream = match kind {
            PowerResourceKind::PowerRail => ctx.rail_downstream_nodes.get(res_id),
            PowerResourceKind::PowerChannel => ctx.channel_downstream_nodes.get(res_id),
        };
        if let Some(nodes) = downstream {
            for node_id in nodes {
                record(
                    ctx.owner_of(node_id),
                    ImpactReason {
                        category: ImpactCategory::PowerTopology,
                        affected_entity_id: node_id.clone(),
                        via_entity_id: res_id.to_string(),
                        reason: format!(
                            "Node '{node_id}' shares {kind_label} '{res_id}' whose power load changed ({summary})"
                        ),
                    },
                );
            }
        }
    }

    // 4. Compute budget deltas (grouped per Node or Node+ComputePartition across dimensions)
    let mut compute_by_target: BTreeMap<(ComputeResourceKind, &str, Option<&str>), Vec<&ComputeBudgetDelta>> =
        BTreeMap::new();
    for delta in &budgets.compute {
        compute_by_target
            .entry((
                delta.kind,
                delta.node_id.as_str(),
                delta.partition_id.as_deref(),
            ))
            .or_default()
            .push(delta);
    }

    let mut notified_partition_fns: BTreeSet<(String, String)> = BTreeSet::new();
    // Process ComputePartitions first so shared-partition reasons are specific
    for (&(kind, node_id, part_id), deltas) in &compute_by_target {
        if kind != ComputeResourceKind::ComputePartition {
            continue;
        }
        let Some(part_id) = part_id else {
            continue;
        };
        let summary = format_compute_delta_summary(deltas);
        record(
            ctx.owner_of(node_id),
            ImpactReason {
                category: ImpactCategory::ComputeNode,
                affected_entity_id: node_id.to_string(),
                via_entity_id: format!("{node_id}/{part_id}"),
                reason: format!(
                    "ComputePartition '{part_id}' on Node '{node_id}' compute load changed ({summary})"
                ),
            },
        );
        if let Some(fns) = ctx
            .partition_functions
            .get(&(node_id.to_string(), part_id.to_string()))
        {
            for fn_id in fns {
                notified_partition_fns.insert((node_id.to_string(), fn_id.clone()));
                record(
                    ctx.owner_of(fn_id),
                    ImpactReason {
                        category: ImpactCategory::ComputeNode,
                        affected_entity_id: fn_id.clone(),
                        via_entity_id: format!("{node_id}/{part_id}"),
                        reason: format!(
                            "LogicalFunction '{fn_id}' shares Node '{node_id}' (ComputePartition '{part_id}') whose compute load changed ({summary})"
                        ),
                    },
                );
            }
        }
    }

    // Then Node-level compute deltas
    for (&(kind, node_id, _), deltas) in &compute_by_target {
        if kind != ComputeResourceKind::Node {
            continue;
        }
        let summary = format_compute_delta_summary(deltas);
        record(
            ctx.owner_of(node_id),
            ImpactReason {
                category: ImpactCategory::ComputeNode,
                affected_entity_id: node_id.to_string(),
                via_entity_id: node_id.to_string(),
                reason: format!("Node '{node_id}' compute load changed ({summary})"),
            },
        );
        if let Some(fns) = ctx.node_functions.get(node_id) {
            for fn_id in fns {
                if notified_partition_fns.contains(&(node_id.to_string(), fn_id.clone())) {
                    continue;
                }
                record(
                    ctx.owner_of(fn_id),
                    ImpactReason {
                        category: ImpactCategory::ComputeNode,
                        affected_entity_id: fn_id.clone(),
                        via_entity_id: node_id.to_string(),
                        reason: format!(
                            "LogicalFunction '{fn_id}' shares Node '{node_id}' whose compute load changed ({summary})"
                        ),
                    },
                );
            }
        }
    }

    let impacted_teams = reasons_by_team
        .into_iter()
        .map(|(team_id, reasons)| {
            let (team_name, github_team) = lookup_team_meta(&team_info, &team_id);
            ImpactedTeam {
                team_id,
                team_name,
                github_team,
                reasons: reasons.into_iter().collect(),
            }
        })
        .collect();

    ImpactAnalysis {
        direct_changes,
        impacted_teams,
    }
}

fn notify_interface_and_endpoints<F>(
    ctx: &ImpactContext,
    iface_id: &str,
    via_id: &str,
    category: ImpactCategory,
    clause: &str,
    record: &mut F,
) where
    F: FnMut(Option<&str>, ImpactReason),
{
    record(
        ctx.owner_of(iface_id),
        ImpactReason {
            category,
            affected_entity_id: iface_id.to_string(),
            via_entity_id: via_id.to_string(),
            reason: format!("Interface '{iface_id}' {clause}"),
        },
    );
    if let Some(consumers) = ctx.interface_consumers.get(iface_id) {
        for fn_id in consumers {
            record(
                ctx.owner_of(fn_id),
                ImpactReason {
                    category,
                    affected_entity_id: fn_id.clone(),
                    via_entity_id: via_id.to_string(),
                    reason: format!(
                        "LogicalFunction '{fn_id}' consumes Interface '{iface_id}' which {clause}"
                    ),
                },
            );
        }
    }
    if let Some(producers) = ctx.interface_producers.get(iface_id) {
        for fn_id in producers {
            record(
                ctx.owner_of(fn_id),
                ImpactReason {
                    category,
                    affected_entity_id: fn_id.clone(),
                    via_entity_id: via_id.to_string(),
                    reason: format!(
                        "LogicalFunction '{fn_id}' produces Interface '{iface_id}' which {clause}"
                    ),
                },
            );
        }
    }
}

fn collect_team_info(
    base_project: &LoadedProject,
    head_project: &LoadedProject,
) -> BTreeMap<String, TeamInfo> {
    let mut map = BTreeMap::new();
    for s in &base_project.teams {
        map.entry(s.item.id.clone()).or_insert_with(|| TeamInfo {
            name: s.item.name.clone(),
            github_team: s.item.github_team.clone(),
        });
    }
    for s in &head_project.teams {
        map.insert(
            s.item.id.clone(),
            TeamInfo {
                name: s.item.name.clone(),
                github_team: s.item.github_team.clone(),
            },
        );
    }
    map
}

fn lookup_team_meta(
    team_info: &BTreeMap<String, TeamInfo>,
    team_id: &str,
) -> (String, Option<String>) {
    match team_info.get(team_id) {
        Some(info) => (info.name.clone(), info.github_team.clone()),
        None => (team_id.to_string(), None),
    }
}

fn collect_direct_changes(
    entities: &[EntityDiff],
    team_info: &BTreeMap<String, TeamInfo>,
) -> Vec<DirectOwnerChange> {
    let mut by_team: BTreeMap<String, BTreeSet<DirectEntityChange>> = BTreeMap::new();

    for e in entities {
        let entry = DirectEntityChange {
            layer: e.layer,
            kind: e.kind,
            id: e.id.clone(),
            name: e.name.clone(),
            change: e.change,
        };
        let mut owners: BTreeSet<&str> = BTreeSet::new();
        if let Some(o) = e.head_owner.as_deref() {
            owners.insert(o);
        }
        if let Some(o) = e.base_owner.as_deref() {
            owners.insert(o);
        }
        for owner in owners {
            by_team
                .entry(owner.to_string())
                .or_default()
                .insert(entry.clone());
        }
    }

    by_team
        .into_iter()
        .map(|(team_id, changes)| {
            let (team_name, github_team) = lookup_team_meta(team_info, &team_id);
            DirectOwnerChange {
                team_id,
                team_name,
                github_team,
                changes: changes.into_iter().collect(),
            }
        })
        .collect()
}

fn change_verb(change: ChangeKind) -> &'static str {
    match change {
        ChangeKind::Added => "added",
        ChangeKind::Modified => "modified",
        ChangeKind::Removed => "removed",
    }
}

fn format_network_delta_summary(d: &NetworkBudgetDelta) -> String {
    let before = d.before_peak_mbps.unwrap_or(0.0);
    let after = d.after_peak_mbps.unwrap_or(0.0);
    format!(
        "peak {before:.2} -> {after:.2} Mbps ({:+.2} Mbps)",
        d.delta_peak_mbps
    )
}

fn format_power_delta_summary(deltas: &[&PowerBudgetDelta]) -> String {
    deltas
        .iter()
        .map(|d| {
            let before = d.before_power_w.unwrap_or(0.0);
            let after = d.after_power_w.unwrap_or(0.0);
            format!(
                "{}: {before:.2} -> {after:.2} W ({:+.2} W)",
                d.mode, d.delta_power_w
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_compute_delta_summary(deltas: &[&ComputeBudgetDelta]) -> String {
    deltas
        .iter()
        .map(|d| {
            let before = d.before_demand.unwrap_or(0.0);
            let after = d.after_demand.unwrap_or(0.0);
            format!(
                "{}: {before:.2} -> {after:.2} ({:+.2})",
                d.dimension, d.delta_demand
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

struct ImpactContext {
    owners: BTreeMap<String, String>,
    interface_producers: BTreeMap<String, BTreeSet<String>>,
    interface_consumers: BTreeMap<String, BTreeSet<String>>,
    function_interfaces: BTreeMap<String, BTreeSet<String>>,
    function_nodes: BTreeMap<String, BTreeSet<String>>,
    node_functions: BTreeMap<String, BTreeSet<String>>,
    partition_functions: BTreeMap<(String, String), BTreeSet<String>>,
    network_interfaces: BTreeMap<String, BTreeSet<String>>,
    link_interfaces: BTreeMap<String, BTreeSet<String>>,
    channel_downstream_nodes: BTreeMap<String, BTreeSet<String>>,
    rail_downstream_nodes: BTreeMap<String, BTreeSet<String>>,
    alloc_targets: BTreeMap<String, (String, String)>,
    route_interfaces: BTreeMap<String, String>,
}

impl ImpactContext {
    fn build(
        base_project: &LoadedProject,
        base_check: &CheckReport,
        head_project: &LoadedProject,
        head_check: &CheckReport,
    ) -> Self {
        let mut ctx = Self {
            owners: BTreeMap::new(),
            interface_producers: BTreeMap::new(),
            interface_consumers: BTreeMap::new(),
            function_interfaces: BTreeMap::new(),
            function_nodes: BTreeMap::new(),
            node_functions: BTreeMap::new(),
            partition_functions: BTreeMap::new(),
            network_interfaces: BTreeMap::new(),
            link_interfaces: BTreeMap::new(),
            channel_downstream_nodes: BTreeMap::new(),
            rail_downstream_nodes: BTreeMap::new(),
            alloc_targets: BTreeMap::new(),
            route_interfaces: BTreeMap::new(),
        };

        for (id, owner) in &base_check.resolved_owners {
            ctx.owners.insert(id.clone(), owner.clone());
        }
        for (id, owner) in &head_check.resolved_owners {
            ctx.owners.insert(id.clone(), owner.clone());
        }

        ctx.index_project(base_project, base_check);
        ctx.index_project(head_project, head_check);
        ctx
    }

    fn owner_of(&self, entity_id: &str) -> Option<&str> {
        self.owners.get(entity_id).map(String::as_str)
    }

    fn index_project(&mut self, project: &LoadedProject, check: &CheckReport) {
        for s in &project.interfaces {
            self.index_interface(&s.item);
        }

        for s in &project.function_allocations {
            let fn_id = s.item.function.clone();
            let node_id = s.item.node.clone();
            self.alloc_targets
                .insert(s.item.id.clone(), (fn_id.clone(), node_id.clone()));
            self.function_nodes
                .entry(fn_id.clone())
                .or_default()
                .insert(node_id.clone());
            self.node_functions
                .entry(node_id.clone())
                .or_default()
                .insert(fn_id.clone());
            if let Some(part_id) = &s.item.partition {
                self.partition_functions
                    .entry((node_id, part_id.clone()))
                    .or_default()
                    .insert(fn_id);
            }
        }

        for s in &project.interface_routes {
            self.route_interfaces
                .insert(s.item.id.clone(), s.item.interface.clone());
        }

        for (net_id, util) in &check.budgets.network.networks {
            let entry = self.network_interfaces.entry(net_id.clone()).or_default();
            for iface in &util.interfaces {
                entry.insert(iface.clone());
            }
        }
        for (link_id, util) in &check.budgets.network.links {
            let entry = self.link_interfaces.entry(link_id.clone()).or_default();
            for iface in &util.interfaces {
                entry.insert(iface.clone());
            }
        }

        self.index_power_reachability(project);
    }

    fn index_interface(&mut self, iface: &Interface) {
        if let Some(prod) = iface.producer_id() {
            self.interface_producers
                .entry(iface.id.clone())
                .or_default()
                .insert(prod.to_string());
            self.function_interfaces
                .entry(prod.to_string())
                .or_default()
                .insert(iface.id.clone());
        }
        for cons in &iface.consumers {
            self.interface_consumers
                .entry(iface.id.clone())
                .or_default()
                .insert(cons.clone());
            self.function_interfaces
                .entry(cons.clone())
                .or_default()
                .insert(iface.id.clone());
        }
    }

    fn index_power_reachability(&mut self, project: &LoadedProject) {
        let mut channels_by_source: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        let mut targets_by_channel: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        let node_ids: BTreeSet<&str> = project.nodes.iter().map(|n| n.item.id.as_str()).collect();

        for ch in &project.power_channels {
            channels_by_source
                .entry(ch.item.source.as_str())
                .or_default()
                .push(ch.item.id.as_str());
            let targets: Vec<&str> = ch
                .item
                .targets
                .iter()
                .map(String::as_str)
                .filter(|t| node_ids.contains(*t))
                .collect();
            targets_by_channel.insert(ch.item.id.as_str(), targets);
        }

        for ch in &project.power_channels {
            let reachable = collect_downstream_nodes(
                &[ch.item.id.as_str()],
                &targets_by_channel,
                &channels_by_source,
            );
            self.channel_downstream_nodes
                .entry(ch.item.id.clone())
                .or_default()
                .extend(reachable);
        }

        for rail in &project.power_rails {
            let start_channels = channels_by_source
                .get(rail.item.id.as_str())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let reachable =
                collect_downstream_nodes(start_channels, &targets_by_channel, &channels_by_source);
            self.rail_downstream_nodes
                .entry(rail.item.id.clone())
                .or_default()
                .extend(reachable);
        }
    }
}

fn collect_downstream_nodes(
    start_channels: &[&str],
    targets_by_channel: &BTreeMap<&str, Vec<&str>>,
    channels_by_source: &BTreeMap<&str, Vec<&str>>,
) -> BTreeSet<String> {
    let mut visited_channels: BTreeSet<&str> = BTreeSet::new();
    let mut visited_nodes: BTreeSet<String> = BTreeSet::new();
    let mut queue: VecDeque<&str> = VecDeque::new();

    for &ch in start_channels {
        if visited_channels.insert(ch) {
            queue.push_back(ch);
        }
    }

    while let Some(ch_id) = queue.pop_front() {
        if let Some(targets) = targets_by_channel.get(ch_id) {
            for &node_id in targets {
                if visited_nodes.insert(node_id.to_string()) {
                    if let Some(child_channels) = channels_by_source.get(node_id) {
                        for &child_ch in child_channels {
                            if visited_channels.insert(child_ch) {
                                queue.push_back(child_ch);
                            }
                        }
                    }
                }
            }
        }
    }

    visited_nodes
}
