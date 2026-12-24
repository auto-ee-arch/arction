use crate::diagnostics::Diagnostic;
use crate::diff::EntityKind;
use crate::loader::load_project;
use crate::model::{
    AllocationsFile, Domain, FunctionAllocation, Interface, InterfaceRoute, Link, LoadedProject,
    LogicalFile, LogicalFunction, Network, NetworksFile, Node, NodesFile, PowerChannel, PowerFile,
    PowerRail, SourceSpan, Sourced, StringOrVec, Team, TeamsFile,
};
use crate::yaml_edit::{
    append_section_item, apply_entity_field_edit, apply_nested_seq_item_field_edit,
    delete_section_item,
};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Value;
use std::collections::BTreeSet;
use std::fmt;
use std::fs;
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
        section_key_for_kind(self.kind())
    }

    pub(crate) fn to_clean_yaml_value(&self) -> Result<Value, MutationError> {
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
        Ok(prune_empty_defaults(raw))
    }
}

pub(crate) fn section_key_for_kind(kind: EntityKind) -> &'static str {
    match kind {
        EntityKind::Team => "teams",
        EntityKind::Domain => "domains",
        EntityKind::LogicalFunction => "functions",
        EntityKind::Interface => "interfaces",
        EntityKind::Node => "nodes",
        EntityKind::Network => "networks",
        EntityKind::Link => "links",
        EntityKind::PowerRail => "power_rails",
        EntityKind::PowerChannel => "power_channels",
        EntityKind::FunctionAllocation => "function_allocations",
        EntityKind::InterfaceRoute => "interface_routes",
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

/// Create a new architecture entity in `target_file` (relative to `project_root`) using format-
/// and comment-preserving YAML insertion.
pub fn create_entity(
    project_root: &Path,
    target_file: &str,
    entity: &EntityRecord,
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
    if collect_all_entity_ids(&project).contains(entity.id()) {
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

    validate_layer_yaml_roundtrip(entity.kind(), &normalized_rel, &updated)?;

    if let Some(parent) = abs_file.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| {
                MutationError::IoError(format!(
                    "failed to create directory '{}': {err}",
                    parent.display()
                ))
            })?;
        }
    }
    fs::write(&abs_file, &updated).map_err(|err| {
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
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(MutationError::ProjectLoadFailed(loaded.diagnostics));
    };

    let located = find_entity_by_id(&project, entity_id)?;
    let section_key = section_key_for_kind(located.kind);

    let abs_file = project_root.join(&located.file);
    let original = fs::read_to_string(&abs_file).map_err(|err| {
        MutationError::IoError(format!("failed to read '{}': {err}", located.file))
    })?;

    let updated = delete_section_item(&original, section_key, located.index_in_file_section)
        .map_err(|message| MutationError::InvalidPatch { message })?;

    validate_layer_yaml_roundtrip(located.kind, &located.file, &updated)?;

    fs::write(&abs_file, &updated).map_err(|err| {
        MutationError::IoError(format!("failed to write '{}': {err}", located.file))
    })?;

    Ok(DeleteOutcome {
        entity_id: entity_id.to_string(),
        kind: located.kind,
        file: located.file,
    })
}

fn validate_target_file_path(target_file: &str) -> Result<String, MutationError> {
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
    if rel == ".arction" || rel.starts_with(".arction/") {
        return Err(MutationError::InvalidTargetPath {
            path: target_file.to_string(),
            message: "semantic entities cannot be written under '.arction/'".to_string(),
        });
    }
    let lower = rel.to_ascii_lowercase();
    if !(lower.ends_with(".yaml") || lower.ends_with(".yml")) {
        return Err(MutationError::InvalidTargetPath {
            path: target_file.to_string(),
            message: "target file must have a '.yaml' or '.yml' extension".to_string(),
        });
    }
    Ok(rel)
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
    let matched = patterns.iter().any(|pat| {
        let norm_pat = pat.replace('\\', "/").trim_start_matches("./").to_string();
        glob::Pattern::new(&norm_pat).is_ok_and(|p| p.matches(rel_file))
    });
    if !matched {
        return Err(MutationError::LayerMismatch {
            file: rel_file.to_string(),
            expected_section: section_key_for_kind(kind).to_string(),
            message: format!(
                "path does not match configured manifest glob patterns ({})",
                patterns.join(", ")
            ),
        });
    }
    Ok(())
}

