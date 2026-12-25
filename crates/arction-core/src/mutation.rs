use crate::diagnostics::Diagnostic;
use crate::loader::load_project;
use crate::model::{
    AllocationsFile, Domain, EntityKind, FunctionAllocation, Interface, InterfaceRoute, Link,
    LoadedProject, LogicalFile, LogicalFunction, Network, NetworksFile, Node, NodesFile,
    PowerChannel, PowerFile, PowerRail, SourceSpan, Sourced, StringOrVec, Team, TeamsFile,
};
use crate::yaml_edit::{
    append_section_item, apply_entity_field_edit, apply_nested_seq_item_field_edit,
    delete_section_item, try_append_nested_seq_item, try_delete_nested_seq_item,
};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Component, Path};

const FORBIDDEN_VISUAL_FIELDS: [&str; 4] = ["x", "y", "width", "height"];

#[derive(Debug, Clone)]
pub enum EntityRecord {
    Team(Team),
    Domain(Domain),
    LogicalFunction(LogicalFunction),
    Interface(Interface),
    Node(Node),
    Network(Network),
    Link(Link),
    PowerRail(PowerRail),
    PowerChannel(PowerChannel),
    FunctionAllocation(FunctionAllocation),
    InterfaceRoute(InterfaceRoute),
}

impl EntityRecord {
    pub fn id(&self) -> &str {
        match self {
            Self::Team(v) => &v.id,
            Self::Domain(v) => &v.id,
            Self::LogicalFunction(v) => &v.id,
            Self::Interface(v) => &v.id,
            Self::Node(v) => &v.id,
            Self::Network(v) => &v.id,
            Self::Link(v) => &v.id,
            Self::PowerRail(v) => &v.id,
            Self::PowerChannel(v) => &v.id,
            Self::FunctionAllocation(v) => &v.id,
            Self::InterfaceRoute(v) => &v.id,
        }
    }

    pub fn kind(&self) -> EntityKind {
        match self {
            Self::Team(_) => EntityKind::Team,
            Self::Domain(_) => EntityKind::Domain,
            Self::LogicalFunction(_) => EntityKind::LogicalFunction,
            Self::Interface(_) => EntityKind::Interface,
            Self::Node(_) => EntityKind::Node,
            Self::Network(_) => EntityKind::Network,
            Self::Link(_) => EntityKind::Link,
            Self::PowerRail(_) => EntityKind::PowerRail,
            Self::PowerChannel(_) => EntityKind::PowerChannel,
            Self::FunctionAllocation(_) => EntityKind::FunctionAllocation,
            Self::InterfaceRoute(_) => EntityKind::InterfaceRoute,
        }
    }

