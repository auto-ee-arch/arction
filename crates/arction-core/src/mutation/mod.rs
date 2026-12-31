mod diff;
mod paths;
mod verify;

pub use paths::{default_target_file, validate_project_yaml_content, validate_project_yaml_path};
pub(crate) use paths::{validate_target_file_matches_layer, validate_target_file_path};
pub(crate) use diff::prune_empty_defaults;
pub(crate) use verify::check_no_forbidden_visual_keys_in_value;

use crate::problems::Problem;
use crate::loader::load_project;
use crate::model::{
    DiagnosticRoute, Domain, EntityKind, FunctionAllocation, Interface, InterfaceRoute, Link,
    LogicalFunction, Network, Node, PowerChannel, PowerRail, SourceSpan, Team,
};
use crate::yaml_cst::extract_section_item_spans;
use crate::yaml_edit::{
    append_section_item, apply_document_field_edit, apply_entity_field_edit, delete_section_item,
};
use diff::{
    apply_diff_ops, apply_minimal_mapping_diff, collect_mapping_diff_ops, order_port_fields,
    plan_incremental_sequence_diff, prune_null_values,
};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Value;
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::Path;
use verify::{
    find_entity_by_id, find_entity_by_kind_and_id, validate_patch, verify_section_preservation,
    PreservationExpectation,
};

#[derive(Debug, Clone)]
pub enum EntityRecord {
    Team(Team),
    Domain(Domain),
    LogicalFunction(LogicalFunction),
    Interface(Interface),
    Pdu(crate::model::Pdu),
    Frame(crate::model::Frame),
    ScheduleTable(crate::model::ScheduleTable),
    SocketConnection(crate::model::SocketConnection),
    ServiceBinding(crate::model::ServiceBinding),
    Node(Node),
    Network(Network),
    Link(Link),
    PowerRail(PowerRail),
    PowerChannel(PowerChannel),
    FunctionAllocation(FunctionAllocation),
    InterfaceRoute(InterfaceRoute),
    DiagnosticRoute(DiagnosticRoute),
}

impl EntityRecord {
    pub fn id(&self) -> &str {
        match self {
            Self::Team(v) => &v.id,
            Self::Domain(v) => &v.id,
            Self::LogicalFunction(v) => &v.id,
            Self::Interface(v) => &v.id,
            Self::Pdu(v) => &v.id,
            Self::Frame(v) => &v.id,
            Self::ScheduleTable(v) => &v.id,
            Self::SocketConnection(v) => &v.id,
            Self::ServiceBinding(v) => &v.id,
            Self::Node(v) => &v.id,
            Self::Network(v) => &v.id,
            Self::Link(v) => &v.id,
            Self::PowerRail(v) => &v.id,
            Self::PowerChannel(v) => &v.id,
            Self::FunctionAllocation(v) => &v.id,
            Self::InterfaceRoute(v) => &v.id,
            Self::DiagnosticRoute(v) => &v.id,
        }
    }

    pub fn kind(&self) -> EntityKind {
        match self {
            Self::Team(_) => EntityKind::Team,
            Self::Domain(_) => EntityKind::Domain,
            Self::LogicalFunction(_) => EntityKind::LogicalFunction,
            Self::Interface(_) => EntityKind::Interface,
            Self::Pdu(_) => EntityKind::Pdu,
            Self::Frame(_) => EntityKind::Frame,
            Self::ScheduleTable(_) => EntityKind::ScheduleTable,
            Self::SocketConnection(_) => EntityKind::SocketConnection,
            Self::ServiceBinding(_) => EntityKind::ServiceBinding,
            Self::Node(_) => EntityKind::Node,
            Self::Network(_) => EntityKind::Network,
            Self::Link(_) => EntityKind::Link,
            Self::PowerRail(_) => EntityKind::PowerRail,
            Self::PowerChannel(_) => EntityKind::PowerChannel,
            Self::FunctionAllocation(_) => EntityKind::FunctionAllocation,
            Self::InterfaceRoute(_) => EntityKind::InterfaceRoute,
            Self::DiagnosticRoute(_) => EntityKind::DiagnosticRoute,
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
            Self::Pdu(v) => serde_yaml_ng::to_value(v),
            Self::Frame(v) => serde_yaml_ng::to_value(v),
            Self::ScheduleTable(v) => serde_yaml_ng::to_value(v),
            Self::SocketConnection(v) => serde_yaml_ng::to_value(v),
            Self::ServiceBinding(v) => serde_yaml_ng::to_value(v),
            Self::Node(v) => serde_yaml_ng::to_value(v),
            Self::Network(v) => serde_yaml_ng::to_value(v),
            Self::Link(v) => serde_yaml_ng::to_value(v),
            Self::PowerRail(v) => serde_yaml_ng::to_value(v),
            Self::PowerChannel(v) => serde_yaml_ng::to_value(v),
            Self::FunctionAllocation(v) => serde_yaml_ng::to_value(v),
            Self::InterfaceRoute(v) => serde_yaml_ng::to_value(v),
            Self::DiagnosticRoute(v) => serde_yaml_ng::to_value(v),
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
    pub source_rows: Option<Vec<Option<usize>>>,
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
            source_rows: None,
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
            source_rows: None,
        }
    }

