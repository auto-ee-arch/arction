use crate::compute_budget::evaluate_compute_budget;
use crate::diagnostics::{evaluate_diagnostics, DiagnosticsEvaluation};
use crate::problems::{
    BudgetReport, CheckReport, EntityCounts, Problem, Severity, UnpackedInterface,
};
use crate::layout::{load_view_layouts, LayoutError};
use crate::model::{
    is_supported_schema_version, AllocationsFile, LoadedProject, LogicalFile, Manifest,
    NetworksFile, NodesFile, PowerFile, SourceSpan, Sourced, StringOrVec, TeamsFile,
    DEFAULT_SCHEMA_VERSION,
};
use crate::network_budget::evaluate_network_budget;
use crate::power_budget::evaluate_power_budget;
use crate::validator::validate_with_budget;
use crate::yaml_cst::{extract_section_item_spans, nested_sequence_spans};
use serde::de::DeserializeOwned;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

const MANIFEST_FILENAME: &str = "arction.yaml";

pub struct LoadResult {
    pub project: Option<LoadedProject>,
    pub schema_version: u32,
    pub problems: Vec<Problem>,
}

fn is_v2_communication_declaration(section: &str, entity: &serde_yaml_ng::Value) -> bool {
    let Some(map) = entity.as_mapping() else {
        return false;
    };
    if !map.get("id").is_some_and(serde_yaml_ng::Value::is_string) {
        return false;
    }
    match section {
        "pdus" => {
            map.contains_key("length_kind")
                || map.contains_key("length_bytes")
                || map.contains_key("max_length_bytes")
                || map.contains_key("mappings")
        }
        "frames" => {
            map.contains_key("pdu")
                || map.contains_key("can_id")
                || map.contains_key("frame_id")
                || map.contains_key("network")
        }
        "schedule_tables" => map.contains_key("slots") || map.contains_key("network"),
        "socket_connections" => {
            map.contains_key("protocol")
                || map.contains_key("pdus")
                || map.contains_key("provider")
                || map.contains_key("consumers")
        }
        "service_bindings" => {
            map.contains_key("interface")
                || map.contains_key("protocol")
                || map.contains_key("someip")
                || map.contains_key("dds")
        }
        _ => false,
    }
}

pub fn load_project(project_root: &Path) -> LoadResult {
    load_project_inner(project_root, true, &mut |_, _| {}).0
}

pub fn load_semantic_project(project_root: &Path) -> LoadResult {
    load_semantic_project_observed(project_root, &mut |_, _| {})
}

pub(crate) fn load_semantic_project_observed(
    project_root: &Path,
    observe: &mut dyn FnMut(&str, &str),
) -> LoadResult {
    load_project_inner(project_root, false, observe).0
}

pub(crate) fn load_project_with_layout_error(
    project_root: &Path,
) -> (LoadResult, Option<LayoutError>) {
    load_project_inner(project_root, true, &mut |_, _| {})
}