    pub fn section_key(&self) -> &'static str {
        self.kind().section_key()
    }

    fn to_raw_yaml_value(&self) -> Result<Value, MutationError> {
        let raw = match self {
            Self::Team(v) => serde_yaml_ng::to_value(v),
            Self::Domain(v) => serde_yaml_ng::to_value(v),
            Self::LogicalFunction(v) => serde_yaml_ng::to_value(v),
            Self::Interface(v) => serde_yaml_ng::to_value(v),
            Self::Node(v) => serde_yaml_ng::to_value(v),
            Self::Network(v) => serde_yaml_ng::to_value(v),
            Self::Link(v) => serde_yaml_ng::to_value(v),
            Self::PowerRail(v) => serde_yaml_ng::to_value(v),
            Self::PowerChannel(v) => serde_yaml_ng::to_value(v),
            Self::FunctionAllocation(v) => serde_yaml_ng::to_value(v),
            Self::InterfaceRoute(v) => serde_yaml_ng::to_value(v),
        }
        .map_err(|err| MutationError::InvalidPatch {
            message: format!("failed to serialize entity '{}': {err}", self.id()),
        })?;
        Ok(prune_null_values(raw))
    }

    pub(crate) fn to_clean_yaml_value(&self) -> Result<Value, MutationError> {
        Ok(prune_empty_defaults(self.to_raw_yaml_value()?))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum PatchOp {
    Set(Value),
    Remove,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FieldPatch {
    pub path: Vec<String>,
    pub op: PatchOp,
}

impl FieldPatch {
    pub fn set<I, S, V>(path: I, value: V) -> Result<Self, MutationError>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
        V: Serialize,
    {
        let path_vec: Vec<String> = path.into_iter().map(Into::into).collect();
        let yaml_val = serde_yaml_ng::to_value(value).map_err(|err| MutationError::InvalidPatch {
            message: format!("failed to encode patch value: {err}"),
        })?;
        Ok(Self {
            path: path_vec,
            op: PatchOp::Set(yaml_val),
        })
    }

    pub fn remove<I, S>(path: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            path: path.into_iter().map(Into::into).collect(),
            op: PatchOp::Remove,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct MutationOutcome {
    pub entity_id: String,
    pub kind: EntityKind,
    pub file: String,
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DeleteOutcome {
    pub entity_id: String,
    pub kind: EntityKind,
    pub file: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MutationError {
    ProjectLoadFailed(Vec<Diagnostic>),
    EntityNotFound {
        entity_id: String,
    },
    DuplicateEntityId {
        entity_id: String,
    },
    InvalidTargetPath {
        path: String,
        message: String,
    },
    LayerMismatch {
        file: String,
        expected_section: String,
        message: String,
    },
    ForbiddenVisualCoordinateField {
        field: String,
    },
    InvalidPatch {
        message: String,
    },
    SchemaValidationFailed {
        file: String,
        message: String,
    },
    IoError(String),
}

impl fmt::Display for MutationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ProjectLoadFailed(diags) => {
                write!(
                    f,
                    "failed to load Architecture Project ({} diagnostics)",
                    diags.len()
                )
            }
            Self::EntityNotFound { entity_id } => {
                write!(f, "entity '{entity_id}' not found in Architecture Project")
            }
            Self::DuplicateEntityId { entity_id } => {
                write!(f, "entity id '{entity_id}' already exists in Architecture Project")
            }
            Self::InvalidTargetPath { path, message } => {
                write!(f, "invalid target path '{path}': {message}")
            }
            Self::LayerMismatch {
                file,
                expected_section,
                message,
            } => {
                write!(
                    f,
                    "file '{file}' does not belong to section '{expected_section}': {message}"
                )
            }
            Self::ForbiddenVisualCoordinateField { field } => {
                write!(
                    f,
                    "visual coordinate field '{field}' is forbidden in semantic YAML (store layout overrides in .arction/views/<view>.layout.yaml)"
                )
            }
            Self::InvalidPatch { message } => write!(f, "invalid mutation patch: {message}"),
            Self::SchemaValidationFailed { file, message } => {
                write!(f, "mutated YAML in '{file}' failed schema validation: {message}")
            }
            Self::IoError(msg) => write!(f, "I/O error: {msg}"),
        }
    }
}

impl std::error::Error for MutationError {}

struct LocatedEntity {
    kind: EntityKind,
    file: String,
    index_in_file_section: usize,
    record: EntityRecord,
}

/// A desktop watcher can register the exact output before any on-disk change.
/// File names are project relative, including for custom layout paths.
pub trait WriteObserver {
    fn before_write(&self, file: &str, content: &[u8]);
    fn before_remove(&self, file: &str);
}

/// Atomically write `bytes` to `target` using a same-directory `.tmp` file and rename so readers
/// never observe partial/truncated YAML files on disk.
pub fn atomic_write_file(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".arction-write-")
        .suffix(".tmp")
        .tempfile_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(target).map_err(|err| err.error)?;
    Ok(())
}

/// Create a new architecture entity in `target_file` (relative to `project_root`) using format-
/// and comment-preserving YAML insertion.
pub fn create_entity(
    project_root: &Path,
    target_file: &str,
    entity: &EntityRecord,
) -> Result<MutationOutcome, MutationError> {
    create_entity_observed(project_root, target_file, entity, None)
}

pub fn create_entity_observed(
    project_root: &Path,
    target_file: &str,
    entity: &EntityRecord,
    observer: Option<&dyn WriteObserver>,
) -> Result<MutationOutcome, MutationError> {
    let normalized_rel = validate_target_file_path(target_file)?;
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(MutationError::ProjectLoadFailed(loaded.diagnostics));
    };

    if entity.id().trim().is_empty() {
        return Err(MutationError::InvalidPatch {
            message: "entity 'id' must not be empty".to_string(),
        });
    }
    if project.all_entity_ids().contains(entity.id()) {
        return Err(MutationError::DuplicateEntityId {
            entity_id: entity.id().to_string(),
        });
    }

    validate_target_file_matches_layer(&project, entity.kind(), &normalized_rel)?;

    let entity_val = entity.to_clean_yaml_value()?;
    check_no_forbidden_visual_keys_in_value(&entity_val)?;

    let abs_file = project_root.join(&normalized_rel);
    let original = if abs_file.exists() {
        fs::read_to_string(&abs_file).map_err(|err| {
            MutationError::IoError(format!("failed to read '{normalized_rel}': {err}"))
        })?
    } else {
        String::new()
    };

    let updated = append_section_item(&original, entity.section_key(), &entity_val)
        .map_err(|message| MutationError::InvalidPatch { message })?;

    verify_create_preservation(
        entity.kind(),
        &normalized_rel,
        &original,
        &updated,
        entity.id(),
    )?;

    if let Some(observer) = observer {
        observer.before_write(&normalized_rel, updated.as_bytes());
    }
    atomic_write_file(&abs_file, updated.as_bytes()).map_err(|err| {
        MutationError::IoError(format!("failed to write '{normalized_rel}': {err}"))
    })?;

    let span = load_project(project_root)
        .project
        .and_then(|p| p.entity_location(entity.id()))
        .map(|loc| loc.span);

    Ok(MutationOutcome {
        entity_id: entity.id().to_string(),
        kind: entity.kind(),
        file: normalized_rel,
        span,
    })
}

/// Surgically delete an existing entity by ID from its semantic YAML file while preserving all
/// unrelated sections, entities, comments, blank lines, and key ordering. Never modifies layout files.
pub fn delete_entity(
    project_root: &Path,
    entity_id: &str,
) -> Result<DeleteOutcome, MutationError> {
    delete_entity_observed(project_root, entity_id, None)
}

pub fn delete_entity_observed(
    project_root: &Path,
    entity_id: &str,
    observer: Option<&dyn WriteObserver>,
) -> Result<DeleteOutcome, MutationError> {
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(MutationError::ProjectLoadFailed(loaded.diagnostics));
    };

    let located = find_entity_by_id(&project, entity_id)?;
    let section_key = located.kind.section_key();

    let abs_file = project_root.join(&located.file);
    let original = fs::read_to_string(&abs_file).map_err(|err| {
        MutationError::IoError(format!("failed to read '{}': {err}", located.file))
    })?;

    let updated = delete_section_item(&original, section_key, located.index_in_file_section)
        .map_err(|message| MutationError::InvalidPatch { message })?;

    verify_delete_preservation(
        located.kind,
        &located.file,
        &original,
        &updated,
        located.index_in_file_section,
    )?;

    if let Some(observer) = observer {
        observer.before_write(&located.file, updated.as_bytes());
    }
    atomic_write_file(&abs_file, updated.as_bytes()).map_err(|err| {
        MutationError::IoError(format!("failed to write '{}': {err}", located.file))
    })?;

    Ok(DeleteOutcome {
        entity_id: entity_id.to_string(),
        kind: located.kind,
        file: located.file,
    })
}