    pub fn with_source_rows(mut self, rows: Vec<Option<usize>>) -> Self {
        self.source_rows = Some(rows);
        self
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
    ProjectLoadFailed(Vec<Problem>),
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
            Self::ProjectLoadFailed(problems) => {
                write!(
                    f,
                    "failed to load Architecture Project ({} problems)",
                    problems.len()
                )
            }
            Self::EntityNotFound { entity_id } => {
                write!(f, "entity '{entity_id}' not found in Architecture Project")
            }
            Self::DuplicateEntityId { entity_id } => {
                write!(
                    f,
                    "entity id '{entity_id}' already exists in Architecture Project"
                )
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
                write!(
                    f,
                    "mutated YAML in '{file}' failed schema validation: {message}"
                )
            }
            Self::IoError(msg) => write!(f, "I/O error: {msg}"),
        }
    }
}

impl std::error::Error for MutationError {}

/// A desktop watcher can register the exact output before any on-disk change.
/// File names are project relative, including for custom layout paths.
pub trait WriteObserver {
    fn before_write(&self, file: &str, content: &[u8]);
    fn before_remove(&self, file: &str);
}

/// Atomically write `bytes` to `target` using a same-directory `.tmp` file and rename so readers
/// never observe partial/truncated YAML files on disk.
pub fn atomic_write_file(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    atomic_write_checked(target, bytes, || Ok(()))
}

pub(crate) fn atomic_write_checked(
    target: &Path,
    bytes: &[u8],
    check: impl FnOnce() -> std::io::Result<()>,
) -> std::io::Result<()> {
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
    check()?;
    tmp.persist(target).map_err(|err| err.error)?;
    Ok(())
}

fn span_in_section(yaml: &str, section_key: &str, item_index: Option<usize>) -> Option<SourceSpan> {
    let spans = extract_section_item_spans(yaml);
    let section_spans = spans.get(section_key)?;
    match item_index {
        Some(idx) => section_spans.get(idx).copied(),
        None => section_spans.last().copied(),
    }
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
        return Err(MutationError::ProjectLoadFailed(loaded.problems));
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

    verify_section_preservation(
        entity.kind(),
        &normalized_rel,
        &original,
        &updated,
        PreservationExpectation::Create {
            new_id: entity.id(),
        },
    )?;

    if let Some(observer) = observer {
        observer.before_write(&normalized_rel, updated.as_bytes());
    }
    atomic_write_file(&abs_file, updated.as_bytes()).map_err(|err| {
        MutationError::IoError(format!("failed to write '{normalized_rel}': {err}"))
    })?;

    let span = span_in_section(&updated, entity.section_key(), None);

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
        return Err(MutationError::ProjectLoadFailed(loaded.problems));
    };

    let located = find_entity_by_id(&project, entity_id)?;
    let section_key = located.kind.section_key();

    let abs_file = project_root.join(&located.file);
    let original = fs::read_to_string(&abs_file).map_err(|err| {
        MutationError::IoError(format!("failed to read '{}': {err}", located.file))
    })?;

    let updated = delete_section_item(&original, section_key, located.index_in_file_section)
        .map_err(|message| MutationError::InvalidPatch { message })?;

    verify_section_preservation(
        located.kind,
        &located.file,
        &original,
        &updated,
        PreservationExpectation::Delete {
            index: located.index_in_file_section,
        },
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
    patch_entity_with_pdu_guard(project_root, entity_id, patches, observer, None)
}

