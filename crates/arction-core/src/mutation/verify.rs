use crate::model::{
    AllocationsFile, EntityKind, LoadedProject, LogicalFile, NetworksFile, NodesFile, PowerFile,
    Sourced, TeamsFile,
};
use crate::mutation::{EntityRecord, FieldPatch, MutationError, PatchOp};
use serde_yaml_ng::Value;
use std::collections::BTreeMap;

const FORBIDDEN_VISUAL_FIELDS: [&str; 4] = ["x", "y", "width", "height"];

pub(super) struct LocatedEntity {
    pub kind: EntityKind,
    pub file: String,
    pub index_in_file_section: usize,
    pub record: EntityRecord,
}

pub(super) enum PreservationExpectation<'a> {
    Create { new_id: &'a str },
    Delete { index: usize },
    Update { index: usize, final_id: &'a str },
}

pub(super) fn validate_patch(patch: &FieldPatch) -> Result<(), MutationError> {
    if patch.path.is_empty() {
        return Err(MutationError::InvalidPatch {
            message: "FieldPatch path must not be empty".to_string(),
        });
    }
    for seg in &patch.path {
        if seg.trim().is_empty() {
            return Err(MutationError::InvalidPatch {
                message: "FieldPatch path segment must not be empty".to_string(),
            });
        }
        if is_forbidden_visual_key(seg) {
            return Err(MutationError::ForbiddenVisualCoordinateField { field: seg.clone() });
        }
    }
    if let PatchOp::Set(val) = &patch.op {
        check_no_forbidden_visual_keys_in_value(val)?;
    }
    Ok(())
}

fn is_forbidden_visual_key(key: &str) -> bool {
    FORBIDDEN_VISUAL_FIELDS
        .iter()
        .any(|f| f.eq_ignore_ascii_case(key))
}

pub(crate) fn check_no_forbidden_visual_keys_in_value(val: &Value) -> Result<(), MutationError> {
    match val {
        Value::Mapping(map) => {
            for (k, v) in map {
                if let Value::String(ks) = k {
                    if is_forbidden_visual_key(ks) {
                        return Err(MutationError::ForbiddenVisualCoordinateField {
                            field: ks.clone(),
                        });
                    }
                }
                check_no_forbidden_visual_keys_in_value(v)?;
            }
            Ok(())
        }
        Value::Sequence(seq) => {
            for item in seq {
                check_no_forbidden_visual_keys_in_value(item)?;
            }
            Ok(())
        }
        Value::Tagged(tag) => check_no_forbidden_visual_keys_in_value(&tag.value),
        _ => Ok(()),
    }
}

fn extract_layer_file_section_ids(
    kind: EntityKind,
    rel_file: &str,
    yaml: &str,
) -> Result<BTreeMap<&'static str, Vec<String>>, MutationError> {
    let err_map = |err: serde_yaml_ng::Error| MutationError::SchemaValidationFailed {
        file: rel_file.to_string(),
        message: err.to_string(),
    };
    let mut sections = BTreeMap::new();
    match kind {
        EntityKind::Team | EntityKind::Domain => {
            let parsed = serde_yaml_ng::from_str::<Option<TeamsFile>>(yaml)
                .map_err(err_map)?
                .unwrap_or_default();
            sections.insert("teams", parsed.teams.into_iter().map(|v| v.id).collect());
            sections.insert(
                "domains",
                parsed.domains.into_iter().map(|v| v.id).collect(),
            );
        }
        EntityKind::LogicalFunction | EntityKind::Interface => {
            let parsed = serde_yaml_ng::from_str::<Option<LogicalFile>>(yaml)
                .map_err(err_map)?
                .unwrap_or_default();
            sections.insert(
                "functions",
                parsed.functions.into_iter().map(|v| v.id).collect(),
            );
            sections.insert(
                "interfaces",
                parsed.interfaces.into_iter().map(|v| v.id).collect(),
            );
        }
        EntityKind::Pdu
        | EntityKind::Frame
        | EntityKind::ScheduleTable
        | EntityKind::SocketConnection
        | EntityKind::ServiceBinding => {
            let parsed = serde_yaml_ng::from_str::<Option<crate::model::CommunicationFile>>(yaml)
                .map_err(err_map)?
                .unwrap_or_default();
            sections.insert("pdus", parsed.pdus.into_iter().map(|p| p.id).collect());
            sections.insert("frames", parsed.frames.into_iter().map(|p| p.id).collect());
            sections.insert(
                "schedule_tables",
                parsed.schedule_tables.into_iter().map(|p| p.id).collect(),
            );
            sections.insert(
                "socket_connections",
                parsed
                    .socket_connections
                    .into_iter()
                    .map(|p| p.id)
                    .collect(),
            );
            sections.insert(
                "service_bindings",
                parsed
                    .service_bindings
                    .into_iter()
                    .map(|p| p.id)
                    .collect(),
            );
        }
        EntityKind::Node => {
            let parsed = serde_yaml_ng::from_str::<Option<NodesFile>>(yaml)
                .map_err(err_map)?
                .unwrap_or_default();
            sections.insert("nodes", parsed.nodes.into_iter().map(|v| v.id).collect());
        }
        EntityKind::Network | EntityKind::Link => {
            let parsed = serde_yaml_ng::from_str::<Option<NetworksFile>>(yaml)
                .map_err(err_map)?
                .unwrap_or_default();
            sections.insert(
                "networks",
                parsed.networks.into_iter().map(|v| v.id).collect(),
            );
            sections.insert("links", parsed.links.into_iter().map(|v| v.id).collect());
        }
        EntityKind::PowerRail | EntityKind::PowerChannel => {
            let parsed = serde_yaml_ng::from_str::<Option<PowerFile>>(yaml)
                .map_err(err_map)?
                .unwrap_or_default();
            sections.insert(
                "power_rails",
                parsed.power_rails.into_iter().map(|v| v.id).collect(),
            );
            sections.insert(
                "power_channels",
                parsed.power_channels.into_iter().map(|v| v.id).collect(),
            );
        }
        EntityKind::FunctionAllocation
        | EntityKind::InterfaceRoute
        | EntityKind::DiagnosticRoute => {
            let parsed = serde_yaml_ng::from_str::<Option<AllocationsFile>>(yaml)
                .map_err(err_map)?
                .unwrap_or_default();
            sections.insert(
                "function_allocations",
                parsed
                    .function_allocations
                    .into_iter()
                    .map(|v| v.id)
                    .collect(),
            );
            sections.insert(
                "interface_routes",
                parsed.interface_routes.into_iter().map(|v| v.id).collect(),
            );
            sections.insert(
                "diagnostic_routes",
                parsed.diagnostic_routes.into_iter().map(|v| v.id).collect(),
            );
        }
    }
    Ok(sections)
}