fn validate_target_file_path(target_file: &str) -> Result<String, MutationError> {
    let rel = validate_project_yaml_path(target_file)?;
    if rel == ".arction" || rel.starts_with(".arction/") {
        return Err(MutationError::InvalidTargetPath {
            path: target_file.to_string(),
            message: "semantic entities cannot be written under '.arction/'".to_string(),
        });
    }
    Ok(rel)
}

pub fn validate_project_yaml_path(target_file: &str) -> Result<String, MutationError> {
    let trimmed = target_file.trim();
    if trimmed.is_empty() {
        return Err(MutationError::InvalidTargetPath {
            path: target_file.to_string(),
            message: "target file path must not be empty".to_string(),
        });
    }
    let normalized = trimmed.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute() {
        return Err(MutationError::InvalidTargetPath {
            path: target_file.to_string(),
            message: "target file path must be relative to the Architecture Project root"
                .to_string(),
        });
    }
    let mut clean_parts = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => clean_parts.push(part.to_string_lossy().to_string()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(MutationError::InvalidTargetPath {
                    path: target_file.to_string(),
                    message: "target file path must not contain '..' or root prefixes".to_string(),
                });
            }
        }
    }
    if clean_parts.is_empty() {
        return Err(MutationError::InvalidTargetPath {
            path: target_file.to_string(),
            message: "target file path must point to a YAML file".to_string(),
        });
    }
    let rel = clean_parts.join("/");
    let lower = rel.to_ascii_lowercase();
    if !(lower.ends_with(".yaml") || lower.ends_with(".yml")) {
        return Err(MutationError::InvalidTargetPath {
            path: target_file.to_string(),
            message: "target file must have a '.yaml' or '.yml' extension".to_string(),
        });
    }
    Ok(rel)
}

pub fn validate_project_yaml_content(rel: &str, content: &str) -> Result<(), MutationError> {
    let clean = validate_project_yaml_path(rel)?;
    let value: Value =
        serde_yaml_ng::from_str(content).map_err(|err| MutationError::InvalidPatch {
            message: format!("YAML syntax error in '{clean}': {err}"),
        })?;
    if !clean.starts_with(".arction/") {
        check_no_forbidden_visual_keys_in_value(&value)?;
    }
    Ok(())
}

/// Prefer an existing file in the same layer. For empty layers expand ordinary
/// manifest globs into a deterministic filename and check the result against the manifest.
pub fn default_target_file(
    project: &LoadedProject,
    kind: EntityKind,
) -> Result<String, MutationError> {
    if let Some(location) = project
        .entity_locations()
        .into_values()
        .filter(|loc| loc.layer == kind.layer())
        .filter(|loc| validate_target_file_matches_layer(project, kind, &loc.file).is_ok())
        .min_by(|a, b| (a.kind != kind, &a.file).cmp(&(b.kind != kind, &b.file)))
    {
        return Ok(location.file);
    }
    for pattern in layer_patterns_for_kind(project, kind).as_slice_vec() {
        let candidate = pattern
            .replace('\\', "/")
            .replace("**/", "")
            .replace('*', kind.section_key());
        if !candidate.contains(['?', '[', ']'])
            && validate_target_file_path(&candidate).is_ok()
            && validate_target_file_matches_layer(project, kind, &candidate).is_ok()
        {
            return Ok(candidate);
        }
    }
    Err(MutationError::InvalidTargetPath {
        path: kind.section_key().to_string(),
        message: "no unambiguous YAML filename matches the configured layer paths".into(),
    })
}

fn layer_patterns_for_kind(project: &LoadedProject, kind: EntityKind) -> &StringOrVec {
    let paths = &project.manifest.paths;
    match kind {
        EntityKind::Team | EntityKind::Domain => &paths.teams,
        EntityKind::LogicalFunction | EntityKind::Interface => &paths.logical,
        EntityKind::Node => &paths.nodes,
        EntityKind::Network | EntityKind::Link => &paths.networks,
        EntityKind::PowerRail | EntityKind::PowerChannel => &paths.power,
        EntityKind::FunctionAllocation | EntityKind::InterfaceRoute => &paths.allocations,
    }
}