/// Original PDU and the source row of each draft mapping (None for additions).
pub struct PduLayoutGuard<'a> {
    pub original: &'a crate::model::Pdu,
    pub mapping_rows: Option<&'a [Option<usize>]>,
}

/// Compare the editor's opening snapshot with the same YAML used for the patch.
pub fn patch_entity_with_pdu_guard(
    project_root: &Path,
    entity_id: &str,
    patches: &[FieldPatch],
    observer: Option<&dyn WriteObserver>,
    guard: Option<PduLayoutGuard<'_>>,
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
        return Err(MutationError::ProjectLoadFailed(loaded.problems));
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

    const CONFLICT: &str = "PDU changed on disk. Reopen Bit Layout to load the latest version.";
    if let Some(expected) = &guard {
        let mut file: crate::model::CommunicationFile = serde_yaml_ng::from_str(&original)
            .map_err(|err| MutationError::SchemaValidationFailed {
                file: located.file.clone(),
                message: err.to_string(),
            })?;
        let actual = file
            .pdus
            .get_mut(located.index_in_file_section)
            .ok_or_else(|| MutationError::InvalidPatch {
                message: CONFLICT.into(),
            })?;
        // The desktop bundle includes the inherited producer domain.
        actual.domain = project.signal_index().pdu_domain(actual).map(str::to_owned);
        if actual != expected.original {
            return Err(MutationError::InvalidPatch {
                message: CONFLICT.into(),
            });
        }
    }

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
        // A single list or mapping patch can use the same sibling-preserving edits as
        // update_entity. Repeated edits to the same field must instead apply to the intermediate
        // document.
        if let ([key], Some(Value::Sequence(items))) = (patch.path.as_slice(), val_opt) {
            if patches.iter().filter(|p| p.path.first() == Some(key)).count() == 1 {
                let rows = patch
                    .source_rows
                    .as_deref()
                    .or_else(|| guard.as_ref().and_then(|g| g.mapping_rows));
                let old = located.record.to_raw_yaml_value()?;
                if let Some(op) = old
                    .get(key)
                    .and_then(Value::as_sequence)
                    .and_then(|previous| {
                        plan_incremental_sequence_diff(&patch.path, previous, items, rows)
                    })
                {
                    apply_diff_ops(&mut current, section_key, located.index_in_file_section, [op])?;
                    continue;
                }
            }
        }
        if let ([key], Some(Value::Mapping(new_map))) = (patch.path.as_slice(), val_opt) {
            if patches.iter().filter(|p| p.path.first() == Some(key)).count() == 1 {
                let old = located.record.to_raw_yaml_value()?;
                if let Some(Value::Mapping(old_map)) = old.get(key) {
                    let mut ops = Vec::new();
                    collect_mapping_diff_ops(old_map, new_map, vec![key.clone()], &mut ops);
                    apply_diff_ops(&mut current, section_key, located.index_in_file_section, ops)?;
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

    verify_section_preservation(
        located.kind,
        &located.file,
        &original,
        &current,
        PreservationExpectation::Update {
            index: located.index_in_file_section,
            final_id: &final_entity_id,
        },
    )?;

    if current != original {
        if let Some(observer) = observer {
            observer.before_write(&located.file, current.as_bytes());
        }
        atomic_write_checked(&abs_file, current.as_bytes(), || {
            if guard.is_some() && fs::read(&abs_file)? != original.as_bytes() {
                return Err(std::io::Error::other(CONFLICT));
            }
            Ok(())
        })
        .map_err(|err| {
            MutationError::IoError(format!("failed to write '{}': {err}", located.file))
        })?;
    }

    let span = span_in_section(&current, section_key, Some(located.index_in_file_section));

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
        return Err(MutationError::ProjectLoadFailed(loaded.problems));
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

    verify_section_preservation(
        entity.kind(),
        &located.file,
        &original,
        &current,
        PreservationExpectation::Update {
            index: located.index_in_file_section,
            final_id: entity.id(),
        },
    )?;

    if current != original {
        if let Some(observer) = observer {
            observer.before_write(&located.file, current.as_bytes());
        }
        atomic_write_file(&abs_file, current.as_bytes()).map_err(|err| {
            MutationError::IoError(format!("failed to write '{}': {err}", located.file))
        })?;
    }

    let span = span_in_section(&current, section_key, Some(located.index_in_file_section));

    Ok(MutationOutcome {
        entity_id: entity.id().to_string(),
        kind: entity.kind(),
        file: located.file,
        span,
    })
}

pub fn patch_manifest_reprogramming_budget(
    project_root: &Path,
    config: &crate::model::ReprogrammingBudgetConfig,
) -> Result<(), MutationError> {
    patch_manifest_reprogramming_budget_observed(project_root, config, None)
}

pub fn patch_manifest_reprogramming_budget_observed(
    project_root: &Path,
    config: &crate::model::ReprogrammingBudgetConfig,
    observer: Option<&dyn WriteObserver>,
) -> Result<(), MutationError> {
    let loaded = load_project(project_root);
    let Some(project) = loaded.project else {
        return Err(MutationError::ProjectLoadFailed(loaded.problems));
    };
    if !project.manifest.supports_v2_packing() {
        return Err(MutationError::InvalidPatch {
            message: "budget 'reprogramming' in arction.yaml requires schema_version: 2"
                .to_string(),
        });
    }
    let existing = project.manifest.budgets.reprogramming.as_ref();
    let merged = crate::model::ReprogrammingBudgetConfig {
        efficiency: config
            .efficiency
            .or_else(|| existing.and_then(|e| e.efficiency)),
        warning_pct: config
            .warning_pct
            .or_else(|| existing.and_then(|e| e.warning_pct)),
        error_pct: config
            .error_pct
            .or_else(|| existing.and_then(|e| e.error_pct)),
    };
    if let Some(eff) = merged.efficiency {
        if !crate::model::ReprogrammingBudgetConfig::is_valid_efficiency(eff) {
            return Err(MutationError::InvalidPatch {
                message: format!(
                    "budgets.reprogramming.efficiency must be in (0.0, 1.0] (got {eff})"
                ),
            });
        }
    }
    let (warn, err) = merged.thresholds();
    if crate::budget_common::BudgetThresholds::valid(warn, err).is_none() {
        return Err(MutationError::InvalidPatch {
            message: format!(
                "budgets.reprogramming has invalid thresholds (warning_pct={warn}, error_pct={err}); expected 0 <= warning_pct <= error_pct"
            ),
        });
    }

    let manifest_rel = "arction.yaml";
    let manifest_path = project_root.join(manifest_rel);
    let original = fs::read_to_string(&manifest_path).map_err(|err| {
        MutationError::IoError(format!("failed to read '{manifest_rel}': {err}"))
    })?;

    let mut current = original.clone();
    for (field, new_value, existing_value) in [
        (
            "efficiency",
            config.efficiency,
            existing.and_then(|e| e.efficiency),
        ),
        (
            "warning_pct",
            config.warning_pct,
            existing.and_then(|e| e.warning_pct),
        ),
        (
            "error_pct",
            config.error_pct,
            existing.and_then(|e| e.error_pct),
        ),
    ] {
        let Some(v) = new_value else {
            continue;
        };
        if existing_value == Some(v) {
            continue;
        }
        let path = vec![
            "budgets".to_string(),
            "reprogramming".to_string(),
            field.to_string(),
        ];
        let yaml_val = serde_yaml_ng::to_value(v).map_err(|e| MutationError::InvalidPatch {
            message: format!("failed to encode budgets.reprogramming.{field}: {e}"),
        })?;
        current = apply_document_field_edit(&current, &path, Some(&yaml_val)).map_err(|msg| {
            MutationError::InvalidPatch {
                message: format!("failed to patch budgets.reprogramming.{field}: {msg}"),
            }
        })?;
    }

    crate::loader::validate_manifest_yaml(&current).map_err(|problem| {
        MutationError::SchemaValidationFailed {
            file: manifest_rel.to_string(),
            message: problem.message,
        }
    })?;

    if current != original {
        if let Some(observer) = observer {
            observer.before_write(manifest_rel, current.as_bytes());
        }
        atomic_write_file(&manifest_path, current.as_bytes()).map_err(|err| {
            MutationError::IoError(format!("failed to write '{manifest_rel}': {err}"))
        })?;
    }

    Ok(())
}
