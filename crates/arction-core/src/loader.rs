use crate::compute_budget::evaluate_compute_budget;
use crate::diagnostics::{BudgetReport, CheckReport, Diagnostic, EntityCounts, Severity};
use crate::model::{
    AllocationsFile, LoadedProject, LogicalFile, Manifest, NetworksFile, NodesFile, PowerFile,
    Sourced, StringOrVec, TeamsFile, SUPPORTED_SCHEMA_VERSION,
};
use crate::network_budget::evaluate_network_budget;
use crate::power_budget::evaluate_power_budget;
use crate::validator::validate_project;
use serde::de::DeserializeOwned;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

const MANIFEST_FILENAME: &str = "arction.yaml";

pub struct LoadResult {
    pub project: Option<LoadedProject>,
    pub schema_version: u32,
    pub diagnostics: Vec<Diagnostic>,
}

pub fn load_project(project_root: &Path) -> LoadResult {
    let manifest_path = project_root.join(MANIFEST_FILENAME);
    let mut diagnostics = Vec::new();

    let manifest_content = match fs::read_to_string(&manifest_path) {
        Ok(content) => content,
        Err(err) => {
            diagnostics.push(Diagnostic {
                code: "manifest_not_found".to_string(),
                severity: Severity::Error,
                message: format!("failed to read {MANIFEST_FILENAME}: {err}"),
                file: Some(MANIFEST_FILENAME.to_string()),
                line: None,
                entity_id: None,
            });
            return LoadResult {
                project: None,
                schema_version: SUPPORTED_SCHEMA_VERSION,
                diagnostics,
            };
        }
    };

    let manifest: Manifest = match serde_yaml_ng::from_str(&manifest_content) {
        Ok(m) => m,
        Err(err) => {
            diagnostics.push(yaml_error_diagnostic(MANIFEST_FILENAME, &err));
            return LoadResult {
                project: None,
                schema_version: SUPPORTED_SCHEMA_VERSION,
                diagnostics,
            };
        }
    };

    if manifest.schema_version != SUPPORTED_SCHEMA_VERSION {
        diagnostics.push(Diagnostic {
            code: "invalid_schema_version".to_string(),
            severity: Severity::Error,
            message: format!(
                "unsupported schema_version {} (expected {})",
                manifest.schema_version, SUPPORTED_SCHEMA_VERSION
            ),
            file: Some(MANIFEST_FILENAME.to_string()),
            line: None,
            entity_id: None,
        });
        return LoadResult {
            project: None,
            schema_version: manifest.schema_version,
            diagnostics,
        };
    }

    let mut project = LoadedProject {
        manifest: manifest.clone(),
        teams: Vec::new(),
        domains: Vec::new(),
        functions: Vec::new(),
        interfaces: Vec::new(),
        nodes: Vec::new(),
        networks: Vec::new(),
        links: Vec::new(),
        power_rails: Vec::new(),
        power_channels: Vec::new(),
        function_allocations: Vec::new(),
        interface_routes: Vec::new(),
    };

    for (rel, file) in
        load_layer_files::<TeamsFile>(project_root, &manifest.paths.teams, &mut diagnostics)
    {
        project
            .teams
            .extend(file.teams.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
        project
            .domains
            .extend(file.domains.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
    }

    for (rel, file) in
        load_layer_files::<LogicalFile>(project_root, &manifest.paths.logical, &mut diagnostics)
    {
        project
            .functions
            .extend(file.functions.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
        project
            .interfaces
            .extend(file.interfaces.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
    }

    for (rel, file) in
        load_layer_files::<NodesFile>(project_root, &manifest.paths.nodes, &mut diagnostics)
    {
        project
            .nodes
            .extend(file.nodes.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
    }

    for (rel, file) in
        load_layer_files::<NetworksFile>(project_root, &manifest.paths.networks, &mut diagnostics)
    {
        project
            .networks
            .extend(file.networks.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
        project
            .links
            .extend(file.links.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
    }

    for (rel, file) in
        load_layer_files::<PowerFile>(project_root, &manifest.paths.power, &mut diagnostics)
    {
        project
            .power_rails
            .extend(file.power_rails.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
        project
            .power_channels
            .extend(file.power_channels.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
    }

    for (rel, file) in load_layer_files::<AllocationsFile>(
        project_root,
        &manifest.paths.allocations,
        &mut diagnostics,
    ) {
        project
            .function_allocations
            .extend(file.function_allocations.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
        project
            .interface_routes
            .extend(file.interface_routes.into_iter().map(|item| Sourced {
                item,
                file: rel.clone(),
            }));
    }

    LoadResult {
        schema_version: manifest.schema_version,
        project: Some(project),
        diagnostics,
    }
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
            loaded.diagnostics,
        );
    };

    check_loaded_project(&project, loaded.schema_version, root_display, loaded.diagnostics)
}

pub fn check_loaded_project(
    project: &LoadedProject,
    schema_version: u32,
    root_display: String,
    mut diagnostics: Vec<Diagnostic>,
) -> CheckReport {
    let validation = validate_project(project);
    diagnostics.extend(validation.diagnostics);

    let network_budget = evaluate_network_budget(project);
    diagnostics.extend(network_budget.diagnostics);

    let power_budget = evaluate_power_budget(project);
    diagnostics.extend(power_budget.diagnostics);

    let compute_budget = evaluate_compute_budget(project);
    diagnostics.extend(compute_budget.diagnostics);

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

    CheckReport::finalize(
        schema_version,
        root_display,
        counts,
        validation.resolved_owners,
        BudgetReport {
            network: network_budget.report,
            power: power_budget.report,
            compute: compute_budget.report,
        },
        diagnostics,
    )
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

fn load_layer_files<T: DeserializeOwned + Default>(
    project_root: &Path,
    patterns: &StringOrVec,
    diagnostics: &mut Vec<Diagnostic>,
) -> Vec<(String, T)> {
    let mut matched_paths: BTreeSet<PathBuf> = BTreeSet::new();
    let escaped_root = glob::Pattern::escape(&project_root.to_string_lossy());

    for pattern in patterns.as_slice_vec() {
        if is_unsafe_relative_glob(pattern) {
            diagnostics.push(Diagnostic {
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
                            diagnostics.push(Diagnostic {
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
                diagnostics.push(Diagnostic {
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
        let rel = normalize_rel_path(project_root, &path);
        match fs::read_to_string(&path) {
            Ok(content) => {
                if content.trim().is_empty() {
                    parsed_files.push((rel, T::default()));
                    continue;
                }
                match serde_yaml_ng::from_str::<Option<T>>(&content) {
                    Ok(parsed) => parsed_files.push((rel, parsed.unwrap_or_default())),
                    Err(err) => diagnostics.push(yaml_error_diagnostic(&rel, &err)),
                }
            }
            Err(err) => {
                diagnostics.push(Diagnostic {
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
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn yaml_error_diagnostic(file: &str, err: &serde_yaml_ng::Error) -> Diagnostic {
    let line = err.location().map(|loc| loc.line());
    Diagnostic {
        code: "yaml_parse_error".to_string(),
        severity: Severity::Error,
        message: err.to_string(),
        file: Some(file.to_string()),
        line,
        entity_id: None,
    }
}
