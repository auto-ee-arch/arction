use crate::watcher::SelfWriteTracker;
use crate::{
    load_project_snapshot, normalize_path, DesktopCommandError, DesktopErrorCode,
    DesktopProjectSnapshot,
};
use arction_core::model::{
    ComputePartition, Domain, EntityKind, FunctionAllocation, Interface, InterfaceRoute, Link,
    LoadedProject, LogicalFunction, Network, Node, PowerChannel, PowerRail, Team,
};
use arction_core::{
    create_entity as core_create_entity, delete_entity as core_delete_entity, load_project,
    patch_entity, reset_view_layout as core_reset_view_layout, resolve_view_layout_path,
    update_entity as core_update_entity, upsert_view_node_layouts, DeleteOutcome, EntityRecord,
    FieldPatch, LayoutError, MutationError, MutationOutcome, NodeLayout, ViewLayout,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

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

fn record_disk_file_write(
    project_root: &Path,
    rel_path: &str,
    tracker: Option<&SelfWriteTracker>,
) {
    let Some(tracker) = tracker else {
        return;
    };
    let abs = project_root.join(rel_path);
    if let Ok(bytes) = fs::read(&abs) {
        tracker.record_file(rel_path, bytes);
    }
}

fn validate_project_yaml_rel_path(rel_path: &str) -> Result<String, DesktopCommandError> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::FileError,
            "File path must not be empty",
        ));
    }
    let normalized = trimmed.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute() {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::FileError,
            format!("File path '{rel_path}' must be relative to the Architecture Project root"),
        ));
    }
    let mut parts = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(DesktopCommandError::new(
                    DesktopErrorCode::FileError,
                    format!("File path '{rel_path}' must not traverse outside the project root"),
                ));
            }
        }
    }
    if parts.is_empty() {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::FileError,
            "File path must point to a YAML file",
        ));
    }
    let clean = parts.join("/");
    let lower = clean.to_ascii_lowercase();
    if !(lower.ends_with(".yaml") || lower.ends_with(".yml")) {
        return Err(DesktopCommandError::new(
            DesktopErrorCode::FileError,
            format!("Only YAML files (.yaml / .yml) can be accessed: '{clean}'"),
        ));
    }
    Ok(clean)
}

fn resolve_safe_project_file(
    project_root: &Path,
    rel_path: &str,
) -> Result<(String, PathBuf), DesktopCommandError> {
    let clean = validate_project_yaml_rel_path(rel_path)?;
    let abs_root = project_root
        .canonicalize()
        .map(|p| normalize_path(&p))
        .unwrap_or_else(|_| normalize_path(project_root));
    let candidate = abs_root.join(&clean);

    if candidate.exists() {
        let resolved = candidate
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
    }

    Ok((clean, candidate))
}