fn parse_and_validate_manifest(content: &str) -> Result<Manifest, (u32, Box<Problem>)> {
    let manifest: Manifest = serde_yaml_ng::from_str(content).map_err(|err| {
        (
            DEFAULT_SCHEMA_VERSION,
            Box::new(yaml_error_problem(MANIFEST_FILENAME, &err)),
        )
    })?;
    if !is_supported_schema_version(manifest.schema_version) {
        return Err((
            manifest.schema_version,
            Box::new(Problem {
                code: "invalid_schema_version".to_string(),
                severity: Severity::Error,
                message: format!(
                    "unsupported schema_version {} (expected 1 or 2)",
                    manifest.schema_version
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            }),
        ));
    }
    Ok(manifest)
}

pub fn validate_manifest_yaml(content: &str) -> Result<Manifest, Problem> {
    parse_and_validate_manifest(content).map_err(|(_version, problem)| *problem)
}

fn load_project_inner(
    project_root: &Path,
    include_layouts: bool,
    observe: &mut dyn FnMut(&str, &str),
) -> (LoadResult, Option<LayoutError>) {
    let manifest_path = project_root.join(MANIFEST_FILENAME);
    let mut problems = Vec::new();

    let manifest_content = match fs::read_to_string(&manifest_path) {
        Ok(content) => content,
        Err(err) => {
            problems.push(Problem {
                code: "manifest_not_found".to_string(),
                severity: Severity::Error,
                message: format!("failed to read {MANIFEST_FILENAME}: {err}"),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            });
            return (
                LoadResult {
                    project: None,
                    schema_version: DEFAULT_SCHEMA_VERSION,
                    problems,
                },
                None,
            );
        }
    };

    observe(MANIFEST_FILENAME, &manifest_content);
    let manifest = match parse_and_validate_manifest(&manifest_content) {
        Ok(m) => m,
        Err((schema_version, problem)) => {
            problems.push(*problem);
            return (
                LoadResult {
                    project: None,
                    schema_version,
                    problems,
                },
                None,
            );
        }
    };

    let mut project = LoadedProject {
        manifest: manifest.clone(),
        teams: Vec::new(),
        domains: Vec::new(),
        functions: Vec::new(),
        interfaces: Vec::new(),
        pdus: Vec::new(),
        frames: Vec::new(),
        schedule_tables: Vec::new(),
        socket_connections: Vec::new(),
        service_bindings: Vec::new(),
        nodes: Vec::new(),
        networks: Vec::new(),
        links: Vec::new(),
        power_rails: Vec::new(),
        power_channels: Vec::new(),
        function_allocations: Vec::new(),
        interface_routes: Vec::new(),
        diagnostic_routes: Vec::new(),
        layouts: BTreeMap::new(),
        partition_spans: BTreeMap::new(),
        node_partition_spans: Vec::new(),
    };

    fn wrap_sourced<T>(
        items: Vec<T>,
        rel: &str,
        spans: &BTreeMap<String, Vec<SourceSpan>>,
        section: &str,
    ) -> Vec<Sourced<T>> {
        let section_spans = spans.get(section);
        items
            .into_iter()
            .enumerate()
            .map(|(idx, item)| Sourced {
                item,
                file: rel.to_string(),
                span: section_spans.and_then(|v| v.get(idx).copied()),
            })
            .collect()
    }

    for (rel, file, spans) in
        load_layer_files::<TeamsFile>(project_root, observe, &manifest.paths.teams, &mut problems)
    {
        project
            .teams
            .extend(wrap_sourced(file.teams, &rel, &spans.sections, "teams"));
        project
            .domains
            .extend(wrap_sourced(file.domains, &rel, &spans.sections, "domains"));
    }

    for (rel, file, spans) in
        load_layer_files::<LogicalFile>(project_root, observe, &manifest.paths.logical, &mut problems)
    {
        project
            .functions
            .extend(wrap_sourced(file.functions, &rel, &spans.sections, "functions"));
        let mut interfaces = wrap_sourced(file.interfaces, &rel, &spans.sections, "interfaces");
        for (i, signal) in interfaces.iter_mut().enumerate() {
            for (j, element) in signal.item.data_elements.iter_mut().enumerate() {
                element.source_span = spans
                    .elements
                    .get(i)
                    .and_then(|row| row.get(j))
                    .copied()
                    .or(signal.span);
            }
        }
        project.interfaces.extend(interfaces);
    }

    if manifest.supports_v2_packing() {
        for (rel, file, spans) in load_layer_files::<crate::model::CommunicationFile>(
            project_root,
            observe,
            &manifest.paths.communication,
            &mut problems,
        ) {
            project
                .pdus
                .extend(wrap_sourced(file.pdus, &rel, &spans.sections, "pdus"));
            project
                .frames
                .extend(wrap_sourced(file.frames, &rel, &spans.sections, "frames"));
            project.schedule_tables.extend(wrap_sourced(
                file.schedule_tables,
                &rel,
                &spans.sections,
                "schedule_tables",
            ));
            project.socket_connections.extend(wrap_sourced(
                file.socket_connections,
                &rel,
                &spans.sections,
                "socket_connections",
            ));
            project.service_bindings.extend(wrap_sourced(
                file.service_bindings,
                &rel,
                &spans.sections,
                "service_bindings",
            ));
        }
    } else {
        // v1 may use communication/ for an unrelated layer. Only actual v2
        // declarations opt into the version error, never a v2 parse failure.
        for (rel, file, spans) in load_layer_files::<serde_yaml_ng::Value>(
            project_root,
            observe,
            &manifest.paths.communication,
            &mut Vec::new(),
        ) {
            for section in [
                "pdus",
                "frames",
                "schedule_tables",
                "socket_connections",
                "service_bindings",
            ] {
                for (i, entity) in file
                    .get(section)
                    .and_then(|v| v.as_sequence())
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    if !is_v2_communication_declaration(section, entity) {
                        continue;
                    }
                    problems.push(Problem {
                        code: "requires_schema_v2".into(),
                        message: format!("{section} require schema_version: 2"),
                        severity: Severity::Error,
                        entity_id: entity
                            .get("id")
                            .and_then(|id| id.as_str())
                            .map(String::from),
                        file: Some(rel.clone()),
                        line: spans
                            .sections
                            .get(section)
                            .and_then(|v| v.get(i))
                            .map(|sp| sp.start_line),
                    });
                }
            }
        }
    }

    for (rel, file, spans) in
        load_layer_files::<NodesFile>(project_root, observe, &manifest.paths.nodes, &mut problems)
    {
        let nodes = wrap_sourced(file.nodes, &rel, &spans.sections, "nodes");
        for (node_idx, node) in nodes.iter().enumerate() {
            let ranges = spans.partitions.get(node_idx);
            // Inline nodes can share a line with other nodes and all their partitions.
            let inline = node.span.filter(|span| span.start_line == span.end_line);
            let mut per_node_spans = Vec::with_capacity(node.item.partitions.len());
            for (index, part) in node.item.partitions.iter().enumerate() {
                let span = inline.or_else(|| ranges.and_then(|r| r.get(index).copied()));
                per_node_spans.push(span);
                if let Some(span) = span {
                    project
                        .partition_spans
                        .entry(part.id.clone())
                        .or_insert(span);
                }
            }
            project.node_partition_spans.push(per_node_spans);
        }
        project.nodes.extend(nodes);
    }

    for (rel, file, spans) in
        load_layer_files::<NetworksFile>(project_root, observe, &manifest.paths.networks, &mut problems)
    {
        project
            .networks
            .extend(wrap_sourced(file.networks, &rel, &spans.sections, "networks"));
        project
            .links
            .extend(wrap_sourced(file.links, &rel, &spans.sections, "links"));
    }

    for (rel, file, spans) in
        load_layer_files::<PowerFile>(project_root, observe, &manifest.paths.power, &mut problems)
    {
        project.power_rails.extend(wrap_sourced(
            file.power_rails,
            &rel,
            &spans.sections,
            "power_rails",
        ));
        project.power_channels.extend(wrap_sourced(
            file.power_channels,
            &rel,
            &spans.sections,
            "power_channels",
        ));
    }

    for (rel, file, spans) in load_layer_files::<AllocationsFile>(
        project_root,
        observe,
        &manifest.paths.allocations,
        &mut problems,
    ) {
        project.function_allocations.extend(wrap_sourced(
            file.function_allocations,
            &rel,
            &spans.sections,
            "function_allocations",
        ));
        project.interface_routes.extend(wrap_sourced(
            file.interface_routes,
            &rel,
            &spans.sections,
            "interface_routes",
        ));
        project.diagnostic_routes.extend(wrap_sourced(
            file.diagnostic_routes,
            &rel,
            &spans.sections,
            "diagnostic_routes",
        ));
    }

    let mut layout_error = None;
    if include_layouts {
        match load_view_layouts(project_root) {
            Ok(layouts) => project.layouts = layouts,
            Err(err) => {
                problems.push(Problem {
                    code: "invalid_layout_file".to_string(),
                    severity: Severity::Error,
                    message: err.to_string(),
                    file: err.file().map(str::to_string),
                    line: None,
                    entity_id: None,
                });
                layout_error = Some(err);
            }
        }
    }

    (
        LoadResult {
            schema_version: manifest.schema_version,
            project: Some(project),
            problems,
        },
        layout_error,
    )
}

