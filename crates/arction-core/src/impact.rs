use crate::problems::CheckReport;
use crate::diff::{
    opt_f64_changed, BudgetDeltas, ChangeKind, CheckedProject, ComputeBudgetDelta,
    ComputeResourceKind, EntityDiff, EntityKind, EntityLayer, NetworkBudgetDelta, PowerBudgetDelta,
    PowerResourceKind, DELTA_EPSILON,
};
use crate::model::{Interface, LoadedProject};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct TeamRef {
    pub team_id: String,
    pub team_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_team: Option<String>,
}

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
    #[serde(flatten)]
    pub team: TeamRef,
    pub changes: Vec<DirectEntityChange>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ImpactCategory {
    LogicalInterface,
    Communication,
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
    #[serde(flatten)]
    pub team: TeamRef,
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
    base: CheckedProject<'_>,
    head: CheckedProject<'_>,
    entities: &[EntityDiff],
    budgets: &BudgetDeltas,
) -> ImpactAnalysis {
    let team_info = collect_team_info(base.project, head.project);
    let direct_changes = collect_direct_changes(entities, &team_info);
    let direct_team_ids: BTreeSet<String> = direct_changes
        .iter()
        .map(|d| d.team.team_id.clone())
        .collect();

    let ctx = ImpactContext::build(base, head);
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

    propagate_entity_changes(&ctx, entities, &mut record);
    propagate_network_deltas(&ctx, &budgets.network, &mut record);
    propagate_power_deltas(&ctx, &budgets.power, &mut record);
    propagate_compute_deltas(&ctx, &budgets.compute, &mut record);
    propagate_reprogramming_deltas(&ctx, &budgets.reprogramming, &mut record);

    let impacted_teams = reasons_by_team
        .into_iter()
        .map(|(team_id, reasons)| ImpactedTeam {
            team: build_team_ref(&team_info, team_id),
            reasons: reasons.into_iter().collect(),
        })
        .collect();

    ImpactAnalysis {
        direct_changes,
        impacted_teams,
    }
}