pub(super) fn verify_section_preservation(
    kind: EntityKind,
    rel_file: &str,
    original: &str,
    updated: &str,
    expectation: PreservationExpectation<'_>,
) -> Result<(), MutationError> {
    let before = extract_layer_file_section_ids(kind, rel_file, original)?;
    let after = extract_layer_file_section_ids(kind, rel_file, updated)?;
    let target_section = kind.section_key();
    let op_label = match expectation {
        PreservationExpectation::Create { .. } => "create",
        PreservationExpectation::Delete { .. } => "delete",
        PreservationExpectation::Update { .. } => "update",
    };

    for (section, before_ids) in &before {
        let after_ids = after.get(section).cloned().unwrap_or_default();
        if *section == target_section {
            let mut expected = before_ids.clone();
            match expectation {
                PreservationExpectation::Create { new_id } => expected.push(new_id.to_string()),
                PreservationExpectation::Delete { index } => {
                    if index < expected.len() {
                        expected.remove(index);
                    }
                }
                PreservationExpectation::Update { index, final_id } => {
                    if let Some(slot) = expected.get_mut(index) {
                        *slot = final_id.to_string();
                    }
                }
            }
            if after_ids != expected {
                return Err(MutationError::SchemaValidationFailed {
                    file: rel_file.to_string(),
                    message: format!(
                        "{op_label} integrity check failed for section '{section}': expected {expected:?}, got {after_ids:?}"
                    ),
                });
            }
        } else if after_ids != *before_ids {
            return Err(MutationError::SchemaValidationFailed {
                file: rel_file.to_string(),
                message: format!(
                    "{op_label} integrity check failed: unrelated section '{section}' changed"
                ),
            });
        }
    }
    Ok(())
}