fn validate_target_file_matches_layer(
    project: &LoadedProject,
    kind: EntityKind,
    rel_file: &str,
) -> Result<(), MutationError> {
    let patterns = layer_patterns_for_kind(project, kind).as_slice_vec();
    let opts = glob::MatchOptions {
        require_literal_separator: true,
        ..Default::default()
    };
    let matched = patterns.iter().any(|pat| {
        let norm_pat = pat.replace('\\', "/").trim_start_matches("./").to_string();
        glob::Pattern::new(&norm_pat).is_ok_and(|p| p.matches_with(rel_file, opts))
    });
    if !matched {
        return Err(MutationError::LayerMismatch {
            file: rel_file.to_string(),
            expected_section: kind.section_key().to_string(),
            message: format!(
                "path does not match configured manifest glob patterns ({})",
                patterns.join(", ")
            ),
        });
    }
    Ok(())
}

/// IPC object order is unreliable. Keep each existing port's own order. For a new
/// port prefer an id-first example with the most fields in common, breaking ties
/// in document order so previously appended, alphabetized entries do not take over.
fn order_port_fields(src: &str, node_index: usize, ports: &[Value]) -> Result<Value, MutationError> {
    let doc: Value = serde_yaml_ng::from_str(src).map_err(|err| MutationError::InvalidPatch {
        message: format!("failed to read port field order: {err}"),
    })?;
    let existing = doc["nodes"][node_index]["ports"]
        .as_sequence()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut result = ports.to_vec();
    for port in &mut result {
        let Some(fields) = port.as_mapping_mut() else {
            continue;
        };
        let template = existing
            .iter()
            .rev()
            .filter_map(Value::as_mapping)
            .max_by_key(|old| {
                (
                    old.get("id") == fields.get("id"),
                    old.keys().next().and_then(Value::as_str) == Some("id"),
                    old.keys().filter(|key| fields.contains_key(*key)).count(),
                )
            });
        // Fields absent from the template keep their CommunicationPort positions.
        let mut order = [
            "id", "name", "technology", "phy", "max_bandwidth_mbps", "description",
        ];
        if let Some(template) = template {
            let mut keys = template.keys().filter_map(Value::as_str);
            for slot in &mut order {
                if template.contains_key(*slot) {
                    *slot = keys.next().unwrap_or(*slot);
                }
            }
        }
        let mut ordered = serde_yaml_ng::Mapping::new();
        for key in order {
            if let Some(value) = fields.remove(key) {
                ordered.insert(Value::from(key), value);
            }
        }
        // Keep unknown fields for normal validation and preserve numeric scalar types.
        ordered.extend(std::mem::take(fields));
        *fields = ordered;
    }
    Ok(Value::Sequence(result))
}

/// Apply targeted format- and comment-preserving field patches to an existing entity on disk.
pub fn patch_entity(
    project_root: &Path,
    entity_id: &str,
    patches: &[FieldPatch],
) -> Result<MutationOutcome, MutationError> {
    patch_entity_observed(project_root, entity_id, patches, None)
}

pub fn patch_entity_observed(
    project_root: &Path,
    entity_id: &str,
    patches: &[FieldPatch],
    observer: Option<&dyn WriteObserver>,
) -> Result<MutationOutcome, MutationError> {
    if patches.is_empty() {
        return Err(MutationError::InvalidPatch {
            message: "at least one FieldPatch is required".to_string(),
        });
    }

    for patch in patches {
        validate_patch(patch)?;
    }

    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(MutationError::ProjectLoadFailed(loaded.diagnostics));
    };

    let located = find_entity_by_id(&project, entity_id)?;
    let section_key = located.kind.section_key();

    // Check for empty or duplicate ID if `id` is being renamed
    let mut final_entity_id = entity_id.to_string();
    for patch in patches {
        if patch.path.len() == 1 && patch.path[0] == "id" {
            match &patch.op {
                PatchOp::Set(Value::String(new_id)) => {
                    if new_id.trim().is_empty() {
                        return Err(MutationError::InvalidPatch {
                            message: "entity 'id' must not be empty".to_string(),
                        });
                    }
                    if new_id != entity_id && project.all_entity_ids().contains(new_id) {
                        return Err(MutationError::DuplicateEntityId {
                            entity_id: new_id.clone(),
                        });
                    }
                    final_entity_id = new_id.clone();
                }
                _ => {
                    return Err(MutationError::InvalidPatch {
                        message: "entity 'id' must be set to a string and cannot be removed"
                            .to_string(),
                    });
                }
            }
        }
    }

    let abs_file = project_root.join(&located.file);
    let original = fs::read_to_string(&abs_file).map_err(|err| {
        MutationError::IoError(format!("failed to read '{}': {err}", located.file))
    })?;

    let mut current = original.clone();
    for patch in patches {
        let ordered_ports;
        let val_opt = match &patch.op {
            PatchOp::Set(Value::Sequence(ports))
                if located.kind == EntityKind::Node && patch.path == ["ports"] =>
            {
                ordered_ports = order_port_fields(&current, located.index_in_file_section, ports)?;
                Some(&ordered_ports)
            }
            PatchOp::Set(v) => Some(v),
            PatchOp::Remove => None,
        };
        // A single list patch can use the same sibling-preserving edits as update_entity.
        // Repeated edits to the same field must instead apply to the intermediate document.
        if let ([key], Some(Value::Sequence(items))) = (patch.path.as_slice(), val_opt) {
            if patches.iter().filter(|p| p.path.first() == Some(key)).count() == 1 {
                let old = located.record.to_raw_yaml_value()?;
                if let Some(op) = old.get(key).and_then(Value::as_sequence)
                    .and_then(|previous| plan_incremental_sequence_diff(key, previous, items))
                {
                    apply_diff_ops(&mut current, section_key, located.index_in_file_section, [op])?;
                    continue;
                }
            }
        }
        current = apply_entity_field_edit(
            &current,
            section_key,
            located.index_in_file_section,
            &patch.path,
            val_opt,
        )
        .map_err(|message| MutationError::InvalidPatch { message })?;
    }

    verify_update_preservation(
        located.kind,
        &located.file,
        &original,
        &current,
        located.index_in_file_section,
        &final_entity_id,
    )?;

    if current != original {
        if let Some(observer) = observer {
            observer.before_write(&located.file, current.as_bytes());
        }
        atomic_write_file(&abs_file, current.as_bytes()).map_err(|err| {
            MutationError::IoError(format!("failed to write '{}': {err}", located.file))
        })?;
    }

    let span = load_project(project_root)
        .project
        .and_then(|p| p.entity_location(&final_entity_id))
        .map(|loc| loc.span);

    Ok(MutationOutcome {
        entity_id: final_entity_id,
        kind: located.kind,
        file: located.file,
        span,
    })
}