pub fn check_project(project_root: &Path) -> CheckReport {
    let root_display = project_root.to_string_lossy().to_string();
    let loaded = load_project(project_root);

    let Some(project) = loaded.project else {
        return CheckReport::finalize(
            loaded.schema_version,
            root_display,
            EntityCounts::default(),
            BTreeMap::new(),
            BudgetReport::default(),
            loaded.problems,
        );
    };

    check_loaded_project(&project, loaded.schema_version, root_display, loaded.problems)
}

pub fn check_loaded_project(
    project: &LoadedProject,
    schema_version: u32,
    root_display: String,
    problems: Vec<Problem>,
) -> CheckReport {
    check_loaded_project_with_unpacked(project, schema_version, root_display, problems).0
}

pub(crate) fn check_loaded_project_with_unpacked(
    project: &LoadedProject,
    schema_version: u32,
    root_display: String,
    mut problems: Vec<Problem>,
) -> (
    CheckReport,
    Option<Vec<UnpackedInterface>>,
    DiagnosticsEvaluation,
) {
    let network_budget = evaluate_network_budget(project);
    let validation = validate_with_budget(project, &network_budget.report);
    problems.extend(validation.problems);
    problems.extend(network_budget.problems);

    let power_budget = evaluate_power_budget(project);
    problems.extend(power_budget.problems);

    let compute_budget = evaluate_compute_budget(project);
    problems.extend(compute_budget.problems);

    let mut diagnostics = evaluate_diagnostics(project);
    problems.extend(std::mem::take(&mut diagnostics.problems));

    let counts = EntityCounts {
        teams: project.teams.len(),
        domains: project.domains.len(),
        functions: project.functions.len(),
        interfaces: project.interfaces.len(),
        nodes: project.nodes.len(),
        networks: project.networks.len(),
        links: project.links.len(),
        power_rails: project.power_rails.len(),
        power_channels: project.power_channels.len(),
        function_allocations: project.function_allocations.len(),
        interface_routes: project.interface_routes.len(),
    };

    let reprogramming_report = diagnostics.reprogramming.clone();

    let report = CheckReport::finalize(
        schema_version,
        root_display,
        counts,
        validation.resolved_owners,
        BudgetReport {
            network: network_budget.report,
            power: power_budget.report,
            compute: compute_budget.report,
            reprogramming: reprogramming_report,
        },
        problems,
    );
    (report, network_budget.unpacked_interfaces, diagnostics)
}

