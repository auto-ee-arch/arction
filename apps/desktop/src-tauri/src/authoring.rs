use crate::{
    load_project_snapshot, normalize_path, DesktopCommandError, DesktopErrorCode,
    DesktopProjectSnapshot,
};
use arction_core::layout::{
    is_view_layout_rel_path, reset_view_layout_observed, upsert_view_node_layouts_observed,
    validate_view_layout_content,
};
use arction_core::loader::validate_manifest_yaml;
use arction_core::model::{
    ComputePartition, DiagnosticRoute, Domain, EntityKind, FunctionAllocation, Interface,
    InterfaceRoute, Link, LogicalFunction, Network, Node, Pdu, PowerChannel, PowerRail, Team,
};
use arction_core::mutation::{
    atomic_write_file, create_entity_observed, default_target_file, delete_entity_observed,
    patch_entity_with_pdu_guard, update_entity_observed, validate_project_yaml_content,
    validate_project_yaml_path, PduLayoutGuard, WriteObserver,
};
use arction_core::{
    apply_pack_guarded, load_project, suggest_pack, DeleteOutcome, EntityRecord, FieldPatch,
    LayoutError, MutationError, MutationOutcome, NodeLayout, PackApplyOutcome, PackError,
    PackOptions, PackPlan, ViewLayout,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IpcPatchOp {
    Set,
    Remove,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IpcFieldPatch {
    pub path: Vec<String>,
    pub op: IpcPatchOp,
    #[serde(default)]
    pub value: Option<serde_json::Value>,
    pub mapping_rows: Option<Vec<Option<usize>>>,
    pub expected_pdu: Option<arction_core::pages_bundle::BundleOwnedEntity<Pdu>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntityMutationResponse {
    pub outcome: MutationOutcome,
    pub snapshot: DesktopProjectSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntityDeleteResponse {
    pub outcome: DeleteOutcome,
    pub snapshot: DesktopProjectSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutMutationResponse {
    pub layout: ViewLayout,
    pub snapshot: DesktopProjectSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutResetResponse {
    pub removed: bool,
    pub snapshot: DesktopProjectSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectFileContent {
    pub rel_path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectFileWriteResponse {
    pub rel_path: String,
    pub content: String,
    pub snapshot: DesktopProjectSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoPackApplyResponse {
    pub outcome: PackApplyOutcome,
    pub snapshot: DesktopProjectSnapshot,
}

fn map_file_error(err: MutationError) -> DesktopCommandError {
    DesktopCommandError::new(DesktopErrorCode::FileError, err.to_string())
}

fn resolve_safe_project_file(
    project_root: &Path,
    rel_path: &str,
) -> Result<(String, PathBuf), DesktopCommandError> {
    let clean = validate_project_yaml_path(rel_path).map_err(map_file_error)?;
    let abs_root = project_root
        .canonicalize()
        .map(|p| normalize_path(&p))
        .unwrap_or_else(|_| normalize_path(project_root));
    let candidate = abs_root.join(&clean);

    for ancestor in candidate.ancestors() {
        if ancestor.symlink_metadata().is_err() {
            continue;
        }
        let resolved = ancestor
            .canonicalize()
            .map(|p| normalize_path(&p))
            .map_err(|err| {
                DesktopCommandError::new(
                    DesktopErrorCode::FileError,
                    format!("Failed to resolve '{clean}': {err}"),
                )
            })?;
        if !resolved.starts_with(&abs_root) {
            return Err(DesktopCommandError::new(
                DesktopErrorCode::FileError,
                format!("File '{clean}' resolves outside the Architecture Project root"),
            ));
        }
        break;
    }

    Ok((clean, candidate))
}

fn map_layout_error(err: LayoutError) -> DesktopCommandError {
    DesktopCommandError::new(DesktopErrorCode::LayoutError, err.to_string())
}

pub fn map_pack_error(err: PackError) -> DesktopCommandError {
    match err {
        PackError::ProjectLoadFailed(problems) => DesktopCommandError::with_problems(
            DesktopErrorCode::MutationError,
            format!(
                "failed to load Architecture Project ({} problems)",
                problems.len()
            ),
            problems,
        ),
        PackError::Mutation(m) => map_mutation_error(m),
        other => DesktopCommandError::new(DesktopErrorCode::MutationError, other.to_string()),
    }
}

pub fn preview_project_auto_pack(
    project_root: &Path,
    options: &PackOptions,
) -> Result<PackPlan, DesktopCommandError> {
    suggest_pack(project_root, options).map_err(map_pack_error)
}

pub fn apply_project_auto_pack(
    project_root: &Path,
    options: &PackOptions,
    expected_revision: &str,
    tracker: Option<&dyn WriteObserver>,
) -> Result<AutoPackApplyResponse, DesktopCommandError> {
    let outcome = apply_pack_guarded(project_root, options, tracker, Some(expected_revision))
        .map_err(map_pack_error)?;
    let snapshot = load_project_snapshot(project_root)?;
    Ok(AutoPackApplyResponse { outcome, snapshot })
}

pub fn map_mutation_error(err: MutationError) -> DesktopCommandError {
    match err {
        MutationError::ProjectLoadFailed(problems) => {
            let message = MutationError::ProjectLoadFailed(problems.clone()).to_string();
            DesktopCommandError::with_problems(
                DesktopErrorCode::MutationError,
                message,
                problems,
            )
        }
        other => DesktopCommandError::new(DesktopErrorCode::MutationError, other.to_string()),
    }
}

pub fn apply_entity_field_patches(
    project_root: &Path,
    entity_id: &str,
    patches: &[IpcFieldPatch],
    tracker: Option<&dyn WriteObserver>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let mut core_patches = Vec::with_capacity(patches.len());
    for patch in patches {
        let mut converted = match patch.op {
            IpcPatchOp::Set => {
                let value = patch.value.clone().ok_or_else(|| {
                    DesktopCommandError::new(
                        DesktopErrorCode::MutationError,
                        format!(
                            "Field patch for '{}' with op 'set' requires a value",
                            patch.path.join(".")
                        ),
                    )
                })?;
                FieldPatch::set(patch.path.iter().cloned(), value).map_err(map_mutation_error)?
            }
            IpcPatchOp::Remove => FieldPatch::remove(patch.path.iter().cloned()),
        };
        if let Some(rows) = &patch.mapping_rows {
            converted = converted.with_source_rows(rows.clone());
        }
        core_patches.push(converted);
    }

    let guard = patches.iter().find_map(|patch| {
        patch.expected_pdu.as_ref().map(|pdu| PduLayoutGuard {
            original: &pdu.item,
            mapping_rows: patch.mapping_rows.as_deref(),
        })
    });
    let outcome = patch_entity_with_pdu_guard(project_root, entity_id, &core_patches, tracker, guard)
        .map_err(map_mutation_error)?;
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityMutationResponse { outcome, snapshot })
}

fn load_node_for_update(
    project_root: &Path,
    node_id: &str,
) -> Result<(arction_core::model::LoadedProject, Node), DesktopCommandError> {
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(map_mutation_error(MutationError::ProjectLoadFailed(
            loaded.problems,
        )));
    };
    let Some(sourced_node) = project.nodes.iter().find(|n| n.item.id == node_id) else {
        return Err(map_mutation_error(MutationError::EntityNotFound {
            entity_id: node_id.to_string(),
        }));
    };
    let node = sourced_node.item.clone();
    Ok((project, node))
}

fn validate_and_normalize_partition(
    mut part: ComputePartition,
) -> Result<ComputePartition, DesktopCommandError> {
    let trimmed_id = part.id.trim().to_string();
    if trimmed_id.is_empty() {
        return Err(map_mutation_error(MutationError::InvalidPatch {
            message: "ComputePartition 'id' must not be empty".to_string(),
        }));
    }
    let trimmed_name = part.name.trim().to_string();
    if trimmed_name.is_empty() {
        return Err(map_mutation_error(MutationError::InvalidPatch {
            message: format!("ComputePartition '{trimmed_id}' 'name' must not be empty"),
        }));
    }
    if let Some(cap) = &part.compute_capacity {
        for (dim, val) in cap.dimensions() {
            if let Some(v) = val {
                if !v.is_finite() || v < 0.0 {
                    return Err(map_mutation_error(MutationError::InvalidPatch {
                        message: format!(
                            "ComputePartition '{trimmed_id}' '{dim}' must be a finite number >= 0"
                        ),
                    }));
                }
            }
        }
    }
    part.id = trimmed_id;
    part.name = trimmed_name;
    part.description = part
        .description
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty());
    Ok(part)
}

fn persist_updated_node(
    project_root: &Path,
    updated_node: Node,
    tracker: Option<&dyn WriteObserver>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let outcome = update_entity_observed(project_root, &EntityRecord::Node(updated_node), tracker)
        .map_err(map_mutation_error)?;
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityMutationResponse { outcome, snapshot })
}

pub fn update_node_compute_partition(
    project_root: &Path,
    node_id: &str,
    partition: ComputePartition,
    tracker: Option<&dyn WriteObserver>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let (_project, mut updated_node) = load_node_for_update(project_root, node_id)?;
    let normalized = validate_and_normalize_partition(partition)?;
    let Some(slot) = updated_node
        .partitions
        .iter_mut()
        .find(|p| p.id == normalized.id)
    else {
        return Err(map_mutation_error(MutationError::EntityNotFound {
            entity_id: normalized.id,
        }));
    };
    *slot = normalized;

    persist_updated_node(project_root, updated_node, tracker)
}

pub fn set_node_compute_partitions(
    project_root: &Path,
    node_id: &str,
    partitions: Vec<ComputePartition>,
    tracker: Option<&dyn WriteObserver>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let (project, mut updated_node) = load_node_for_update(project_root, node_id)?;

    let mut other_ids = project.all_entity_ids();
    for existing in &updated_node.partitions {
        other_ids.remove(&existing.id);
    }

    let mut seen_ids = std::collections::BTreeSet::new();
    let mut normalized = Vec::with_capacity(partitions.len());
    for part in partitions {
        let part = validate_and_normalize_partition(part)?;
        if !seen_ids.insert(part.id.clone()) || other_ids.contains(&part.id) {
            return Err(map_mutation_error(MutationError::DuplicateEntityId {
                entity_id: part.id,
            }));
        }
        normalized.push(part);
    }

    updated_node.partitions = normalized;
    persist_updated_node(project_root, updated_node, tracker)
}

fn deserialize_entity_record(
    kind: EntityKind,
    data: serde_json::Value,
) -> Result<EntityRecord, DesktopCommandError> {
    let map_err = |err: serde_json::Error| {
        DesktopCommandError::new(
            DesktopErrorCode::MutationError,
            format!("Invalid {} payload: {err}", kind.display_name()),
        )
    };
    match kind {
        EntityKind::Team => Ok(EntityRecord::Team(
            serde_json::from_value::<Team>(data).map_err(map_err)?,
        )),
        EntityKind::Domain => Ok(EntityRecord::Domain(
            serde_json::from_value::<Domain>(data).map_err(map_err)?,
        )),
        EntityKind::LogicalFunction => Ok(EntityRecord::LogicalFunction(
            serde_json::from_value::<LogicalFunction>(data).map_err(map_err)?,
        )),
        EntityKind::Frame => Ok(EntityRecord::Frame(
            serde_json::from_value(data).map_err(map_err)?,
        )),
        EntityKind::ScheduleTable => Ok(EntityRecord::ScheduleTable(
            serde_json::from_value(data).map_err(map_err)?,
        )),
        EntityKind::SocketConnection => Ok(EntityRecord::SocketConnection(
            serde_json::from_value(data).map_err(map_err)?,
        )),
        EntityKind::ServiceBinding => Ok(EntityRecord::ServiceBinding(
            serde_json::from_value(data).map_err(map_err)?,
        )),
        EntityKind::Pdu => Ok(EntityRecord::Pdu(
            serde_json::from_value(data).map_err(map_err)?,
        )),
        EntityKind::Interface => Ok(EntityRecord::Interface(
            serde_json::from_value::<Interface>(data).map_err(map_err)?,
        )),
        EntityKind::Node => Ok(EntityRecord::Node(
            serde_json::from_value::<Node>(data).map_err(map_err)?,
        )),
        EntityKind::Network => Ok(EntityRecord::Network(
            serde_json::from_value::<Network>(data).map_err(map_err)?,
        )),
        EntityKind::Link => Ok(EntityRecord::Link(
            serde_json::from_value::<Link>(data).map_err(map_err)?,
        )),
        EntityKind::PowerRail => Ok(EntityRecord::PowerRail(
            serde_json::from_value::<PowerRail>(data).map_err(map_err)?,
        )),
        EntityKind::PowerChannel => Ok(EntityRecord::PowerChannel(
            serde_json::from_value::<PowerChannel>(data).map_err(map_err)?,
        )),
        EntityKind::FunctionAllocation => Ok(EntityRecord::FunctionAllocation(
            serde_json::from_value::<FunctionAllocation>(data).map_err(map_err)?,
        )),
        EntityKind::InterfaceRoute => Ok(EntityRecord::InterfaceRoute(
            serde_json::from_value::<InterfaceRoute>(data).map_err(map_err)?,
        )),
        EntityKind::DiagnosticRoute => Ok(EntityRecord::DiagnosticRoute(
            serde_json::from_value::<DiagnosticRoute>(data).map_err(map_err)?,
        )),
    }
}

pub fn create_project_entity(
    project_root: &Path,
    kind: EntityKind,
    target_file: Option<&str>,
    data: serde_json::Value,
    tracker: Option<&dyn WriteObserver>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let record = deserialize_entity_record(kind, data)?;
    let resolved_target = match target_file.map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit) => explicit.to_string(),
        None => {
            let loaded = load_project(project_root);
            let Some(project) = loaded.project else {
                return Err(map_mutation_error(MutationError::ProjectLoadFailed(
                    loaded.problems,
                )));
            };
            default_target_file(&project, kind).map_err(map_mutation_error)?
        }
    };

    let outcome = create_entity_observed(project_root, &resolved_target, &record, tracker)
        .map_err(map_mutation_error)?;
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityMutationResponse { outcome, snapshot })
}

pub fn delete_project_entity(
    project_root: &Path,
    entity_id: &str,
    tracker: Option<&dyn WriteObserver>,
) -> Result<EntityDeleteResponse, DesktopCommandError> {
    let outcome =
        delete_entity_observed(project_root, entity_id, tracker).map_err(map_mutation_error)?;
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityDeleteResponse { outcome, snapshot })
}

pub fn save_view_node_layouts(
    project_root: &Path,
    view: &str,
    nodes: BTreeMap<String, NodeLayout>,
    tracker: Option<&dyn WriteObserver>,
) -> Result<LayoutMutationResponse, DesktopCommandError> {
    let layout = upsert_view_node_layouts_observed(project_root, view, nodes, tracker)
        .map_err(map_layout_error)?;
    let snapshot = load_project_snapshot(project_root)?;
    Ok(LayoutMutationResponse { layout, snapshot })
}

pub fn clear_view_layout(
    project_root: &Path,
    view: &str,
    tracker: Option<&dyn WriteObserver>,
) -> Result<LayoutResetResponse, DesktopCommandError> {
    let removed =
        reset_view_layout_observed(project_root, view, tracker).map_err(map_layout_error)?;
    let snapshot = load_project_snapshot(project_root)?;
    Ok(LayoutResetResponse { removed, snapshot })
}

pub fn read_project_yaml_file(
    project_root: &Path,
    rel_path: &str,
) -> Result<ProjectFileContent, DesktopCommandError> {
    let (clean, abs_path) = resolve_safe_project_file(project_root, rel_path)?;
    let content = fs::read_to_string(&abs_path).map_err(|err| {
        DesktopCommandError::new(
            DesktopErrorCode::FileError,
            format!("Failed to read '{clean}': {err}"),
        )
    })?;
    Ok(ProjectFileContent {
        rel_path: clean,
        content,
    })
}

fn validate_manifest_content(content: &str) -> Result<(), DesktopCommandError> {
    validate_manifest_yaml(content).map(|_| ()).map_err(|problem| {
        DesktopCommandError::with_problems(
            DesktopErrorCode::ProjectLoadFailed,
            format!("failed to load Architecture Project: arction.yaml: {}", problem.message),
            vec![problem],
        )
    })
}

pub fn write_project_yaml_file(
    project_root: &Path,
    rel_path: &str,
    content: &str,
    expected_content: Option<&str>,
    tracker: Option<&dyn WriteObserver>,
) -> Result<ProjectFileWriteResponse, DesktopCommandError> {
    let (clean, abs_path) = resolve_safe_project_file(project_root, rel_path)?;

    validate_project_yaml_content(&clean, content).map_err(map_file_error)?;
    if clean == "arction.yaml" {
        validate_manifest_content(content)?;
    } else if is_view_layout_rel_path(&clean) {
        validate_view_layout_content(project_root, &clean, content).map_err(map_layout_error)?;
    }

    let previous = match fs::read(&abs_path) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => {
            return Err(DesktopCommandError::new(
                DesktopErrorCode::FileError,
                format!("Failed to read '{clean}' before saving: {err}"),
            ))
        }
    };
    if expected_content.is_some_and(|expected| previous.as_deref() != Some(expected.as_bytes())) {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::FileConflict,
            format!("'{clean}' changed on disk. Reload or explicitly overwrite the file."),
        ));
    }
    if let Some(tracker) = tracker {
        tracker.before_write(&clean, content.as_bytes());
    }
    atomic_write_file(&abs_path, content.as_bytes()).map_err(|err| {
        DesktopCommandError::new(
            DesktopErrorCode::FileError,
            format!("Failed to write '{clean}': {err}"),
        )
    })?;

    match load_project_snapshot(project_root) {
        Ok(snapshot) => Ok(ProjectFileWriteResponse {
            rel_path: clean,
            content: content.to_string(),
            snapshot,
        }),
        Err(err) => {
            if let Some(prev) = previous {
                if let Some(tracker) = tracker {
                    tracker.before_write(&clean, &prev);
                }
                let _ = atomic_write_file(&abs_path, &prev);
            } else {
                if let Some(tracker) = tracker {
                    tracker.before_remove(&clean);
                }
                let _ = fs::remove_file(&abs_path);
            }
            Err(err)
        }
    }
}