/// Update an existing entity from a full typed `EntityRecord`, diffing against the current on-disk
/// entity and applying minimal format- and comment-preserving partial edits only to changed fields.
pub fn update_entity(
    project_root: &Path,
    entity: &EntityRecord,
) -> Result<MutationOutcome, MutationError> {
    update_entity_observed(project_root, entity, None)
}

pub fn update_entity_observed(
    project_root: &Path,
    entity: &EntityRecord,
    observer: Option<&dyn WriteObserver>,
) -> Result<MutationOutcome, MutationError> {
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(MutationError::ProjectLoadFailed(loaded.diagnostics));
    };

    let located = find_entity_by_kind_and_id(&project, entity.kind(), entity.id())?;
    let section_key = entity.section_key();

    let old_val = located.record.to_raw_yaml_value()?;
    let new_val = entity.to_raw_yaml_value()?;
    check_no_forbidden_visual_keys_in_value(&new_val)?;

    let abs_file = project_root.join(&located.file);
    let original = fs::read_to_string(&abs_file).map_err(|err| {
        MutationError::IoError(format!("failed to read '{}': {err}", located.file))
    })?;

    let mut current = original.clone();
    apply_minimal_mapping_diff(
        &mut current,
        section_key,
        located.index_in_file_section,
        &old_val,
        &new_val,
    )?;

    verify_update_preservation(
        entity.kind(),
        &located.file,
        &original,
        &current,
        located.index_in_file_section,
        entity.id(),
    )?;

    if current != original {
        if let Some(observer) = observer {
            observer.before_write(&located.file, current.as_bytes());
        }
        atomic_write_file(&abs_file, current.as_bytes()).map_err(|err| {
            MutationError::IoError(format!("failed to write '{}': {err}", located.file))
        })?;
    }

    let span = load_project(project_root)
        .project
        .and_then(|p| p.entity_location(entity.id()))
        .map(|loc| loc.span);

    Ok(MutationOutcome {
        entity_id: entity.id().to_string(),
        kind: entity.kind(),
        file: located.file,
        span,
    })
}

fn apply_minimal_mapping_diff(
    src: &mut String,
    section_key: &str,
    item_index: usize,
    old_val: &Value,
    new_val: &Value,
) -> Result<(), MutationError> {
    let (Value::Mapping(old_map), Value::Mapping(new_map)) = (old_val, new_val) else {
        return Err(MutationError::InvalidPatch {
            message: "expected YAML mappings for entity diff".to_string(),
        });
    };

    let mut ops: Vec<DiffOp> = Vec::new();
    collect_mapping_diff_ops(old_map, new_map, Vec::new(), &mut ops);

    apply_diff_ops(src, section_key, item_index, ops)
}

