use crate::model::{EntityKind, LoadedProject, StringOrVec};
use crate::mutation::verify::check_no_forbidden_visual_keys_in_value;
use crate::mutation::MutationError;
use serde_yaml_ng::Value;
use std::path::{Component, Path};

pub(crate) fn validate_target_file_path(target_file: &str) -> Result<String, MutationError> {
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
        EntityKind::Pdu
        | EntityKind::Frame
        | EntityKind::ScheduleTable
        | EntityKind::SocketConnection
        | EntityKind::ServiceBinding => &paths.communication,
        EntityKind::Node => &paths.nodes,
        EntityKind::Network | EntityKind::Link => &paths.networks,
        EntityKind::PowerRail | EntityKind::PowerChannel => &paths.power,
        EntityKind::FunctionAllocation
        | EntityKind::InterfaceRoute
        | EntityKind::DiagnosticRoute => &paths.allocations,
    }
}

pub(crate) fn validate_target_file_matches_layer(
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