fn is_unsafe_relative_glob(pattern: &str) -> bool {
    let p = Path::new(pattern);
    if p.is_absolute() {
        return true;
    }
    p.components().any(|c| {
        matches!(
            c,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    })
}

fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(local) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(local);
    }
    path.to_path_buf()
}

#[derive(Default)]
struct FileSpans {
    sections: BTreeMap<String, Vec<SourceSpan>>,
    partitions: Vec<Vec<SourceSpan>>,
    elements: Vec<Vec<SourceSpan>>,
}

fn load_layer_files<T: DeserializeOwned + Default>(
    project_root: &Path,
    observe: &mut dyn FnMut(&str, &str),
    patterns: &StringOrVec,
    problems: &mut Vec<Problem>,
) -> Vec<(String, T, FileSpans)> {
    let mut matched_paths: BTreeSet<PathBuf> = BTreeSet::new();
    let normalized_root = strip_windows_verbatim_prefix(project_root);
    let escaped_root = glob::Pattern::escape(&normalized_root.to_string_lossy());

    for pattern in patterns.as_slice_vec() {
        if is_unsafe_relative_glob(pattern) {
            problems.push(Problem {
                code: "invalid_glob_pattern".to_string(),
                severity: Severity::Error,
                message: format!(
                    "glob pattern '{pattern}' must be relative to the Architecture Project root without '..'"
                ),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            });
            continue;
        }

        let pattern_str = format!(
            "{}/{}",
            escaped_root.trim_end_matches(['/', '\\']),
            pattern.trim_start_matches(['/', '\\'])
        );
        match glob::glob(&pattern_str) {
            Ok(entries) => {
                for entry in entries {
                    match entry {
                        Ok(path) if path.is_file() => {
                            matched_paths.insert(path);
                        }
                        Ok(_) => {}
                        Err(err) => {
                            problems.push(Problem {
                                code: "io_error".to_string(),
                                severity: Severity::Error,
                                message: format!(
                                    "failed to read glob entry for '{pattern}': {err}"
                                ),
                                file: Some(MANIFEST_FILENAME.to_string()),
                                line: None,
                                entity_id: None,
                            });
                        }
                    }
                }
            }
            Err(err) => {
                problems.push(Problem {
                    code: "invalid_glob_pattern".to_string(),
                    severity: Severity::Error,
                    message: format!("invalid glob pattern '{pattern}': {err}"),
                    file: Some(MANIFEST_FILENAME.to_string()),
                    line: None,
                    entity_id: None,
                });
            }
        }
    }

    let mut parsed_files = Vec::new();
    for path in matched_paths {
        let rel = normalize_rel_path(&normalized_root, &path);
        match fs::read_to_string(&path) {
            Ok(content) => {
                observe(&rel, &content);
                if content.trim().is_empty() {
                    parsed_files.push((rel, T::default(), FileSpans::default()));
                    continue;
                }
                match serde_yaml_ng::from_str::<Option<T>>(content.trim_start_matches('\u{feff}')) {
                    Ok(parsed) => {
                        let sections = extract_section_item_spans(&content);
                        let partitions = sections
                            .get("nodes")
                            .map(|nodes| {
                                nested_sequence_spans(&content, nodes, "partitions")
                            })
                            .unwrap_or_default();
                        let elements = sections
                            .get("interfaces")
                            .map(|items| nested_sequence_spans(&content, items, "data_elements"))
                            .unwrap_or_default();
                        let spans = FileSpans {
                            sections,
                            partitions,
                            elements,
                        };
                        parsed_files.push((rel, parsed.unwrap_or_default(), spans));
                    }
                    Err(err) => problems.push(yaml_error_problem(&rel, &err)),
                }
            }
            Err(err) => {
                problems.push(Problem {
                    code: "io_error".to_string(),
                    severity: Severity::Error,
                    message: format!("failed to read file '{rel}': {err}"),
                    file: Some(rel),
                    line: None,
                    entity_id: None,
                });
            }
        }
    }

    parsed_files
}