/// Apply targeted format- and comment-preserving field patches to an existing entity on disk.
pub fn patch_entity(
    project_root: &Path,
    entity_id: &str,
    patches: &[FieldPatch],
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
    let section_key = section_key_for_kind(located.kind);

    // Check for duplicate ID if `id` is being renamed
    let mut final_entity_id = entity_id.to_string();
    for patch in patches {
        if patch.path.len() == 1 && patch.path[0] == "id" {
            match &patch.op {
                PatchOp::Set(Value::String(new_id)) => {
                    if new_id != entity_id && collect_all_entity_ids(&project).contains(new_id) {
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
        let val_opt = match &patch.op {
            PatchOp::Set(v) => Some(v),
            PatchOp::Remove => None,
        };
        current = apply_entity_field_edit(
            &current,
            section_key,
            located.index_in_file_section,
            &patch.path,
            val_opt,
        )
        .map_err(|message| MutationError::InvalidPatch { message })?;
    }

    validate_layer_yaml_roundtrip(located.kind, &located.file, &current)?;

    if current != original {
        fs::write(&abs_file, &current).map_err(|err| {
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
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(MutationError::ProjectLoadFailed(loaded.diagnostics));
    };

    let located = find_entity_by_kind_and_id(&project, entity.kind(), entity.id())?;
    let section_key = entity.section_key();

    let old_val = located.record.to_clean_yaml_value()?;
    let new_val = entity.to_clean_yaml_value()?;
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

    validate_layer_yaml_roundtrip(entity.kind(), &located.file, &current)?;

    if current != original {
        fs::write(&abs_file, &current).map_err(|err| {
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

    for op in ops {
        match op {
            DiffOp::TopLevel { path, value } => {
                *src = apply_entity_field_edit(src, section_key, item_index, &path, value.as_ref())
                    .map_err(|message| MutationError::InvalidPatch { message })?;
            }
            DiffOp::NestedSeqItem {
                seq_field,
                nested_index,
                sub_path,
                value,
            } => {
                *src = apply_nested_seq_item_field_edit(
                    src,
                    section_key,
                    item_index,
                    &seq_field,
                    nested_index,
                    &sub_path,
                    value.as_ref(),
                )
                .map_err(|message| MutationError::InvalidPatch { message })?;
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
    NestedSeqItem {
        seq_field: String,
        nested_index: usize,
        sub_path: Vec<String>,
        value: Option<Value>,
    },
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
                ops.push(DiffOp::TopLevel {
                    path,
                    value: Some(new_v.clone()),
                });
            }
            Some(old_v) => {
                if yaml_values_equal(old_v, new_v) {
                    continue;
                }
                match (old_v, new_v) {
                    (Value::Mapping(om), Value::Mapping(nm)) => {
                        collect_mapping_diff_ops(om, nm, path, ops);
                    }
                    (Value::Sequence(os), Value::Sequence(ns))
                        if prefix.is_empty() && same_keyed_mapping_sequence_ids(os, ns) =>
                    {
                        for (idx, (oi, ni)) in os.iter().zip(ns.iter()).enumerate() {
                            if yaml_values_equal(oi, ni) {
                                continue;
                            }
                            if let (Value::Mapping(oim), Value::Mapping(nim)) = (oi, ni) {
                                let mut nested_ops = Vec::new();
                                collect_mapping_diff_ops(oim, nim, Vec::new(), &mut nested_ops);
                                for n_op in nested_ops {
                                    if let DiffOp::TopLevel {
                                        path: sub_path,
                                        value,
                                    } = n_op
                                    {
                                        ops.push(DiffOp::NestedSeqItem {
                                            seq_field: ks.clone(),
                                            nested_index: idx,
                                            sub_path,
                                            value,
                                        });
                                    }
                                }
                            }
                        }
                    }
                    _ => {
                        ops.push(DiffOp::TopLevel {
                            path,
                            value: Some(new_v.clone()),
                        });
                    }
                }
            }
        }
    }
}

fn same_keyed_mapping_sequence_ids(old_seq: &[Value], new_seq: &[Value]) -> bool {
    if old_seq.is_empty() || old_seq.len() != new_seq.len() {
        return false;
    }
    let id_key = Value::String("id".to_string());
    old_seq.iter().zip(new_seq.iter()).all(|(a, b)| {
        let (Value::Mapping(am), Value::Mapping(bm)) = (a, b) else {
            return false;
        };
        match (am.get(&id_key), bm.get(&id_key)) {
            (Some(Value::String(ai)), Some(Value::String(bi))) => ai == bi,
            _ => false,
        }
    })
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
        _ => Ok(()),
    }
}

pub(crate) fn validate_layer_yaml_roundtrip(
    kind: EntityKind,
    rel_file: &str,
    yaml: &str,
) -> Result<(), MutationError> {
    let err_map = |err: serde_yaml_ng::Error| MutationError::SchemaValidationFailed {
        file: rel_file.to_string(),
        message: err.to_string(),
    };
    match kind {
        EntityKind::Team | EntityKind::Domain => {
            serde_yaml_ng::from_str::<Option<TeamsFile>>(yaml).map_err(err_map)?;
        }
        EntityKind::LogicalFunction | EntityKind::Interface => {
            serde_yaml_ng::from_str::<Option<LogicalFile>>(yaml).map_err(err_map)?;
        }
        EntityKind::Node => {
            serde_yaml_ng::from_str::<Option<NodesFile>>(yaml).map_err(err_map)?;
        }
        EntityKind::Network | EntityKind::Link => {
            serde_yaml_ng::from_str::<Option<NetworksFile>>(yaml).map_err(err_map)?;
        }
        EntityKind::PowerRail | EntityKind::PowerChannel => {
            serde_yaml_ng::from_str::<Option<PowerFile>>(yaml).map_err(err_map)?;
        }
        EntityKind::FunctionAllocation | EntityKind::InterfaceRoute => {
            serde_yaml_ng::from_str::<Option<AllocationsFile>>(yaml).map_err(err_map)?;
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
    let mut per_file_counts = std::collections::BTreeMap::<&str, usize>::new();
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
    let all_kinds = [
        EntityKind::Team,
        EntityKind::Domain,
        EntityKind::LogicalFunction,
        EntityKind::Interface,
        EntityKind::Node,
        EntityKind::Network,
        EntityKind::Link,
        EntityKind::PowerRail,
        EntityKind::PowerChannel,
        EntityKind::FunctionAllocation,
        EntityKind::InterfaceRoute,
    ];
    for kind in all_kinds {
        if let Ok(located) = find_entity_by_kind_and_id(project, kind, entity_id) {
            return Ok(located);
        }
    }
    Err(MutationError::EntityNotFound {
        entity_id: entity_id.to_string(),
    })
}

pub(crate) fn collect_all_entity_ids(project: &LoadedProject) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    for s in &project.teams {
        ids.insert(s.item.id.clone());
    }
    for s in &project.domains {
        ids.insert(s.item.id.clone());
    }
    for s in &project.functions {
        ids.insert(s.item.id.clone());
    }
    for s in &project.interfaces {
        ids.insert(s.item.id.clone());
    }
    for s in &project.nodes {
        ids.insert(s.item.id.clone());
    }
    for s in &project.networks {
        ids.insert(s.item.id.clone());
    }
    for s in &project.links {
        ids.insert(s.item.id.clone());
    }
    for s in &project.power_rails {
        ids.insert(s.item.id.clone());
    }
    for s in &project.power_channels {
        ids.insert(s.item.id.clone());
    }
    for s in &project.function_allocations {
        ids.insert(s.item.id.clone());
    }
    for s in &project.interface_routes {
        ids.insert(s.item.id.clone());
    }
    ids
}