fn apply_diff_ops(
    src: &mut String,
    section_key: &str,
    item_index: usize,
    ops: impl IntoIterator<Item = DiffOp>,
) -> Result<(), MutationError> {
    for op in ops {
        match op {
            DiffOp::TopLevel { path, value } => {
                *src = apply_entity_field_edit(src, section_key, item_index, &path, value.as_ref())
                    .map_err(|message| MutationError::InvalidPatch { message })?;
            }
            DiffOp::NestedSeqIncremental {
                seq_field,
                delete_indices_desc,
                item_field_edits,
                append_items,
                fallback_value,
            } => {
                let mut candidate = src.clone();
                let mut ok = true;

                for idx in delete_indices_desc {
                    match try_delete_nested_seq_item(
                        &candidate,
                        section_key,
                        item_index,
                        &seq_field,
                        idx,
                    ) {
                        Ok(Some(updated)) => candidate = updated,
                        _ => {
                            ok = false;
                            break;
                        }
                    }
                }

                if ok {
                    for (nested_index, sub_path, value) in item_field_edits {
                        match apply_nested_seq_item_field_edit(
                            &candidate,
                            section_key,
                            item_index,
                            &seq_field,
                            nested_index,
                            &sub_path,
                            value.as_ref(),
                        ) {
                            Ok(updated) => candidate = updated,
                            Err(_) => {
                                ok = false;
                                break;
                            }
                        }
                    }
                }

                if ok {
                    for item in append_items {
                        match try_append_nested_seq_item(
                            &candidate,
                            section_key,
                            item_index,
                            &seq_field,
                            &item,
                        ) {
                            Ok(Some(updated)) => candidate = updated,
                            _ => {
                                ok = false;
                                break;
                            }
                        }
                    }
                }

                if ok {
                    *src = candidate;
                } else {
                    *src = apply_entity_field_edit(
                        src,
                        section_key,
                        item_index,
                        &[seq_field],
                        Some(&fallback_value),
                    )
                    .map_err(|message| MutationError::InvalidPatch { message })?;
                }
            }
        }
    }

    Ok(())
}

enum DiffOp {
    TopLevel {
        path: Vec<String>,
        value: Option<Value>,
    },
    NestedSeqIncremental {
        seq_field: String,
        delete_indices_desc: Vec<usize>,
        item_field_edits: Vec<(usize, Vec<String>, Option<Value>)>,
        append_items: Vec<Value>,
        fallback_value: Value,
    },
}

fn is_empty_container(val: &Value) -> bool {
    match val {
        Value::Sequence(s) => s.is_empty(),
        Value::Mapping(m) => m.is_empty(),
        Value::Null => true,
        _ => false,
    }
}

fn collect_mapping_diff_ops(
    old_map: &serde_yaml_ng::Mapping,
    new_map: &serde_yaml_ng::Mapping,
    prefix: Vec<String>,
    ops: &mut Vec<DiffOp>,
) {
    // Removed keys
    for (k, _old_v) in old_map {
        if !new_map.contains_key(k) {
            if let Value::String(ks) = k {
                let mut path = prefix.clone();
                path.push(ks.clone());
                ops.push(DiffOp::TopLevel { path, value: None });
            }
        }
    }

    // Added or modified keys
    for (k, new_v) in new_map {
        let Value::String(ks) = k else {
            continue;
        };
        let mut path = prefix.clone();
        path.push(ks.clone());

        match old_map.get(k) {
            None => {
                let cleaned = prune_empty_defaults(new_v.clone());
                if !is_empty_container(&cleaned) || matches!(new_v, Value::Mapping(_)) {
                    let value_to_write = if is_empty_container(&cleaned) {
                        new_v.clone()
                    } else {
                        cleaned
                    };
                    ops.push(DiffOp::TopLevel {
                        path,
                        value: Some(value_to_write),
                    });
                }
            }
            Some(old_v) => {
                if yaml_values_equal(old_v, new_v) {
                    continue;
                }
                match (old_v, new_v) {
                    (Value::Mapping(om), Value::Mapping(nm)) => {
                        if om.is_empty() && nm.is_empty() {
                            continue;
                        }
                        if !om.is_empty() && nm.is_empty() {
                            ops.push(DiffOp::TopLevel { path, value: None });
                            continue;
                        }
                        if om.is_empty() && !nm.is_empty() {
                            let cleaned = prune_empty_defaults(new_v.clone());
                            if !is_empty_container(&cleaned) {
                                ops.push(DiffOp::TopLevel {
                                    path,
                                    value: Some(cleaned),
                                });
                            }
                            continue;
                        }
                        collect_mapping_diff_ops(om, nm, path, ops);
                    }
                    (Value::Sequence(os), Value::Sequence(ns)) => {
                        if os.is_empty() && ns.is_empty() {
                            continue;
                        }
                        if !os.is_empty() && ns.is_empty() {
                            ops.push(DiffOp::TopLevel { path, value: None });
                            continue;
                        }
                        if prefix.is_empty() && !os.is_empty() {
                            if let Some(inc_op) = plan_incremental_sequence_diff(ks, os, ns) {
                                ops.push(inc_op);
                                continue;
                            }
                        }
                        ops.push(DiffOp::TopLevel {
                            path,
                            value: Some(prune_empty_defaults(new_v.clone())),
                        });
                    }
                    _ => {
                        ops.push(DiffOp::TopLevel {
                            path,
                            value: Some(prune_empty_defaults(new_v.clone())),
                        });
                    }
                }
            }
        }
    }
}