fn check_no_forbidden_visual_keys(val: &serde_yaml_ng::Value) -> Result<(), DesktopCommandError> {
    const FORBIDDEN: [&str; 4] = ["x", "y", "width", "height"];
    match val {
        serde_yaml_ng::Value::Mapping(map) => {
            for (k, v) in map {
                if let serde_yaml_ng::Value::String(ks) = k {
                    if FORBIDDEN.iter().any(|f| f.eq_ignore_ascii_case(ks)) {
                        return Err(DesktopCommandError::new(
                            DesktopErrorCode::FileError,
                            format!(
                                "Visual coordinate field '{ks}' is forbidden in semantic YAML (store layout overrides in .arction/views/<view>.layout.yaml)"
                            ),
                        ));
                    }
                }
                check_no_forbidden_visual_keys(v)?;
            }
            Ok(())
        }
        serde_yaml_ng::Value::Sequence(seq) => {
            for item in seq {
                check_no_forbidden_visual_keys(item)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn map_layout_error(err: LayoutError) -> DesktopCommandError {
    DesktopCommandError::new(DesktopErrorCode::LayoutError, err.to_string())
}

pub fn map_mutation_error(err: MutationError) -> DesktopCommandError {
    match err {
        MutationError::ProjectLoadFailed(diagnostics) => {
            let message = MutationError::ProjectLoadFailed(diagnostics.clone()).to_string();
            DesktopCommandError::with_diagnostics(
                DesktopErrorCode::MutationError,
                message,
                diagnostics,
            )
        }
        other => DesktopCommandError::new(DesktopErrorCode::MutationError, other.to_string()),
    }
}

pub fn apply_entity_field_patches(
    project_root: &Path,
    entity_id: &str,
    patches: &[IpcFieldPatch],
    tracker: Option<&SelfWriteTracker>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let mut core_patches = Vec::with_capacity(patches.len());
    for patch in patches {
        let converted = match patch.op {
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
        core_patches.push(converted);
    }

    let outcome =
        patch_entity(project_root, entity_id, &core_patches).map_err(map_mutation_error)?;
    record_disk_file_write(project_root, &outcome.file, tracker);
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityMutationResponse { outcome, snapshot })
}

pub fn update_node_compute_partition(
    project_root: &Path,
    node_id: &str,
    partition: ComputePartition,
    tracker: Option<&SelfWriteTracker>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(map_mutation_error(MutationError::ProjectLoadFailed(
            loaded.diagnostics,
        )));
    };

    let Some(sourced_node) = project.nodes.iter().find(|n| n.item.id == node_id) else {
        return Err(map_mutation_error(MutationError::EntityNotFound {
            entity_id: node_id.to_string(),
        }));
    };

    let mut updated_node = sourced_node.item.clone();
    let Some(slot) = updated_node
        .partitions
        .iter_mut()
        .find(|p| p.id == partition.id)
    else {
        return Err(map_mutation_error(MutationError::EntityNotFound {
            entity_id: partition.id,
        }));
    };
    *slot = partition;

    let outcome = core_update_entity(project_root, &EntityRecord::Node(updated_node))
        .map_err(map_mutation_error)?;
    record_disk_file_write(project_root, &outcome.file, tracker);
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityMutationResponse { outcome, snapshot })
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
    }
}

fn resolve_default_target_file(project: &LoadedProject, kind: EntityKind) -> String {
    let mut existing = BTreeSet::<String>::new();
    match kind {
        EntityKind::Team | EntityKind::Domain => {
            existing.extend(project.teams.iter().map(|s| s.file.clone()));
            existing.extend(project.domains.iter().map(|s| s.file.clone()));
        }
        EntityKind::LogicalFunction | EntityKind::Interface => {
            existing.extend(project.functions.iter().map(|s| s.file.clone()));
            existing.extend(project.interfaces.iter().map(|s| s.file.clone()));
        }
        EntityKind::Node => {
            existing.extend(project.nodes.iter().map(|s| s.file.clone()));
        }
        EntityKind::Network | EntityKind::Link => {
            existing.extend(project.networks.iter().map(|s| s.file.clone()));
            existing.extend(project.links.iter().map(|s| s.file.clone()));
        }
        EntityKind::PowerRail | EntityKind::PowerChannel => {
            existing.extend(project.power_rails.iter().map(|s| s.file.clone()));
            existing.extend(project.power_channels.iter().map(|s| s.file.clone()));
        }
        EntityKind::FunctionAllocation | EntityKind::InterfaceRoute => {
            existing.extend(project.function_allocations.iter().map(|s| s.file.clone()));
            existing.extend(project.interface_routes.iter().map(|s| s.file.clone()));
        }
    }

    if let Some(first) = existing.into_iter().next() {
        return first;
    }

    match kind {
        EntityKind::Team | EntityKind::Domain => "teams.yaml".to_string(),
        EntityKind::LogicalFunction | EntityKind::Interface => "logical/logical.yaml".to_string(),
        EntityKind::Node => "physical/nodes/nodes.yaml".to_string(),
        EntityKind::Network | EntityKind::Link => "physical/networks/networks.yaml".to_string(),
        EntityKind::PowerRail | EntityKind::PowerChannel => "physical/power/power.yaml".to_string(),
        EntityKind::FunctionAllocation | EntityKind::InterfaceRoute => {
            "allocations/allocations.yaml".to_string()
        }
    }
}

pub fn create_project_entity(
    project_root: &Path,
    kind: EntityKind,
    target_file: Option<&str>,
    data: serde_json::Value,
    tracker: Option<&SelfWriteTracker>,
) -> Result<EntityMutationResponse, DesktopCommandError> {
    let record = deserialize_entity_record(kind, data)?;
    let resolved_target = match target_file.map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit) => explicit.to_string(),
        None => {
            let loaded = load_project(project_root);
            let Some(project) = loaded.project else {
                return Err(map_mutation_error(MutationError::ProjectLoadFailed(
                    loaded.diagnostics,
                )));
            };
            resolve_default_target_file(&project, kind)
        }
    };

    let outcome = core_create_entity(project_root, &resolved_target, &record)
        .map_err(map_mutation_error)?;
    record_disk_file_write(project_root, &outcome.file, tracker);
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityMutationResponse { outcome, snapshot })
}