fn find_in_slice<T: Clone>(
    items: &[Sourced<T>],
    kind: EntityKind,
    target_id: &str,
    id_of: impl Fn(&T) -> &str,
    wrap: impl Fn(T) -> EntityRecord,
) -> Option<LocatedEntity> {
    // Compute index within the item's own file section (since multiple files can contribute to the Vec)
    let mut per_file_counts = BTreeMap::<&str, usize>::new();
    for s in items {
        let count = per_file_counts.entry(s.file.as_str()).or_insert(0);
        let idx_in_file = *count;
        *count += 1;
        if id_of(&s.item) == target_id {
            return Some(LocatedEntity {
                kind,
                file: s.file.clone(),
                index_in_file_section: idx_in_file,
                record: wrap(s.item.clone()),
            });
        }
    }
    None
}

pub(super) fn find_entity_by_kind_and_id(
    project: &LoadedProject,
    kind: EntityKind,
    entity_id: &str,
) -> Result<LocatedEntity, MutationError> {
    let found = match kind {
        EntityKind::Team => {
            find_in_slice(&project.teams, kind, entity_id, |v| &v.id, EntityRecord::Team)
        }
        EntityKind::Domain => find_in_slice(
            &project.domains,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::Domain,
        ),
        EntityKind::LogicalFunction => find_in_slice(
            &project.functions,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::LogicalFunction,
        ),
        EntityKind::Pdu => {
            find_in_slice(&project.pdus, kind, entity_id, |p| &p.id, EntityRecord::Pdu)
        }
        EntityKind::Frame => find_in_slice(
            &project.frames,
            kind,
            entity_id,
            |p| &p.id,
            EntityRecord::Frame,
        ),
        EntityKind::ScheduleTable => find_in_slice(
            &project.schedule_tables,
            kind,
            entity_id,
            |p| &p.id,
            EntityRecord::ScheduleTable,
        ),
        EntityKind::SocketConnection => find_in_slice(
            &project.socket_connections,
            kind,
            entity_id,
            |p| &p.id,
            EntityRecord::SocketConnection,
        ),
        EntityKind::ServiceBinding => find_in_slice(
            &project.service_bindings,
            kind,
            entity_id,
            |p| &p.id,
            EntityRecord::ServiceBinding,
        ),
        EntityKind::Interface => find_in_slice(
            &project.interfaces,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::Interface,
        ),
        EntityKind::Node => {
            find_in_slice(&project.nodes, kind, entity_id, |v| &v.id, EntityRecord::Node)
        }
        EntityKind::Network => find_in_slice(
            &project.networks,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::Network,
        ),
        EntityKind::Link => {
            find_in_slice(&project.links, kind, entity_id, |v| &v.id, EntityRecord::Link)
        }
        EntityKind::PowerRail => find_in_slice(
            &project.power_rails,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::PowerRail,
        ),
        EntityKind::PowerChannel => find_in_slice(
            &project.power_channels,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::PowerChannel,
        ),
        EntityKind::FunctionAllocation => find_in_slice(
            &project.function_allocations,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::FunctionAllocation,
        ),
        EntityKind::InterfaceRoute => find_in_slice(
            &project.interface_routes,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::InterfaceRoute,
        ),
        EntityKind::DiagnosticRoute => find_in_slice(
            &project.diagnostic_routes,
            kind,
            entity_id,
            |v| &v.id,
            EntityRecord::DiagnosticRoute,
        ),
    };

    found.ok_or_else(|| MutationError::EntityNotFound {
        entity_id: entity_id.to_string(),
    })
}

pub(super) fn find_entity_by_id(
    project: &LoadedProject,
    entity_id: &str,
) -> Result<LocatedEntity, MutationError> {
    for kind in EntityKind::ALL {
        if let Ok(located) = find_entity_by_kind_and_id(project, kind, entity_id) {
            return Ok(located);
        }
    }
    Err(MutationError::EntityNotFound {
        entity_id: entity_id.to_string(),
    })
}