/// Plan an incremental (delete-removed / patch-modified / append-new) edit for a top-level
/// sequence field (`partitions`, `ports`, `consumers`, `targets`, `path`) so untouched sibling
/// items keep their comments and formatting.
fn plan_incremental_sequence_diff(
    seq_field: &str,
    old_seq: &[Value],
    new_seq: &[Value],
) -> Option<DiffOp> {
    let fallback_value = prune_empty_defaults(Value::Sequence(new_seq.to_vec()));

    // Case 1: Keyed mapping sequence (items each have a unique string `id`)
    if let (Some(old_ids), Some(new_ids)) = (
        extract_unique_mapping_ids(old_seq),
        extract_unique_mapping_ids(new_seq),
    ) {
        let new_id_set: BTreeSet<&str> = new_ids.iter().map(String::as_str).collect();
        let old_id_set: BTreeSet<&str> = old_ids.iter().map(String::as_str).collect();

        // Surviving items must stay in the same relative order, and newly added items must be
        // appended after all surviving items.
        let surviving_old: Vec<(usize, &str)> = old_ids
            .iter()
            .enumerate()
            .filter(|(_, id)| new_id_set.contains(id.as_str()))
            .map(|(i, id)| (i, id.as_str()))
            .collect();

        if surviving_old.is_empty() {
            return None;
        }

        let surviving_new_prefix_matches = new_ids.len() >= surviving_old.len()
            && new_ids
                .iter()
                .zip(surviving_old.iter())
                .all(|(nid, (_, oid))| nid.as_str() == *oid)
            && new_ids[surviving_old.len()..]
                .iter()
                .all(|nid| !old_id_set.contains(nid.as_str()));

        if !surviving_new_prefix_matches {
            return None;
        }

        let mut delete_indices_desc: Vec<usize> = old_ids
            .iter()
            .enumerate()
            .filter(|(_, id)| !new_id_set.contains(id.as_str()))
            .map(|(i, _)| i)
            .collect();
        delete_indices_desc.sort_unstable_by(|a, b| b.cmp(a));

        let mut item_field_edits = Vec::new();
        for (post_delete_idx, (old_idx, _)) in surviving_old.iter().enumerate() {
            let oi = &old_seq[*old_idx];
            let ni = &new_seq[post_delete_idx];
            if yaml_values_equal(oi, ni) {
                continue;
            }
            if let (Value::Mapping(oim), Value::Mapping(nim)) = (oi, ni) {
                let mut nested_ops = Vec::new();
                collect_mapping_diff_ops(oim, nim, Vec::new(), &mut nested_ops);
                for n_op in nested_ops {
                    if let DiffOp::TopLevel { path, value } = n_op {
                        item_field_edits.push((post_delete_idx, path, value));
                    } else {
                        return None;
                    }
                }
            }
        }

        let append_items: Vec<Value> = new_seq[surviving_old.len()..]
            .iter()
            .cloned()
            .map(prune_empty_defaults)
            .collect();

        return Some(DiffOp::NestedSeqIncremental {
            seq_field: seq_field.to_string(),
            delete_indices_desc,
            item_field_edits,
            append_items,
            fallback_value,
        });
    }

    // Case 2: Scalar sequence (e.g., `consumers`, `targets`, `path`)
    let all_scalar = |seq: &[Value]| {
        seq.iter()
            .all(|v| matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_)))
    };
    if all_scalar(old_seq) && all_scalar(new_seq) {
        // Match the longest prefix of `new_seq` that appears as an in-order subsequence of `old_seq`
        let mut matched_old_indices = Vec::new();
        let mut old_cursor = 0usize;
        let mut new_cursor = 0usize;
        while new_cursor < new_seq.len() && old_cursor < old_seq.len() {
            if let Some(rel_pos) = old_seq[old_cursor..]
                .iter()
                .position(|ov| yaml_values_equal(ov, &new_seq[new_cursor]))
            {
                let abs_pos = old_cursor + rel_pos;
                matched_old_indices.push(abs_pos);
                old_cursor = abs_pos + 1;
                new_cursor += 1;
            } else {
                break;
            }
        }

        if matched_old_indices.is_empty() {
            return None;
        }
        // Only apply incremental ops if no remaining new items are reordered old items
        let matched_set: BTreeSet<usize> = matched_old_indices.iter().copied().collect();
        let mut delete_indices_desc: Vec<usize> = (0..old_seq.len())
            .filter(|i| !matched_set.contains(i))
            .collect();
        delete_indices_desc.sort_unstable_by(|a, b| b.cmp(a));
        let append_items: Vec<Value> = new_seq[new_cursor..].to_vec();

        return Some(DiffOp::NestedSeqIncremental {
            seq_field: seq_field.to_string(),
            delete_indices_desc,
            item_field_edits: Vec::new(),
            append_items,
            fallback_value,
        });
    }

    None
}

fn extract_unique_mapping_ids(seq: &[Value]) -> Option<Vec<String>> {
    if seq.is_empty() {
        return None;
    }
    let id_key = Value::String("id".to_string());
    let mut ids = Vec::with_capacity(seq.len());
    let mut seen = BTreeSet::new();
    for item in seq {
        let Value::Mapping(map) = item else {
            return None;
        };
        let Some(Value::String(id)) = map.get(&id_key) else {
            return None;
        };
        if !seen.insert(id.clone()) {
            return None;
        }
        ids.push(id.clone());
    }
    Some(ids)
}