pub fn delete_project_entity(
    project_root: &Path,
    entity_id: &str,
    tracker: Option<&SelfWriteTracker>,
) -> Result<EntityDeleteResponse, DesktopCommandError> {
    let outcome = core_delete_entity(project_root, entity_id).map_err(map_mutation_error)?;
    record_disk_file_write(project_root, &outcome.file, tracker);
    let snapshot = load_project_snapshot(project_root)?;
    Ok(EntityDeleteResponse { outcome, snapshot })
}

pub fn save_view_node_layouts(
    project_root: &Path,
    view: &str,
    nodes: BTreeMap<String, NodeLayout>,
    tracker: Option<&SelfWriteTracker>,
) -> Result<LayoutMutationResponse, DesktopCommandError> {
    let layout = upsert_view_node_layouts(project_root, view, nodes).map_err(map_layout_error)?;
    if let Ok(path) = resolve_view_layout_path(project_root, view) {
        if let Ok(rel) = path.strip_prefix(project_root) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            record_disk_file_write(project_root, &rel_str, tracker);
        }
    }
    let snapshot = load_project_snapshot(project_root)?;
    Ok(LayoutMutationResponse { layout, snapshot })
}

pub fn clear_view_layout(
    project_root: &Path,
    view: &str,
    tracker: Option<&SelfWriteTracker>,
) -> Result<LayoutResetResponse, DesktopCommandError> {
    let existing_rel = resolve_view_layout_path(project_root, view)
        .ok()
        .and_then(|p| p.strip_prefix(project_root).ok().map(|r| r.to_path_buf()))
        .map(|r| r.to_string_lossy().replace('\\', "/"));

    let removed = core_reset_view_layout(project_root, view).map_err(map_layout_error)?;
    if removed {
        if let (Some(tracker), Some(rel)) = (tracker, existing_rel) {
            tracker.record_removed(&rel);
        }
    }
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

pub fn write_project_yaml_file(
    project_root: &Path,
    rel_path: &str,
    content: &str,
    tracker: Option<&SelfWriteTracker>,
) -> Result<ProjectFileWriteResponse, DesktopCommandError> {
    let (clean, abs_path) = resolve_safe_project_file(project_root, rel_path)?;

    let parsed = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(content).map_err(|err| {
        DesktopCommandError::new(
            DesktopErrorCode::FileError,
            format!("YAML syntax error in '{clean}': {err}"),
        )
    })?;

    if !clean.starts_with(".arction/") {
        check_no_forbidden_visual_keys(&parsed)?;
    }

    let previous = fs::read_to_string(&abs_path).ok();
    if let Some(parent) = abs_path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            DesktopCommandError::new(
                DesktopErrorCode::FileError,
                format!("Failed to create parent directory for '{clean}': {err}"),
            )
        })?;
    }

    if let Some(tracker) = tracker {
        tracker.record_file(&clean, content.as_bytes().to_vec());
    }
    fs::write(&abs_path, content).map_err(|err| {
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
                    tracker.record_file(&clean, prev.as_bytes().to_vec());
                }
                let _ = fs::write(&abs_path, prev);
            }
            Err(err)
        }
    }
}
