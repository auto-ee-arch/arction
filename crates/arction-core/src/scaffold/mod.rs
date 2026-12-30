mod companions;
mod fs_stage;
mod templates;

use crate::problems::{
    sort_problems, status_from_problems, CheckStatus, Problem, Severity,
};
use crate::loader::check_project;
use crate::model::{
    default_power_modes, BudgetConfig, Domain, Network, Node, PowerRail, Team, TeamsFile,
};
use crate::mutation::prune_empty_defaults;
use companions::stage_companion_files;
use fs_stage::{detect_path_conflicts, validate_target_dir, write_planned_files, StageBuilder};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Value as YamlValue;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::PathBuf;
use templates::{build_layers, default_domains, default_teams};

const SCAFFOLD_SCHEMA_VERSION: u32 = 2;
pub const DEFAULT_WORKFLOW_RELEASE_TAG: &str = "v2.6.0";

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InitTemplate {
    Blank,
    #[default]
    Minimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompanionFilesConfig {
    #[serde(default = "default_true")]
    pub schemas: bool,
    #[serde(default = "default_true")]
    pub codeowners: bool,
    #[serde(default)]
    pub workflows: bool,
    #[serde(default)]
    pub gitignore: bool,
    #[serde(default)]
    pub workflow_release_tag: Option<String>,
}

impl Default for CompanionFilesConfig {
    fn default() -> Self {
        Self {
            schemas: true,
            codeowners: true,
            workflows: false,
            gitignore: false,
            workflow_release_tag: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct InitProjectRequest {
    pub target_dir: PathBuf,
    #[serde(default)]
    pub template: InitTemplate,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub teams: Option<Vec<Team>>,
    #[serde(default)]
    pub domains: Option<Vec<Domain>>,
    #[serde(default)]
    pub power_modes: Option<Vec<String>>,
    #[serde(default)]
    pub budgets: Option<BudgetConfig>,
    #[serde(default)]
    pub nodes: Option<Vec<Node>>,
    #[serde(default)]
    pub networks: Option<Vec<Network>>,
    #[serde(default)]
    pub power_rails: Option<Vec<PowerRail>>,
    #[serde(default)]
    pub companion_files: CompanionFilesConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathConflict {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InitProjectPreview {
    pub schema_version: u32,
    pub target_dir: PathBuf,
    pub planned_files: Vec<String>,
    pub status: CheckStatus,
    pub problems: Vec<Problem>,
    pub conflicts: Vec<PathConflict>,
    pub can_create: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InitProjectOutcome {
    pub target_dir: PathBuf,
    pub created_files: Vec<String>,
    pub status: CheckStatus,
    pub problems: Vec<Problem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InitProjectError {
    InvalidTargetDir { path: PathBuf, message: String },
    PathConflicts(Vec<PathConflict>),
    ValidationFailed(Vec<Problem>),
    Io { path: PathBuf, message: String },
}

impl fmt::Display for InitProjectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidTargetDir { path, message } => {
                write!(f, "invalid target directory '{}': {message}", path.display())
            }
            Self::PathConflicts(conflicts) => {
                writeln!(
                    f,
                    "refusing to overwrite existing files in target directory ({} conflict(s)):",
                    conflicts.len()
                )?;
                for conflict in conflicts {
                    writeln!(f, "  - {}: {}", conflict.path, conflict.reason)?;
                }
                Ok(())
            }
            Self::ValidationFailed(problems) => {
                writeln!(
                    f,
                    "planned Architecture Project failed validation ({} problem(s)):",
                    problems.len()
                )?;
                for d in problems {
                    let sev = match d.severity {
                        Severity::Error => "error",
                        Severity::Warning => "warning",
                    };
                    let loc = d.file.as_deref().unwrap_or("<project>");
                    writeln!(f, "  {sev}[{}] {loc}: {}", d.code, d.message)?;
                }
                Ok(())
            }
            Self::Io { path, message } => {
                write!(f, "I/O error at '{}': {message}", path.display())
            }
        }
    }
}

impl std::error::Error for InitProjectError {}

struct StagedPlan {
    planned_paths: BTreeSet<String>,
    files: BTreeMap<String, Vec<u8>>,
    status: CheckStatus,
    problems: Vec<Problem>,
    conflicts: Vec<PathConflict>,
}

impl StagedPlan {
    fn can_create(&self) -> bool {
        self.conflicts.is_empty() && self.status != CheckStatus::Error
    }
}

pub fn preview_init_project(
    request: &InitProjectRequest,
) -> Result<InitProjectPreview, InitProjectError> {
    let plan = build_staged_plan(request)?;
    let can_create = plan.can_create();
    Ok(InitProjectPreview {
        schema_version: SCAFFOLD_SCHEMA_VERSION,
        target_dir: request.target_dir.clone(),
        planned_files: plan.planned_paths.into_iter().collect(),
        status: plan.status,
        problems: plan.problems,
        conflicts: plan.conflicts,
        can_create,
    })
}

pub fn init_project(request: &InitProjectRequest) -> Result<InitProjectOutcome, InitProjectError> {
    let plan = build_staged_plan(request)?;

    if !plan.conflicts.is_empty() {
        return Err(InitProjectError::PathConflicts(plan.conflicts));
    }
    if plan.status == CheckStatus::Error {
        return Err(InitProjectError::ValidationFailed(plan.problems));
    }

    write_planned_files(&request.target_dir, &plan.files)?;

    Ok(InitProjectOutcome {
        target_dir: request.target_dir.clone(),
        created_files: plan.files.keys().cloned().collect(),
        status: plan.status,
        problems: plan.problems,
    })
}

fn build_staged_plan(request: &InitProjectRequest) -> Result<StagedPlan, InitProjectError> {
    validate_target_dir(&request.target_dir)?;

    let mut stage = StageBuilder::new(&request.target_dir)?;

    let (project_id, project_name) = resolve_project_identity(request);
    let power_modes = request
        .power_modes
        .clone()
        .unwrap_or_else(default_power_modes);
    let budgets = request.budgets.clone().unwrap_or_default();
    let teams = request.teams.clone().unwrap_or_else(default_teams);
    let domains = request
        .domains
        .clone()
        .unwrap_or_else(|| default_domains(&teams));

    let layers = build_layers(request, &teams, &domains, &power_modes);

    let base_files: [(&str, String); 8] = [
        (
            "arction.yaml",
            render_manifest_yaml(
                &project_id,
                &project_name,
                request.description.as_deref(),
                &power_modes,
                &budgets,
            )?,
        ),
        (
            "teams.yaml",
            render_clean_yaml(&TeamsFile {
                teams: teams.clone(),
                domains,
            })?,
        ),
        (
            "communication/communication.yaml",
            render_clean_yaml(&crate::model::CommunicationFile::default())?,
        ),
        ("logical/functions.yaml", render_clean_yaml(&layers.logical)?),
        ("physical/nodes/nodes.yaml", render_clean_yaml(&layers.nodes)?),
        (
            "physical/networks/networks.yaml",
            render_clean_yaml(&layers.networks)?,
        ),
        (
            "physical/power/power_rails.yaml",
            render_clean_yaml(&layers.power)?,
        ),
        (
            "allocations/function_allocations.yaml",
            render_clean_yaml(&layers.allocations)?,
        ),
    ];

    for (rel, content) in base_files {
        stage.write_file(rel, content.into_bytes())?;
    }

    let mut problems = check_project(stage.root()).problems;
    stage_companion_files(&request.companion_files, &teams, &mut stage, &mut problems)?;

    sort_problems(&mut problems);
    let status = status_from_problems(&problems);

    let (planned_paths, files) = stage.into_parts();
    let conflicts = detect_path_conflicts(&request.target_dir, planned_paths.iter());

    Ok(StagedPlan {
        planned_paths,
        files,
        status,
        problems,
        conflicts,
    })
}

fn resolve_project_identity(request: &InitProjectRequest) -> (String, String) {
    let dir_name = request
        .target_dir
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let project_id = match &request.project_id {
        Some(explicit) => explicit.clone(),
        None => request
            .project_name
            .as_deref()
            .and_then(slugify)
            .or_else(|| dir_name.and_then(slugify))
            .unwrap_or_else(|| "arction-project".to_string()),
    };

    let project_name = match &request.project_name {
        Some(explicit) => explicit.clone(),
        None => {
            let source = dir_name.unwrap_or(project_id.as_str());
            humanize_slug(source)
        }
    };

    (project_id, project_name)
}

fn slugify(raw: &str) -> Option<String> {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if (lower == '-' || lower == '_' || lower.is_whitespace())
            && !slug.is_empty()
            && !prev_dash
        {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches(['-', '_']).to_string();
    if trimmed
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        Some(trimmed)
    } else {
        None
    }
}

fn humanize_slug(raw: &str) -> String {
    let words: Vec<String> = raw
        .split(['-', '_', ' '])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect();
    if words.is_empty() {
        "Arction Architecture Project".to_string()
    } else {
        words.join(" ")
    }
}

#[derive(Serialize)]
struct ManifestYamlProject<'a> {
    id: &'a str,
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<&'a str>,
}

#[derive(Serialize)]
struct ManifestYaml<'a> {
    schema_version: u32,
    project: ManifestYamlProject<'a>,
    power_modes: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    budgets: Option<YamlValue>,
}

fn render_manifest_yaml(
    project_id: &str,
    project_name: &str,
    description: Option<&str>,
    power_modes: &[String],
    budgets: &BudgetConfig,
) -> Result<String, InitProjectError> {
    let desc = description.map(str::trim).filter(|s| !s.is_empty());
    let budgets_val = render_budgets_value(budgets)?;
    let doc = ManifestYaml {
        schema_version: SCAFFOLD_SCHEMA_VERSION,
        project: ManifestYamlProject {
            id: project_id,
            name: project_name,
            description: desc,
        },
        power_modes,
        budgets: budgets_val,
    };
    let mut yaml = serde_yaml_ng::to_string(&doc).map_err(|err| InitProjectError::Io {
        path: PathBuf::from("arction.yaml"),
        message: format!("failed to serialize arction.yaml: {err}"),
    })?;
    if !yaml.ends_with('\n') {
        yaml.push('\n');
    }
    Ok(yaml)
}

fn render_budgets_value(budgets: &BudgetConfig) -> Result<Option<YamlValue>, InitProjectError> {
    let raw = serde_yaml_ng::to_value(budgets).map_err(|err| InitProjectError::Io {
        path: PathBuf::from("arction.yaml"),
        message: format!("failed to serialize budgets: {err}"),
    })?;
    match prune_empty_defaults(raw) {
        YamlValue::Null => Ok(None),
        YamlValue::Mapping(m) if m.is_empty() => Ok(None),
        other => Ok(Some(other)),
    }
}

fn render_clean_yaml<T: Serialize>(value: &T) -> Result<String, InitProjectError> {
    let raw = serde_yaml_ng::to_value(value).map_err(|err| InitProjectError::Io {
        path: PathBuf::from("<yaml>"),
        message: format!("failed to serialize YAML: {err}"),
    })?;
    let cleaned = prune_layer_document(raw);
    let mut yaml = serde_yaml_ng::to_string(&cleaned).map_err(|err| InitProjectError::Io {
        path: PathBuf::from("<yaml>"),
        message: format!("failed to render YAML: {err}"),
    })?;
    if !yaml.ends_with('\n') {
        yaml.push('\n');
    }
    Ok(yaml)
}

fn prune_layer_document(value: YamlValue) -> YamlValue {
    match value {
        YamlValue::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                out.insert(k, prune_empty_defaults(v));
            }
            YamlValue::Mapping(out)
        }
        other => prune_empty_defaults(other),
    }
}