fn yaml_values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => {
            if let (Some(fa), Some(fb)) = (na.as_f64(), nb.as_f64()) {
                fa == fb
            } else {
                na == nb
            }
        }
        (Value::Sequence(sa), Value::Sequence(sb)) => {
            sa.len() == sb.len() && sa.iter().zip(sb.iter()).all(|(x, y)| yaml_values_equal(x, y))
        }
        (Value::Mapping(ma), Value::Mapping(mb)) => {
            ma.len() == mb.len()
                && ma
                    .iter()
                    .all(|(k, va)| mb.get(k).is_some_and(|vb| yaml_values_equal(va, vb)))
        }
        _ => a == b,
    }
}

fn prune_null_values(val: Value) -> Value {
    match val {
        Value::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                let pruned = prune_null_values(v);
                if !matches!(pruned, Value::Null) {
                    out.insert(k, pruned);
                }
            }
            Value::Mapping(out)
        }
        Value::Sequence(seq) => Value::Sequence(seq.into_iter().map(prune_null_values).collect()),
        other => other,
    }
}

fn prune_empty_defaults(val: Value) -> Value {
    match val {
        Value::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                let pruned = prune_empty_defaults(v);
                let is_empty = match &pruned {
                    Value::Null => true,
                    Value::Sequence(s) => s.is_empty(),
                    Value::Mapping(m) => m.is_empty(),
                    _ => false,
                };
                if !is_empty {
                    out.insert(k, pruned);
                }
            }
            Value::Mapping(out)
        }
        Value::Sequence(seq) => Value::Sequence(seq.into_iter().map(prune_empty_defaults).collect()),
        other => other,
    }
}

fn validate_patch(patch: &FieldPatch) -> Result<(), MutationError> {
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
        EntityKind::FunctionAllocation | EntityKind::InterfaceRoute => {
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
        }
    }
    Ok(sections)
}

fn verify_create_preservation(
    kind: EntityKind,
    rel_file: &str,
    original: &str,
    updated: &str,
    new_id: &str,
) -> Result<(), MutationError> {
    let before = extract_layer_file_section_ids(kind, rel_file, original)?;
    let after = extract_layer_file_section_ids(kind, rel_file, updated)?;
    let target_section = kind.section_key();

    for (section, before_ids) in &before {
        let after_ids = after.get(section).cloned().unwrap_or_default();
        if *section == target_section {
            let mut expected = before_ids.clone();
            expected.push(new_id.to_string());
            if after_ids != expected {
                return Err(MutationError::SchemaValidationFailed {
                    file: rel_file.to_string(),
                    message: format!(
                        "create integrity check failed for section '{section}': expected {expected:?}, got {after_ids:?}"
                    ),
                });
            }
        } else if after_ids != *before_ids {
            return Err(MutationError::SchemaValidationFailed {
                file: rel_file.to_string(),
                message: format!(
                    "create integrity check failed: unrelated section '{section}' changed"
                ),
            });
        }
    }
    Ok(())
}

fn verify_delete_preservation(
    kind: EntityKind,
    rel_file: &str,
    original: &str,
    updated: &str,
    deleted_index: usize,
) -> Result<(), MutationError> {
    let before = extract_layer_file_section_ids(kind, rel_file, original)?;
    let after = extract_layer_file_section_ids(kind, rel_file, updated)?;
    let target_section = kind.section_key();

    for (section, before_ids) in &before {
        let after_ids = after.get(section).cloned().unwrap_or_default();
        if *section == target_section {
            let mut expected = before_ids.clone();
            if deleted_index < expected.len() {
                expected.remove(deleted_index);
            }
            if after_ids != expected {
                return Err(MutationError::SchemaValidationFailed {
                    file: rel_file.to_string(),
                    message: format!(
                        "delete integrity check failed for section '{section}': expected {expected:?}, got {after_ids:?}"
                    ),
                });
            }
        } else if after_ids != *before_ids {
            return Err(MutationError::SchemaValidationFailed {
                file: rel_file.to_string(),
                message: format!(
                    "delete integrity check failed: unrelated section '{section}' changed"
                ),
            });
        }
    }
    Ok(())
}

fn verify_update_preservation(
    kind: EntityKind,
    rel_file: &str,
    original: &str,
    updated: &str,
    target_index: usize,
    final_id: &str,
) -> Result<(), MutationError> {
    let before = extract_layer_file_section_ids(kind, rel_file, original)?;
    let after = extract_layer_file_section_ids(kind, rel_file, updated)?;
    let target_section = kind.section_key();

    for (section, before_ids) in &before {
        let after_ids = after.get(section).cloned().unwrap_or_default();
        if *section == target_section {
            let mut expected = before_ids.clone();
            if let Some(slot) = expected.get_mut(target_index) {
                *slot = final_id.to_string();
            }
            if after_ids != expected {
                return Err(MutationError::SchemaValidationFailed {
                    file: rel_file.to_string(),
                    message: format!(
                        "update integrity check failed for section '{section}': expected {expected:?}, got {after_ids:?}"
                    ),
                });
            }
        } else if after_ids != *before_ids {
            return Err(MutationError::SchemaValidationFailed {
                file: rel_file.to_string(),
                message: format!(
                    "update integrity check failed: unrelated section '{section}' changed"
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

fn find_entity_by_kind_and_id(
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
    };

    found.ok_or_else(|| MutationError::EntityNotFound {
        entity_id: entity_id.to_string(),
    })
}

fn find_entity_by_id(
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