pub fn update_reprogramming_budget_config(
    project_root: &Path,
    config: &arction_core::model::ReprogrammingBudgetConfig,
    tracker: Option<&dyn WriteObserver>,
) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
    arction_core::patch_manifest_reprogramming_budget_observed(project_root, config, tracker)
        .map_err(map_mutation_error)?;
    load_project_snapshot(project_root)
}

/// Check a draft in the context of all PDUs, without mutating the workspace.
pub fn preview_pdu_layout(
    root: &Path,
    entity_id: &str,
    mappings: Vec<arction_core::model::SignalMapping>,
) -> Result<Vec<arction_core::Problem>, DesktopCommandError> {
    let loaded = arction_core::load_semantic_project(root);
    let Some(mut project) = loaded.project else {
        return Err(map_mutation_error(MutationError::ProjectLoadFailed(
            loaded.problems,
        )));
    };
    let Some(index) = project.pdus.iter().position(|p| p.item.id == entity_id) else {
        return Err(map_mutation_error(MutationError::EntityNotFound {
            entity_id: entity_id.to_string(),
        }));
    };
    // Core reports duplicates on the later mapping. Validate the draft last
    // so conflicts with any other PDU are attributed to the open editor.
    let mut draft = project.pdus.remove(index);
    draft.item.mappings = mappings;
    project.pdus.push(draft);
    Ok(arction_core::validator::validate_project(&project)
        .problems
        .into_iter()
        .filter(|problem| match problem.code.as_str() {
            "missing_element_mapping" => true,
            "invalid_pdu_length" | "invalid_signal_mapping" | "duplicate_element_mapping"
            | "mapping_overlap" | "mapping_out_of_bounds" => {
                problem.entity_id.as_deref() == Some(entity_id)
            }
            _ => false,
        })
        .collect())
}