fn propagate_entity_changes<F>(ctx: &ImpactContext, entities: &[EntityDiff], record: &mut F)
where
    F: FnMut(Option<&str>, ImpactReason),
{
    for entity in entities {
        let verb = entity.change.as_str();
        match entity.kind {
            EntityKind::Interface => {
                notify_interface_participants(
                    ctx,
                    &entity.id,
                    &entity.id,
                    ImpactCategory::LogicalInterface,
                    verb,
                    record,
                );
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
                if let Some(hosts) = ctx.node_parent.get(entity.id.as_str()) {
                    for host_id in hosts {
                        if host_id == &entity.id {
                            continue;
                        }
                        record(
                            ctx.owner_of(host_id),
                            ImpactReason {
                                category: ImpactCategory::ComputeNode,
                                affected_entity_id: host_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Node '{host_id}' hosts {verb} integrated switch Node '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
                if let Some(switches) = ctx.node_integrated_switches.get(entity.id.as_str()) {
                    for switch_id in switches {
                        if switch_id == &entity.id {
                            continue;
                        }
                        record(
                            ctx.owner_of(switch_id),
                            ImpactReason {
                                category: ImpactCategory::ComputeNode,
                                affected_entity_id: switch_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "integrated switch Node '{switch_id}' is hosted inside {verb} Node '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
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
                if node_change_affects_diagnostics(entity) {
                    let aspect = format_diagnostics_aspect(entity);
                    if let Some(testers) = ctx.diag_node_testers.get(entity.id.as_str()) {
                        for tester_id in testers {
                            if tester_id == &entity.id {
                                continue;
                            }
                            record(
                                ctx.owner_of(tester_id),
                                ImpactReason {
                                    category: ImpactCategory::Communication,
                                    affected_entity_id: tester_id.clone(),
                                    via_entity_id: entity.id.clone(),
                                    reason: format!(
                                        "Tester Node '{tester_id}' diagnoses {verb} Node '{}' ({aspect})",
                                        entity.id
                                    ),
                                },
                            );
                        }
                    }
                    if let Some(targets) = ctx.diag_node_downstream_targets.get(entity.id.as_str()) {
                        for target_id in targets {
                            if target_id == &entity.id {
                                continue;
                            }
                            record(
                                ctx.owner_of(target_id),
                                ImpactReason {
                                    category: ImpactCategory::Communication,
                                    affected_entity_id: target_id.clone(),
                                    via_entity_id: entity.id.clone(),
                                    reason: format!(
                                        "Diagnostic target Node '{target_id}' is routed via {verb} Node '{}' ({aspect})",
                                        entity.id
                                    ),
                                },
                            );
                        }
                    }
                    if let Some(routes) = ctx.diag_node_routes.get(entity.id.as_str()) {
                        for route_id in routes {
                            record(
                                ctx.owner_of(route_id),
                                ImpactReason {
                                    category: ImpactCategory::Allocation,
                                    affected_entity_id: route_id.clone(),
                                    via_entity_id: entity.id.clone(),
                                    reason: format!(
                                        "DiagnosticRoute '{route_id}' references {verb} Node '{}' ({aspect})",
                                        entity.id
                                    ),
                                },
                            );
                        }
                    }
                    if node_change_affects_cantp(entity) {
                        if let Some(nets) = ctx.diag_node_can_networks.get(entity.id.as_str()) {
                            for net_id in nets {
                                record(
                                    ctx.owner_of(net_id),
                                    ImpactReason {
                                        category: ImpactCategory::Communication,
                                        affected_entity_id: net_id.clone(),
                                        via_entity_id: entity.id.clone(),
                                        reason: format!(
                                            "Network '{net_id}' carries derived UDS CAN-TP IDs for {verb} Node '{}' ({aspect})",
                                            entity.id
                                        ),
                                    },
                                );
                            }
                        }
                    }
                }
                if node_change_affects_links(entity) {
                    if let Some(links) = ctx.node_attached_links.get(entity.id.as_str()) {
                        for link_id in links {
                            record(
                                ctx.owner_of(link_id),
                                ImpactReason {
                                    category: ImpactCategory::NetworkBudget,
                                    affected_entity_id: link_id.clone(),
                                    via_entity_id: entity.id.clone(),
                                    reason: format!(
                                        "Link '{link_id}' is attached to {verb} Node '{}'",
                                        entity.id
                                    ),
                                },
                            );
                        }
                    }
                }
                if let Some(channels) = ctx.node_downstream_channels.get(entity.id.as_str()) {
                    for ch_id in channels {
                        record(
                            ctx.owner_of(ch_id),
                            ImpactReason {
                                category: ImpactCategory::PowerTopology,
                                affected_entity_id: ch_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "PowerChannel '{ch_id}' is supplied by {verb} Node '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
                if let Some(nodes) = ctx.node_downstream_nodes.get(entity.id.as_str()) {
                    for node_id in nodes {
                        if node_id == &entity.id {
                            continue;
                        }
                        record(
                            ctx.owner_of(node_id),
                            ImpactReason {
                                category: ImpactCategory::PowerTopology,
                                affected_entity_id: node_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Node '{node_id}' is supplied by {verb} Node '{}'",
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
                        notify_interface_and_functions(
                            ctx,
                            iface_id,
                            &entity.id,
                            ImpactCategory::NetworkBudget,
                            &format!("traverses {verb} Network '{}'", entity.id),
                            record,
                        );
                    }
                }
                if let Some(routes) = ctx.diag_network_routes.get(entity.id.as_str()) {
                    notify_diagnostic_routes_on_transport(
                        ctx,
                        routes,
                        &entity.id,
                        &format!("{verb} Network '{}'", entity.id),
                        record,
                    );
                }
            }
            EntityKind::Link => {
                if let Some(ifaces) = ctx.link_interfaces.get(entity.id.as_str()) {
                    for iface_id in ifaces {
                        notify_interface_and_functions(
                            ctx,
                            iface_id,
                            &entity.id,
                            ImpactCategory::NetworkBudget,
                            &format!("traverses {verb} Link '{}'", entity.id),
                            record,
                        );
                    }
                }
                if let Some(routes) = ctx.diag_link_routes.get(entity.id.as_str()) {
                    notify_diagnostic_routes_on_transport(
                        ctx,
                        routes,
                        &entity.id,
                        &format!("{verb} Link '{}'", entity.id),
                        record,
                    );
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
                if let Some(channels) = ctx.channel_downstream_channels.get(entity.id.as_str()) {
                    for ch_id in channels {
                        record(
                            ctx.owner_of(ch_id),
                            ImpactReason {
                                category: ImpactCategory::PowerTopology,
                                affected_entity_id: ch_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "PowerChannel '{ch_id}' cascades from {verb} PowerChannel '{}'",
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
                if let Some(channels) = ctx.rail_downstream_channels.get(entity.id.as_str()) {
                    for ch_id in channels {
                        record(
                            ctx.owner_of(ch_id),
                            ImpactReason {
                                category: ImpactCategory::PowerTopology,
                                affected_entity_id: ch_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "PowerChannel '{ch_id}' is supplied by {verb} PowerRail '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
            }
            EntityKind::FunctionAllocation => {
                if let Some(targets) = ctx.alloc_targets.get(entity.id.as_str()) {
                    for (fn_id, node_id) in targets {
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
            }
            EntityKind::InterfaceRoute => {
                if let Some(ifaces) = ctx.route_interfaces.get(entity.id.as_str()) {
                    for iface_id in ifaces {
                        notify_interface_and_functions(
                            ctx,
                            iface_id,
                            &entity.id,
                            ImpactCategory::Allocation,
                            &format!("has {verb} InterfaceRoute '{}'", entity.id),
                            record,
                        );
                    }
                }
            }
            EntityKind::Pdu => {
                let clause = format_communication_clause(entity, "carried by");
                if let Some(ifaces) = ctx.pdu_interfaces.get(entity.id.as_str()) {
                    for iface_id in ifaces {
                        notify_interface_and_functions(
                            ctx,
                            iface_id,
                            &entity.id,
                            ImpactCategory::Communication,
                            &clause,
                            record,
                        );
                    }
                }
            }
            EntityKind::Frame => {
                let clause = format_communication_clause(entity, "carried by");
                if let Some(pdus) = ctx.frame_pdus.get(entity.id.as_str()) {
                    for pdu_id in pdus {
                        record(
                            ctx.owner_of(pdu_id),
                            ImpactReason {
                                category: ImpactCategory::Communication,
                                affected_entity_id: pdu_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!("PDU '{pdu_id}' {clause}"),
                            },
                        );
                    }
                    notify_interfaces_for_pdus(
                        ctx,
                        pdus.iter().map(String::as_str),
                        &entity.id,
                        &clause,
                        record,
                    );
                }
            }
            EntityKind::ScheduleTable => {
                let clause = format_communication_clause(entity, "scheduled by");
                if let Some(frames) = ctx.schedule_frames.get(entity.id.as_str()) {
                    let pdu_ids = frames
                        .iter()
                        .filter_map(|frame_id| ctx.frame_pdus.get(frame_id.as_str()))
                        .flat_map(|pdus| pdus.iter().map(String::as_str));
                    notify_interfaces_for_pdus(ctx, pdu_ids, &entity.id, &clause, record);
                }
            }
            EntityKind::SocketConnection => {
                let clause = format_communication_clause(entity, "carried by");
                if let Some(pdus) = ctx.socket_pdus.get(entity.id.as_str()) {
                    notify_interfaces_for_pdus(
                        ctx,
                        pdus.iter().map(String::as_str),
                        &entity.id,
                        &clause,
                        record,
                    );
                }
            }
            EntityKind::ServiceBinding => {
                let clause = format_communication_clause(entity, "bound by");
                if let Some(ifaces) = ctx.service_binding_interfaces.get(entity.id.as_str()) {
                    for iface_id in ifaces {
                        notify_interface_and_functions(
                            ctx,
                            iface_id,
                            &entity.id,
                            ImpactCategory::Communication,
                            &clause,
                            record,
                        );
                    }
                }
            }
            EntityKind::DiagnosticRoute => {
                if let Some(endpoints) = ctx.diag_route_endpoints.get(entity.id.as_str()) {
                    for (tester_id, target_id) in endpoints {
                        record(
                            ctx.owner_of(tester_id),
                            ImpactReason {
                                category: ImpactCategory::Allocation,
                                affected_entity_id: tester_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Tester Node '{tester_id}' has {verb} DiagnosticRoute '{}' to target Node '{target_id}'",
                                    entity.id
                                ),
                            },
                        );
                        record(
                            ctx.owner_of(target_id),
                            ImpactReason {
                                category: ImpactCategory::Allocation,
                                affected_entity_id: target_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Diagnostic target Node '{target_id}' has {verb} DiagnosticRoute '{}' from Tester Node '{tester_id}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
                if let Some(hops) = ctx.diag_route_hops.get(entity.id.as_str()) {
                    for hop_id in hops {
                        record(
                            ctx.owner_of(hop_id),
                            ImpactReason {
                                category: ImpactCategory::Allocation,
                                affected_entity_id: hop_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Element '{hop_id}' is traversed by {verb} DiagnosticRoute '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
                if let Some(nodes) = ctx.diag_route_traversed_nodes.get(entity.id.as_str()) {
                    for node_id in nodes {
                        record(
                            ctx.owner_of(node_id),
                            ImpactReason {
                                category: ImpactCategory::Allocation,
                                affected_entity_id: node_id.clone(),
                                via_entity_id: entity.id.clone(),
                                reason: format!(
                                    "Intermediate Node '{node_id}' is traversed by {verb} DiagnosticRoute '{}'",
                                    entity.id
                                ),
                            },
                        );
                    }
                }
            }
            EntityKind::Team | EntityKind::Domain => {}
        }
    }
}

fn notify_diagnostic_routes_on_transport<F>(
    ctx: &ImpactContext,
    routes: &BTreeSet<(String, String, Option<String>)>,
    via_entity_id: &str,
    transport_desc: &str,
    record: &mut F,
) where
    F: FnMut(Option<&str>, ImpactReason),
{
    for (tester_id, target_id, route_id) in routes {
        record(
            ctx.owner_of(target_id),
            ImpactReason {
                category: ImpactCategory::Communication,
                affected_entity_id: target_id.clone(),
                via_entity_id: via_entity_id.to_string(),
                reason: format!(
                    "Diagnostic target Node '{target_id}' path from Tester '{tester_id}' traverses {transport_desc}"
                ),
            },
        );
        record(
            ctx.owner_of(tester_id),
            ImpactReason {
                category: ImpactCategory::Communication,
                affected_entity_id: tester_id.clone(),
                via_entity_id: via_entity_id.to_string(),
                reason: format!(
                    "Tester Node '{tester_id}' diagnostic path to '{target_id}' traverses {transport_desc}"
                ),
            },
        );
        if let Some(rid) = route_id {
            record(
                ctx.owner_of(rid),
                ImpactReason {
                    category: ImpactCategory::Allocation,
                    affected_entity_id: rid.clone(),
                    via_entity_id: via_entity_id.to_string(),
                    reason: format!("DiagnosticRoute '{rid}' traverses {transport_desc}"),
                },
            );
        }
    }
}

fn notify_interfaces_for_pdus<'a, F>(
    ctx: &ImpactContext,
    pdu_ids: impl IntoIterator<Item = &'a str>,
    via_entity_id: &str,
    clause: &str,
    record: &mut F,
) where
    F: FnMut(Option<&str>, ImpactReason),
{
    let mut seen_ifaces = BTreeSet::new();
    for pdu_id in pdu_ids {
        if let Some(ifaces) = ctx.pdu_interfaces.get(pdu_id) {
            for iface_id in ifaces {
                if seen_ifaces.insert(iface_id.as_str()) {
                    notify_interface_and_functions(
                        ctx,
                        iface_id,
                        via_entity_id,
                        ImpactCategory::Communication,
                        clause,
                        record,
                    );
                }
            }
        }
    }
}

fn classify_communication_aspect(kind: EntityKind, field: &str) -> Option<&'static str> {
    match kind {
        EntityKind::Pdu => {
            if field.starts_with("mappings") && field.ends_with(".start_bit") {
                Some("SignalMapping bit offset")
            } else if field.starts_with("mappings") && field.ends_with(".byte_order") {
                Some("SignalMapping byte order")
            } else if field.starts_with("mappings") {
                Some("SignalMapping")
            } else if matches!(field, "length_bytes" | "max_length_bytes" | "length_kind")
                || field.starts_with("e2e")
                || field.starts_with("secoc")
            {
                Some("PDU layout")
            } else {
                None
            }
        }
        EntityKind::Frame => {
            if matches!(field, "can_id" | "frame_id" | "id_format") {
                Some("Frame ID")
            } else if matches!(field, "cycle_ms" | "send_type") {
                Some("Frame timing")
            } else {
                Some("Frame configuration")
            }
        }
        EntityKind::ScheduleTable => {
            if field == "slots" || field.starts_with("slots") {
                Some("ScheduleTable slots")
            } else {
                None
            }
        }
        EntityKind::SocketConnection => {
            if field == "vlan_id" {
                Some("VLAN")
            } else if field.starts_with("provider") || field.starts_with("consumers") {
                Some("endpoint")
            } else if field == "protocol"
                || field == "priority"
                || field == "network"
                || field.starts_with("tcp")
            {
                Some("transport")
            } else if field == "pdus" {
                Some("carried PDUs")
            } else {
                None
            }
        }
        EntityKind::ServiceBinding => {
            let someip_member_tail = field
                .strip_prefix("someip.methods")
                .or_else(|| field.strip_prefix("someip.events"))
                .or_else(|| field.strip_prefix("someip.fields"))
                .or_else(|| field.strip_prefix("someip.eventgroups"));
            if matches!(
                field,
                "someip.service_id" | "someip.instance_id" | "dds.domain_id"
            ) || field.ends_with(".id")
                || field.ends_with(".method_id")
                || field.ends_with(".event_id")
                || field.ends_with(".eventgroup_id")
                || field.ends_with(".events")
                || someip_member_tail.is_some_and(|rest| !rest.contains('.'))
            {
                Some("ID")
            } else if matches!(field, "someip.major_version" | "someip.minor_version")
                || field.ends_with(".major_version")
                || field.ends_with(".minor_version")
            {
                Some("version")
            } else if field.contains(".qos.")
                || field.ends_with(".qos")
                || field.contains(".readers")
            {
                Some("QoS")
            } else if field.starts_with("provider")
                || field.starts_with("consumers")
                || field.ends_with(".multicast_ip")
                || field.ends_with(".multicast_port")
                || field.ends_with(".l4_port")
            {
                Some("endpoint")
            } else if field.ends_with(".avg_mbps") || field.ends_with(".peak_mbps") {
                Some("bandwidth")
            } else if someip_member_tail.is_some() {
                Some("member configuration")
            } else if field == "vlan_id" {
                Some("VLAN")
            } else if field.starts_with("dds.topics") {
                Some("DDS topic")
            } else {
                Some("configuration")
            }
        }
        _ => None,
    }
}

fn format_communication_clause(entity: &EntityDiff, relation: &str) -> String {
    let kind_label = entity.kind.display_name();
    let verb = entity.change.as_str();
    if entity.change != ChangeKind::Modified || entity.field_changes.is_empty() {
        return format!("is {relation} {verb} {kind_label} '{}'", entity.id);
    }

    let mut aspects: Vec<&'static str> = Vec::new();
    for fc in &entity.field_changes {
        if let Some(label) = classify_communication_aspect(entity.kind, fc.field.as_str()) {
            if !aspects.contains(&label) {
                aspects.push(label);
            }
        }
    }

    let summary_label = if aspects.is_empty() {
        "configuration changed".to_string()
    } else {
        format!("{} changed", aspects.join("/"))
    };

    let details: Vec<String> = entity
        .field_changes
        .iter()
        .take(4)
        .map(|fc| {
            format!(
                "{}: {} -> {}",
                fc.field,
                format_impact_value(&fc.field, &fc.before),
                format_impact_value(&fc.field, &fc.after)
            )
        })
        .collect();
    let suffix = if entity.field_changes.len() > 4 {
        format!("; +{} more", entity.field_changes.len() - 4)
    } else {
        String::new()
    };

    format!(
        "is {relation} {kind_label} '{}' whose {summary_label} ({}{suffix})",
        entity.id,
        details.join("; ")
    )
}

fn format_impact_value(field: &str, v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::Null => "none".to_string(),
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Bool(b) => b.to_string(),
        serde_json::Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                if matches!(
                    field,
                    "can_id" | "frame_id" | "someip.service_id" | "someip.instance_id"
                ) {
                    return format!("0x{u:X} ({u})");
                }
            }
            n.to_string()
        }
        _ => {
            let s = serde_json::to_string(v).unwrap_or_else(|_| "...".to_string());
            if s.chars().count() > 48 {
                let prefix: String = s.chars().take(45).collect();
                format!("{prefix}...")
            } else {
                s
            }
        }
    }
}

fn node_change_affects_links(entity: &EntityDiff) -> bool {
    if entity.change != ChangeKind::Modified {
        return true;
    }
    entity.field_changes.iter().any(|fc| {
        let f = fc.field.as_str();
        !(f == "power_draw"
            || f.starts_with("power_draw.")
            || f == "compute_capacity"
            || f.starts_with("compute_capacity.")
            || f == "partitions"
            || f.starts_with("partitions["))
    })
}

fn propagate_network_deltas<F>(ctx: &ImpactContext, deltas: &[NetworkBudgetDelta], record: &mut F)
where
    F: FnMut(Option<&str>, ImpactReason),
{
    for delta in deltas {
        let kind_label = delta.kind.display_name();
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
            crate::diff::NetworkResourceKind::Network => {
                ctx.network_interfaces.get(delta.id.as_str())
            }
            crate::diff::NetworkResourceKind::Link => ctx.link_interfaces.get(delta.id.as_str()),
        };
        if let Some(ifaces) = ifaces {
            for iface_id in ifaces {
                notify_interface_and_functions(
                    ctx,
                    iface_id,
                    &delta.id,
                    ImpactCategory::NetworkBudget,
                    &format!(
                        "traverses {kind_label} '{}' whose bandwidth changed ({summary})",
                        delta.id
                    ),
                    record,
                );
            }
        }
    }
}

fn propagate_power_deltas<F>(ctx: &ImpactContext, deltas: &[PowerBudgetDelta], record: &mut F)
where
    F: FnMut(Option<&str>, ImpactReason),
{
    let mut power_by_res: BTreeMap<(PowerResourceKind, &str), Vec<&PowerBudgetDelta>> =
        BTreeMap::new();
    for delta in deltas {
        power_by_res
            .entry((delta.kind, delta.id.as_str()))
            .or_default()
            .push(delta);
    }

    for ((kind, res_id), mode_deltas) in power_by_res {
        let kind_label = kind.display_name();
        let summary = format_power_delta_summary(&mode_deltas);

        record(
            ctx.owner_of(res_id),
            ImpactReason {
                category: ImpactCategory::PowerTopology,
                affected_entity_id: res_id.to_string(),
                via_entity_id: res_id.to_string(),
                reason: format!("{kind_label} '{res_id}' power budget changed ({summary})"),
            },
        );

        let downstream_nodes = match kind {
            PowerResourceKind::PowerRail => ctx.rail_downstream_nodes.get(res_id),
            PowerResourceKind::PowerChannel => ctx.channel_downstream_nodes.get(res_id),
        };
        if let Some(nodes) = downstream_nodes {
            for node_id in nodes {
                record(
                    ctx.owner_of(node_id),
                    ImpactReason {
                        category: ImpactCategory::PowerTopology,
                        affected_entity_id: node_id.clone(),
                        via_entity_id: res_id.to_string(),
                        reason: format!(
                            "Node '{node_id}' shares {kind_label} '{res_id}' whose power budget changed ({summary})"
                        ),
                    },
                );
            }
        }

        let downstream_channels = match kind {
            PowerResourceKind::PowerRail => ctx.rail_downstream_channels.get(res_id),
            PowerResourceKind::PowerChannel => ctx.channel_downstream_channels.get(res_id),
        };
        if let Some(channels) = downstream_channels {
            for ch_id in channels {
                record(
                    ctx.owner_of(ch_id),
                    ImpactReason {
                        category: ImpactCategory::PowerTopology,
                        affected_entity_id: ch_id.clone(),
                        via_entity_id: res_id.to_string(),
                        reason: format!(
                            "PowerChannel '{ch_id}' cascades from {kind_label} '{res_id}' whose power budget changed ({summary})"
                        ),
                    },
                );
            }
        }
    }
}

fn propagate_compute_deltas<F>(ctx: &ImpactContext, deltas: &[ComputeBudgetDelta], record: &mut F)
where
    F: FnMut(Option<&str>, ImpactReason),
{
    let mut compute_by_target: BTreeMap<
        (ComputeResourceKind, &str, Option<&str>),
        Vec<&ComputeBudgetDelta>,
    > = BTreeMap::new();
    for delta in deltas {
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
    for (&(kind, node_id, part_id), dim_deltas) in &compute_by_target {
        if kind != ComputeResourceKind::ComputePartition {
            continue;
        }
        let Some(part_id) = part_id else {
            continue;
        };
        let summary = format_compute_delta_summary(dim_deltas);
        record(
            ctx.owner_of(node_id),
            ImpactReason {
                category: ImpactCategory::ComputeNode,
                affected_entity_id: node_id.to_string(),
                via_entity_id: format!("{node_id}/{part_id}"),
                reason: format!(
                    "ComputePartition '{part_id}' on Node '{node_id}' compute budget changed ({summary})"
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
                            "LogicalFunction '{fn_id}' shares Node '{node_id}' (ComputePartition '{part_id}') whose compute budget changed ({summary})"
                        ),
                    },
                );
            }
        }
    }

    for (&(kind, node_id, _), dim_deltas) in &compute_by_target {
        if kind != ComputeResourceKind::Node {
            continue;
        }
        let summary = format_compute_delta_summary(dim_deltas);
        record(
            ctx.owner_of(node_id),
            ImpactReason {
                category: ImpactCategory::ComputeNode,
                affected_entity_id: node_id.to_string(),
                via_entity_id: node_id.to_string(),
                reason: format!("Node '{node_id}' compute budget changed ({summary})"),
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
                            "LogicalFunction '{fn_id}' shares Node '{node_id}' whose compute budget changed ({summary})"
                        ),
                    },
                );
            }
        }
    }
}

fn notify_interface_participants<F>(
    ctx: &ImpactContext,
    iface_id: &str,
    via_id: &str,
    category: ImpactCategory,
    verb: &str,
    record: &mut F,
) where
    F: FnMut(Option<&str>, ImpactReason),
{
    if let Some(producers) = ctx.interface_producers.get(iface_id) {
        for fn_id in producers {
            record(
                ctx.owner_of(fn_id),
                ImpactReason {
                    category,
                    affected_entity_id: fn_id.clone(),
                    via_entity_id: via_id.to_string(),
                    reason: format!(
                        "LogicalFunction '{fn_id}' produces {verb} Interface '{iface_id}'"
                    ),
                },
            );
        }
    }
    if let Some(consumers) = ctx.interface_consumers.get(iface_id) {
        for fn_id in consumers {
            record(
                ctx.owner_of(fn_id),
                ImpactReason {
                    category,
                    affected_entity_id: fn_id.clone(),
                    via_entity_id: via_id.to_string(),
                    reason: format!(
                        "LogicalFunction '{fn_id}' consumes {verb} Interface '{iface_id}'"
                    ),
                },
            );
        }
    }
}

fn notify_interface_and_functions<F>(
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

fn build_team_ref(team_info: &BTreeMap<String, TeamInfo>, team_id: String) -> TeamRef {
    match team_info.get(&team_id) {
        Some(info) => TeamRef {
            team_id,
            team_name: info.name.clone(),
            github_team: info.github_team.clone(),
        },
        None => TeamRef {
            team_name: team_id.clone(),
            team_id,
            github_team: None,
        },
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
        .map(|(team_id, changes)| DirectOwnerChange {
            team: build_team_ref(team_info, team_id),
            changes: changes.into_iter().collect(),
        })
        .collect()
}

fn format_opt_limit(v: Option<f64>, decimals: usize, unit: &str) -> String {
    match v {
        Some(n) => format!("{n:.decimals$}{unit}"),
        None => "unbounded".to_string(),
    }
}

fn format_network_delta_summary(d: &NetworkBudgetDelta) -> String {
    let mut parts = Vec::new();
    let unit = crate::bandwidth::BandwidthUnit::for_capacity(
        d.after_max_bandwidth_mbps.or(d.before_max_bandwidth_mbps),
    );
    let peak = || {
        format!(
            "peak {}",
            unit.delta(d.before_peak_mbps, d.after_peak_mbps, d.delta_peak_mbps)
        )
    };
    if d.delta_peak_mbps.abs() > DELTA_EPSILON
        || d.before_peak_mbps.is_none()
        || d.after_peak_mbps.is_none()
    {
        parts.push(peak());
    } else if d.delta_avg_mbps.abs() > DELTA_EPSILON {
        parts.push(format!(
            "avg {}",
            unit.delta(d.before_avg_mbps, d.after_avg_mbps, d.delta_avg_mbps)
        ));
    }
    if opt_f64_changed(d.before_max_bandwidth_mbps, d.after_max_bandwidth_mbps) {
        let limit = |v: Option<f64>| {
            v.map(|x| unit.measurement(x))
                .unwrap_or_else(|| "unbounded".into())
        };
        parts.push(format!(
            "max bandwidth {} -> {}",
            limit(d.before_max_bandwidth_mbps),
            limit(d.after_max_bandwidth_mbps)
        ));
    }

    if parts.is_empty() && (!d.added_interfaces.is_empty() || !d.removed_interfaces.is_empty()) {
        let mut iface_parts = Vec::new();
        if !d.added_interfaces.is_empty() {
            iface_parts.push(format!("added {}", d.added_interfaces.join(", ")));
        }
        if !d.removed_interfaces.is_empty() {
            iface_parts.push(format!("removed {}", d.removed_interfaces.join(", ")));
        }
        parts.push(format!("routed interfaces {}", iface_parts.join("; ")));
    }

    if parts.is_empty() {
        parts.push(peak());
    }

    parts.join(", ")
}

fn format_power_delta_summary(deltas: &[&PowerBudgetDelta]) -> String {
    deltas
        .iter()
        .map(|d| {
            let mut mode_parts = Vec::new();
            let power_changed = d.delta_power_w.abs() > DELTA_EPSILON
                || d.before_power_w.is_none()
                || d.after_power_w.is_none();
            let current_changed = d
                .delta_current_a
                .map(|v| v.abs() > DELTA_EPSILON)
                .unwrap_or(false)
                || (d.before_current_a.is_none() != d.after_current_a.is_none());

            if power_changed && d.delta_power_w.abs() >= 0.005 {
                let before = d.before_power_w.unwrap_or(0.0);
                let after = d.after_power_w.unwrap_or(0.0);
                mode_parts.push(format!(
                    "{before:.2} -> {after:.2} W ({:+.2} W)",
                    d.delta_power_w
                ));
            } else if current_changed {
                let before = d
                    .before_current_a
                    .map(crate::power_budget::format_current)
                    .unwrap_or_else(|| "none".to_string());
                let after = d
                    .after_current_a
                    .map(crate::power_budget::format_current)
                    .unwrap_or_else(|| "none".to_string());
                let delta_suffix = d
                    .delta_current_a
                    .map(|v| {
                        let sign = if v >= 0.0 { "+" } else { "" };
                        format!(" ({sign}{})", crate::power_budget::format_current(v))
                    })
                    .unwrap_or_default();
                mode_parts.push(format!("{before} -> {after}{delta_suffix}"));
            } else if power_changed {
                let before = d.before_power_w.unwrap_or(0.0);
                let after = d.after_power_w.unwrap_or(0.0);
                mode_parts.push(format!(
                    "{before:.2} -> {after:.2} W ({:+.2} W)",
                    d.delta_power_w
                ));
            }

            if opt_f64_changed(d.before_max_power_w, d.after_max_power_w) {
                mode_parts.push(format!(
                    "max power {} -> {}",
                    format_opt_limit(d.before_max_power_w, 2, " W"),
                    format_opt_limit(d.after_max_power_w, 2, " W"),
                ));
            }
            if opt_f64_changed(d.before_max_current_a, d.after_max_current_a) {
                mode_parts.push(format!(
                    "max current {} -> {}",
                    format_opt_limit(d.before_max_current_a, 2, " A"),
                    format_opt_limit(d.after_max_current_a, 2, " A"),
                ));
            }

            if mode_parts.is_empty() {
                let before = d.before_power_w.unwrap_or(0.0);
                let after = d.after_power_w.unwrap_or(0.0);
                mode_parts.push(format!("{before:.2} -> {after:.2} W"));
            }

            format!("{}: {}", d.mode, mode_parts.join("; "))
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_compute_delta_summary(deltas: &[&ComputeBudgetDelta]) -> String {
    deltas
        .iter()
        .map(|d| {
            let mut dim_parts = Vec::new();
            if d.delta_demand.abs() > DELTA_EPSILON
                || d.before_demand.is_none()
                || d.after_demand.is_none()
            {
                let before = d.before_demand.unwrap_or(0.0);
                let after = d.after_demand.unwrap_or(0.0);
                dim_parts.push(format!(
                    "{before:.2} -> {after:.2} ({:+.2})",
                    d.delta_demand
                ));
            }
            if opt_f64_changed(d.before_capacity, d.after_capacity) {
                dim_parts.push(format!(
                    "capacity {} -> {}",
                    format_opt_limit(d.before_capacity, 2, ""),
                    format_opt_limit(d.after_capacity, 2, ""),
                ));
            }
            if dim_parts.is_empty() {
                let before = d.before_demand.unwrap_or(0.0);
                let after = d.after_demand.unwrap_or(0.0);
                dim_parts.push(format!("{before:.2} -> {after:.2}"));
            }
            format!("{}: {}", d.dimension, dim_parts.join("; "))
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
    node_parent: BTreeMap<String, BTreeSet<String>>,
    node_integrated_switches: BTreeMap<String, BTreeSet<String>>,
    partition_functions: BTreeMap<(String, String), BTreeSet<String>>,
    node_attached_links: BTreeMap<String, BTreeSet<String>>,
    network_interfaces: BTreeMap<String, BTreeSet<String>>,
    link_interfaces: BTreeMap<String, BTreeSet<String>>,
    pdu_interfaces: BTreeMap<String, BTreeSet<String>>,
    frame_pdus: BTreeMap<String, BTreeSet<String>>,
    schedule_frames: BTreeMap<String, BTreeSet<String>>,
    socket_pdus: BTreeMap<String, BTreeSet<String>>,
    service_binding_interfaces: BTreeMap<String, BTreeSet<String>>,
    channel_downstream_nodes: BTreeMap<String, BTreeSet<String>>,
    channel_downstream_channels: BTreeMap<String, BTreeSet<String>>,
    rail_downstream_nodes: BTreeMap<String, BTreeSet<String>>,
    rail_downstream_channels: BTreeMap<String, BTreeSet<String>>,
    node_downstream_nodes: BTreeMap<String, BTreeSet<String>>,
    node_downstream_channels: BTreeMap<String, BTreeSet<String>>,
    alloc_targets: BTreeMap<String, BTreeSet<(String, String)>>,
    route_interfaces: BTreeMap<String, BTreeSet<String>>,
    diag_node_testers: BTreeMap<String, BTreeSet<String>>,
    diag_node_downstream_targets: BTreeMap<String, BTreeSet<String>>,
    diag_node_can_networks: BTreeMap<String, BTreeSet<String>>,
    diag_node_routes: BTreeMap<String, BTreeSet<String>>,
    diag_route_endpoints: BTreeMap<String, BTreeSet<(String, String)>>,
    diag_route_hops: BTreeMap<String, BTreeSet<String>>,
    diag_link_routes: BTreeMap<String, BTreeSet<(String, String, Option<String>)>>,
    diag_network_routes: BTreeMap<String, BTreeSet<(String, String, Option<String>)>>,
    diag_route_traversed_nodes: BTreeMap<String, BTreeSet<String>>,
}

impl ImpactContext {
    fn build(base: CheckedProject<'_>, head: CheckedProject<'_>) -> Self {
        let mut ctx = Self {
            owners: BTreeMap::new(),
            interface_producers: BTreeMap::new(),
            interface_consumers: BTreeMap::new(),
            function_interfaces: BTreeMap::new(),
            function_nodes: BTreeMap::new(),
            node_functions: BTreeMap::new(),
            node_parent: BTreeMap::new(),
            node_integrated_switches: BTreeMap::new(),
            partition_functions: BTreeMap::new(),
            node_attached_links: BTreeMap::new(),
            network_interfaces: BTreeMap::new(),
            link_interfaces: BTreeMap::new(),
            pdu_interfaces: BTreeMap::new(),
            frame_pdus: BTreeMap::new(),
            schedule_frames: BTreeMap::new(),
            socket_pdus: BTreeMap::new(),
            service_binding_interfaces: BTreeMap::new(),
            channel_downstream_nodes: BTreeMap::new(),
            channel_downstream_channels: BTreeMap::new(),
            rail_downstream_nodes: BTreeMap::new(),
            rail_downstream_channels: BTreeMap::new(),
            node_downstream_nodes: BTreeMap::new(),
            node_downstream_channels: BTreeMap::new(),
            alloc_targets: BTreeMap::new(),
            route_interfaces: BTreeMap::new(),
            diag_node_testers: BTreeMap::new(),
            diag_node_downstream_targets: BTreeMap::new(),
            diag_node_can_networks: BTreeMap::new(),
            diag_node_routes: BTreeMap::new(),
            diag_route_endpoints: BTreeMap::new(),
            diag_route_hops: BTreeMap::new(),
            diag_link_routes: BTreeMap::new(),
            diag_network_routes: BTreeMap::new(),
            diag_route_traversed_nodes: BTreeMap::new(),
        };

        for (id, owner) in &base.check.resolved_owners {
            ctx.owners.insert(id.clone(), owner.clone());
        }
        for (id, owner) in &head.check.resolved_owners {
            ctx.owners.insert(id.clone(), owner.clone());
        }

        ctx.index_project(base.project, base.check);
        ctx.index_project(head.project, head.check);
        ctx
    }

    fn owner_of(&self, entity_id: &str) -> Option<&str> {
        self.owners.get(entity_id).map(String::as_str)
    }

    fn index_project(&mut self, project: &LoadedProject, check: &CheckReport) {
        for s in &project.interfaces {
            self.index_interface(&s.item);
        }

        for s in &project.nodes {
            if let Some(parent_id) = s.item.parent_node.as_deref() {
                self.node_parent
                    .entry(s.item.id.clone())
                    .or_default()
                    .insert(parent_id.to_string());
                self.node_integrated_switches
                    .entry(parent_id.to_string())
                    .or_default()
                    .insert(s.item.id.clone());
            }
        }

        for s in &project.links {
            self.node_attached_links
                .entry(s.item.from_node.clone())
                .or_default()
                .insert(s.item.id.clone());
            if let Some(to_node) = &s.item.to_node {
                self.node_attached_links
                    .entry(to_node.clone())
                    .or_default()
                    .insert(s.item.id.clone());
            }
        }

        for s in &project.function_allocations {
            let fn_id = s.item.function.clone();
            let node_id = s.item.node.clone();
            self.alloc_targets
                .entry(s.item.id.clone())
                .or_default()
                .insert((fn_id.clone(), node_id.clone()));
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
                .entry(s.item.id.clone())
                .or_default()
                .insert(s.item.interface.clone());
        }

        for s in &project.diagnostic_routes {
            self.diag_route_endpoints
                .entry(s.item.id.clone())
                .or_default()
                .insert((s.item.tester.clone(), s.item.target.clone()));
            self.diag_node_routes
                .entry(s.item.tester.clone())
                .or_default()
                .insert(s.item.id.clone());
            self.diag_node_routes
                .entry(s.item.target.clone())
                .or_default()
                .insert(s.item.id.clone());
            let hop_entry = self.diag_route_hops.entry(s.item.id.clone()).or_default();
            for hop in &s.item.path {
                hop_entry.insert(hop.clone());
            }
        }

        let diag_eval = crate::diagnostics::evaluate_diagnostics(project);
        for route in &diag_eval.routes {
            let route_key = (
                route.tester.clone(),
                route.target.clone(),
                route.route_id.clone(),
            );
            for link_id in &route.traversed_links {
                self.diag_link_routes
                    .entry(link_id.clone())
                    .or_default()
                    .insert(route_key.clone());
            }
            for net_id in &route.traversed_networks {
                self.diag_network_routes
                    .entry(net_id.clone())
                    .or_default()
                    .insert(route_key.clone());
            }
            for node_id in &route.traversed_nodes {
                if node_id != &route.tester {
                    self.diag_node_testers
                        .entry(node_id.clone())
                        .or_default()
                        .insert(route.tester.clone());
                }
                if node_id != &route.target {
                    self.diag_node_downstream_targets
                        .entry(node_id.clone())
                        .or_default()
                        .insert(route.target.clone());
                }
                if node_id != &route.tester && node_id != &route.target {
                    if let Some(route_id) = &route.route_id {
                        self.diag_route_traversed_nodes
                            .entry(route_id.clone())
                            .or_default()
                            .insert(node_id.clone());
                    }
                }
            }
        }
        for row in &diag_eval.derived_can_rows {
            self.diag_node_can_networks
                .entry(row.node_id.clone())
                .or_default()
                .insert(row.network_id.clone());
        }

        let signals = project.signal_index();
        for p in &project.pdus {
            let entry = self.pdu_interfaces.entry(p.item.id.clone()).or_default();
            for signal in signals.pdu_interfaces(&p.item) {
                entry.insert(signal.id.clone());
            }
        }
        for f in &project.frames {
            self.frame_pdus
                .entry(f.item.id.clone())
                .or_default()
                .insert(f.item.pdu.clone());
        }
        for t in &project.schedule_tables {
            let entry = self.schedule_frames.entry(t.item.id.clone()).or_default();
            for slot in &t.item.slots {
                entry.insert(slot.frame.clone());
            }
        }
        for sc in &project.socket_connections {
            let entry = self.socket_pdus.entry(sc.item.id.clone()).or_default();
            for pdu_id in &sc.item.pdus {
                entry.insert(pdu_id.clone());
            }
        }
        for sb in &project.service_bindings {
            self.service_binding_interfaces
                .entry(sb.item.id.clone())
                .or_default()
                .insert(sb.item.interface.clone());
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
            let (nodes, mut channels) = collect_downstream_power(
                &[ch.item.id.as_str()],
                &targets_by_channel,
                &channels_by_source,
            );
            channels.remove(ch.item.id.as_str());
            self.channel_downstream_nodes
                .entry(ch.item.id.clone())
                .or_default()
                .extend(nodes);
            if !channels.is_empty() {
                self.channel_downstream_channels
                    .entry(ch.item.id.clone())
                    .or_default()
                    .extend(channels);
            }
        }

        for rail in &project.power_rails {
            let start_channels = channels_by_source
                .get(rail.item.id.as_str())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let (nodes, channels) =
                collect_downstream_power(start_channels, &targets_by_channel, &channels_by_source);
            self.rail_downstream_nodes
                .entry(rail.item.id.clone())
                .or_default()
                .extend(nodes);
            if !channels.is_empty() {
                self.rail_downstream_channels
                    .entry(rail.item.id.clone())
                    .or_default()
                    .extend(channels);
            }
        }

        for node in &project.nodes {
            let Some(start_channels) = channels_by_source.get(node.item.id.as_str()) else {
                continue;
            };
            let (nodes, channels) =
                collect_downstream_power(start_channels, &targets_by_channel, &channels_by_source);
            if !nodes.is_empty() {
                self.node_downstream_nodes
                    .entry(node.item.id.clone())
                    .or_default()
                    .extend(nodes);
            }
            if !channels.is_empty() {
                self.node_downstream_channels
                    .entry(node.item.id.clone())
                    .or_default()
                    .extend(channels);
            }
        }
    }
}

fn collect_downstream_power(
    start_channels: &[&str],
    targets_by_channel: &BTreeMap<&str, Vec<&str>>,
    channels_by_source: &BTreeMap<&str, Vec<&str>>,
) -> (BTreeSet<String>, BTreeSet<String>) {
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

    let channel_ids = visited_channels.into_iter().map(str::to_string).collect();
    (visited_nodes, channel_ids)
}

fn node_change_affects_diagnostics(entity: &EntityDiff) -> bool {
    if entity.change != ChangeKind::Modified {
        return true;
    }
    entity
        .field_changes
        .iter()
        .any(|fc| fc.field == "diagnostics" || fc.field.starts_with("diagnostics."))
}

fn node_change_affects_cantp(entity: &EntityDiff) -> bool {
    if entity.change != ChangeKind::Modified {
        return true;
    }
    entity.field_changes.iter().any(|fc| {
        fc.field == "diagnostics"
            || fc.field == "diagnostics.cantp"
            || fc.field.starts_with("diagnostics.cantp.")
    })
}

fn format_diagnostics_aspect(entity: &EntityDiff) -> String {
    if entity.change != ChangeKind::Modified {
        return "diagnostics configuration".to_string();
    }
    let mut aspects = BTreeSet::new();
    for fc in &entity.field_changes {
        let f = fc.field.as_str();
        if f == "diagnostics.role" {
            aspects.insert("Diagnostic Role");
        } else if f.starts_with("diagnostics.doip.logical_address") {
            aspects.insert("DoIP logical_address");
        } else if f.starts_with("diagnostics.doip") {
            aspects.insert("DoIP configuration");
        } else if f.starts_with("diagnostics.cantp") {
            aspects.insert("CAN-TP IDs");
        } else if f.starts_with("diagnostics.uds") {
            aspects.insert("UDS capability catalog");
        } else if f.starts_with("diagnostics.reprogramming") {
            aspects.insert("reprogramming budget settings");
        } else if f == "diagnostics" {
            aspects.insert("diagnostics block");
        }
    }
    if aspects.is_empty() {
        "diagnostics configuration".to_string()
    } else {
        aspects.into_iter().collect::<Vec<_>>().join(", ")
    }
}

fn format_opt_status(status: Option<crate::problems::CheckStatus>) -> &'static str {
    status.map_or("none", crate::problems::CheckStatus::as_str)
}

fn propagate_reprogramming_deltas<F>(
    ctx: &ImpactContext,
    deltas: &[crate::diff::ReprogrammingBudgetDelta],
    record: &mut F,
) where
    F: FnMut(Option<&str>, ImpactReason),
{
    for delta in deltas {
        let before = delta
            .before_estimated_time_min
            .map(|v| format!("{v:.2} min"))
            .unwrap_or_else(|| "—".to_string());
        let after = delta
            .after_estimated_time_min
            .map(|v| format!("{v:.2} min"))
            .unwrap_or_else(|| "—".to_string());
        let via = delta
            .after_bottleneck_id
            .clone()
            .or_else(|| delta.before_bottleneck_id.clone())
            .unwrap_or_else(|| delta.node_id.clone());
        let before_status = format_opt_status(delta.before_status);
        let after_status = format_opt_status(delta.after_status);
        record(
            ctx.owner_of(&delta.node_id),
            ImpactReason {
                category: ImpactCategory::Communication,
                affected_entity_id: delta.node_id.clone(),
                via_entity_id: via,
                reason: format!(
                    "Node '{}' Reprogramming Budget changed ({before} → {after}, status {before_status} → {after_status})",
                    delta.node_id
                ),
            },
        );
    }
}