pub(crate) fn normalize_rel_path(root: &Path, path: &Path) -> String {
    let normalized_root = strip_windows_verbatim_prefix(root);
    let normalized_path = strip_windows_verbatim_prefix(path);
    normalized_path
        .strip_prefix(&normalized_root)
        .unwrap_or(&normalized_path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn yaml_error_problem(file: &str, err: &serde_yaml_ng::Error) -> Problem {
    let line = err.location().map(|loc| loc.line());
    Problem {
        code: "yaml_parse_error".to_string(),
        severity: Severity::Error,
        message: err.to_string(),
        file: Some(file.to_string()),
        line,
        entity_id: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_and_unc_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\C:\Users\dev\arction")),
            PathBuf::from(r"C:\Users\dev\arction")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\arch")),
            PathBuf::from(r"\\server\share\arch")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new("/tmp/arction")),
            PathBuf::from("/tmp/arction")
        );
    }

    #[test]
    fn normalize_rel_path_matches_across_verbatim_and_plain_roots() {
        #[cfg(windows)]
        {
            assert_eq!(
                normalize_rel_path(
                    Path::new(r"\\?\C:\proj"),
                    Path::new(r"C:\proj\logical\adas.yaml")
                ),
                "logical/adas.yaml"
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                normalize_rel_path(
                    Path::new(r"\\?\/tmp/proj"),
                    Path::new("/tmp/proj/logical/adas.yaml")
                ),
                "logical/adas.yaml"
            );
        }
    }
}
