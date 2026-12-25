use crate::codeowners::{sync_codeowners, CodeownersError};
use crate::diagnostics::{CheckStatus, Diagnostic, Severity};
use crate::loader::check_project;
use crate::model::{
    AllocationsFile, BudgetConfig, ComputeResources, Domain, FunctionAllocation, Interface,
    InterfaceKind, Link, LogicalFile, LogicalFunction, Network, NetworksFile, Node, NodeKind,
    NodesFile, PowerChannel, PowerDraw, PowerFile, PowerRail, Team, TeamsFile,
    SUPPORTED_SCHEMA_VERSION,
};
use crate::schema::export_schemas_to_dir;
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Value as YamlValue;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

pub const DEFAULT_WORKFLOW_RELEASE_TAG: &str = "v0.4.1";

const DEFAULT_POWER_MODES: [&str; 4] = ["sleep", "standby", "normal", "peak"];

const VSCODE_SETTINGS_JSON: &str = r#"{
  "yaml.schemas": {
    "./.arction/schemas/arction.schema.json": "arction.yaml",
    "./.arction/schemas/teams.schema.json": ["teams.yaml", "teams.yml"],
    "./.arction/schemas/logical.schema.json": "logical/**/*.y*ml",
    "./.arction/schemas/nodes.schema.json": "physical/nodes/**/*.y*ml",
    "./.arction/schemas/networks.schema.json": "physical/networks/**/*.y*ml",
    "./.arction/schemas/power.schema.json": "physical/power/**/*.y*ml",
    "./.arction/schemas/allocations.schema.json": "allocations/**/*.y*ml"
  }
}
"#;

const GITIGNORE_CONTENT: &str = r#"# Local Pages build artifacts
dist-pages/
dist-site/
model.json

# Temporary files and OS metadata
*.tmp
.DS_Store
Thumbs.db
"#;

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
    pub target_dir: PathBuf,
    pub planned_files: Vec<String>,
    pub status: CheckStatus,
    pub diagnostics: Vec<Diagnostic>,
    pub conflicts: Vec<PathConflict>,
    pub can_create: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InitProjectOutcome {
    pub target_dir: PathBuf,
    pub created_files: Vec<String>,
    pub status: CheckStatus,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InitProjectError {
    InvalidTargetDir { path: PathBuf, message: String },
    PathConflicts(Vec<PathConflict>),
    ValidationFailed(Vec<Diagnostic>),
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
            Self::ValidationFailed(diags) => {
                writeln!(
                    f,
                    "planned Architecture Project failed validation ({} diagnostic(s)):",
                    diags.len()
                )?;
                for d in diags {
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
    diagnostics: Vec<Diagnostic>,
    conflicts: Vec<PathConflict>,
}

impl StagedPlan {
    fn can_create(&self) -> bool {
        self.conflicts.is_empty()
            && !self
                .diagnostics
                .iter()
                .any(|d| d.severity == Severity::Error)
    }
}

pub fn preview_init_project(
    request: &InitProjectRequest,
) -> Result<InitProjectPreview, InitProjectError> {
    let plan = build_staged_plan(request)?;
    let can_create = plan.can_create();
    Ok(InitProjectPreview {
        target_dir: request.target_dir.clone(),
        planned_files: plan.planned_paths.into_iter().collect(),
        status: plan.status,
        diagnostics: plan.diagnostics,
        conflicts: plan.conflicts,
        can_create,
    })
}

pub fn init_project(request: &InitProjectRequest) -> Result<InitProjectOutcome, InitProjectError> {
    let plan = build_staged_plan(request)?;

    if !plan.conflicts.is_empty() {
        return Err(InitProjectError::PathConflicts(plan.conflicts));
    }
    if plan
        .diagnostics
        .iter()
        .any(|d| d.severity == Severity::Error)
    {
        return Err(InitProjectError::ValidationFailed(plan.diagnostics));
    }

    write_planned_files(&request.target_dir, &plan.files)?;

    Ok(InitProjectOutcome {
        target_dir: request.target_dir.clone(),
        created_files: plan.files.keys().cloned().collect(),
        status: plan.status,
        diagnostics: plan.diagnostics,
    })
}

fn validate_target_dir(target_dir: &Path) -> Result<(), InitProjectError> {
    if target_dir.as_os_str().is_empty() {
        return Err(InitProjectError::InvalidTargetDir {
            path: target_dir.to_path_buf(),
            message: "target directory path must not be empty".to_string(),
        });
    }
    if let Ok(meta) = fs::symlink_metadata(target_dir) {
        if !meta.is_dir() {
            return Err(InitProjectError::InvalidTargetDir {
                path: target_dir.to_path_buf(),
                message: "target path exists and is not a directory".to_string(),
            });
        }
    } else {
        // Ensure no existing ancestor path component is a regular file.
        for ancestor in target_dir.ancestors().skip(1) {
            if ancestor.as_os_str().is_empty() {
                break;
            }
            if let Ok(meta) = fs::symlink_metadata(ancestor) {
                if !meta.is_dir() {
                    return Err(InitProjectError::InvalidTargetDir {
                        path: target_dir.to_path_buf(),
                        message: format!(
                            "ancestor path '{}' exists and is not a directory",
                            ancestor.display()
                        ),
                    });
                }
                break;
            }
        }
    }
    Ok(())
}

fn build_staged_plan(request: &InitProjectRequest) -> Result<StagedPlan, InitProjectError> {
    validate_target_dir(&request.target_dir)?;

    let stage = TempDir::new().map_err(|err| InitProjectError::Io {
        path: request.target_dir.clone(),
        message: format!("failed to create staging directory: {err}"),
    })?;
    let stage_root = stage.path();

    let (project_id, project_name) = resolve_project_identity(request);
    let power_modes = request
        .power_modes
        .clone()
        .unwrap_or_else(|| DEFAULT_POWER_MODES.iter().map(|s| (*s).to_string()).collect());
    let budgets = request.budgets.clone().unwrap_or_default();

    let teams = request.teams.clone().unwrap_or_else(default_teams);
    let domains = request
        .domains
        .clone()
        .unwrap_or_else(|| default_domains(&teams));

    let (logical_file, nodes_file, networks_file, power_file, allocations_file) =
        match request.template {
            InitTemplate::Blank => (
                LogicalFile::default(),
                NodesFile {
                    nodes: request.nodes.clone().unwrap_or_default(),
                },
                NetworksFile {
                    networks: request.networks.clone().unwrap_or_default(),
                    links: Vec::new(),
                },
                PowerFile {
                    power_rails: request.power_rails.clone().unwrap_or_default(),
                    power_channels: Vec::new(),
                },
                AllocationsFile::default(),
            ),
            InitTemplate::Minimal => build_minimal_layers(
                request,
                &teams,
                &domains,
                &power_modes,
            ),
        };

    let manifest_yaml = render_manifest_yaml(
        &project_id,
        &project_name,
        request.description.as_deref(),
        &power_modes,
        &budgets,
    )?;
    let teams_yaml = render_clean_yaml(&TeamsFile {
        teams: teams.clone(),
        domains,
    })?;

    let logical_yaml = render_clean_yaml(&logical_file)?;
    let nodes_yaml = render_clean_yaml(&nodes_file)?;
    let networks_yaml = render_clean_yaml(&networks_file)?;
    let power_yaml = render_clean_yaml(&power_file)?;
    let allocations_yaml = render_clean_yaml(&allocations_file)?;

    let mut planned_paths: BTreeSet<String> = BTreeSet::new();
    let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let base_files: [(&str, String); 7] = [
        ("arction.yaml", manifest_yaml),
        ("teams.yaml", teams_yaml),
        ("logical/functions.yaml", logical_yaml),
        ("physical/nodes/nodes.yaml", nodes_yaml),
        ("physical/networks/networks.yaml", networks_yaml),
        ("physical/power/power_rails.yaml", power_yaml),
        ("allocations/function_allocations.yaml", allocations_yaml),
    ];

    for (rel, content) in base_files {
        write_stage_file(stage_root, rel, content.as_bytes())?;
        planned_paths.insert(rel.to_string());
        files.insert(rel.to_string(), content.into_bytes());
    }

    let check_report = check_project(stage_root);
    let mut diagnostics = check_report.diagnostics;

    if request.companion_files.schemas {
        let schemas_dir = stage_root.join(".arction/schemas");
        let exported = export_schemas_to_dir(&schemas_dir).map_err(|err| InitProjectError::Io {
            path: schemas_dir,
            message: format!("failed to export JSON Schemas: {err}"),
        })?;
        for path in exported {
            let rel = path
                .strip_prefix(stage_root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = fs::read(&path).map_err(|err| InitProjectError::Io {
                path: path.clone(),
                message: format!("failed to read staged schema: {err}"),
            })?;
            planned_paths.insert(rel.clone());
            files.insert(rel, bytes);
        }
        write_stage_file(
            stage_root,
            ".vscode/settings.json",
            VSCODE_SETTINGS_JSON.as_bytes(),
        )?;
        planned_paths.insert(".vscode/settings.json".to_string());
        files.insert(
            ".vscode/settings.json".to_string(),
            VSCODE_SETTINGS_JSON.as_bytes().to_vec(),
        );
    }

    if request.companion_files.codeowners {
        planned_paths.insert(".github/CODEOWNERS".to_string());
        match sync_codeowners(stage_root, None, false) {
            Ok(_) => {
                let path = stage_root.join(".github/CODEOWNERS");
                let bytes = fs::read(&path).map_err(|err| InitProjectError::Io {
                    path,
                    message: format!("failed to read staged CODEOWNERS: {err}"),
                })?;
                files.insert(".github/CODEOWNERS".to_string(), bytes);
                append_codeowners_handle_warnings(&teams, &mut diagnostics);
            }
            Err(err) => {
                diagnostics.push(codeowners_error_to_diagnostic(&err));
            }
        }
    }

    if request.companion_files.workflows {
        planned_paths.insert(".github/workflows/pr-review.yml".to_string());
        planned_paths.insert(".github/workflows/deploy-pages.yml".to_string());
        let tag = request
            .companion_files
            .workflow_release_tag
            .as_deref()
            .unwrap_or(DEFAULT_WORKFLOW_RELEASE_TAG)
            .trim();
        if !is_valid_release_tag(tag) {
            diagnostics.push(Diagnostic {
                code: "invalid_workflow_release_tag".to_string(),
                severity: Severity::Error,
                message: format!(
                    "invalid workflow release tag '{tag}'; expected a pinned release tag such as '{DEFAULT_WORKFLOW_RELEASE_TAG}'"
                ),
                file: Some(".github/workflows/pr-review.yml".to_string()),
                line: None,
                entity_id: None,
            });
        } else {
            let pr_review = render_pr_review_workflow(tag, request.companion_files.codeowners);
            let deploy_pages = render_deploy_pages_workflow(tag);
            write_stage_file(
                stage_root,
                ".github/workflows/pr-review.yml",
                pr_review.as_bytes(),
            )?;
            write_stage_file(
                stage_root,
                ".github/workflows/deploy-pages.yml",
                deploy_pages.as_bytes(),
            )?;
            files.insert(
                ".github/workflows/pr-review.yml".to_string(),
                pr_review.into_bytes(),
            );
            files.insert(
                ".github/workflows/deploy-pages.yml".to_string(),
                deploy_pages.into_bytes(),
            );
        }
    }

    if request.companion_files.gitignore {
        planned_paths.insert(".gitignore".to_string());
        write_stage_file(stage_root, ".gitignore", GITIGNORE_CONTENT.as_bytes())?;
        files.insert(
            ".gitignore".to_string(),
            GITIGNORE_CONTENT.as_bytes().to_vec(),
        );
    }

    diagnostics.sort_by(|a, b| {
        (
            a.severity,
            a.file.as_deref().unwrap_or(""),
            a.line.unwrap_or(0),
            a.code.as_str(),
            a.entity_id.as_deref().unwrap_or(""),
            a.message.as_str(),
        )
            .cmp(&(
                b.severity,
                b.file.as_deref().unwrap_or(""),
                b.line.unwrap_or(0),
                b.code.as_str(),
                b.entity_id.as_deref().unwrap_or(""),
                b.message.as_str(),
            ))
    });

    let status = if diagnostics.iter().any(|d| d.severity == Severity::Error) {
        CheckStatus::Error
    } else if diagnostics.iter().any(|d| d.severity == Severity::Warning) {
        CheckStatus::Warning
    } else {
        CheckStatus::Ok
    };

    let conflicts = detect_path_conflicts(&request.target_dir, planned_paths.iter());

    Ok(StagedPlan {
        planned_paths,
        files,
        status,
        diagnostics,
        conflicts,
    })
}

fn append_codeowners_handle_warnings(teams: &[Team], diagnostics: &mut Vec<Diagnostic>) {
    if teams.is_empty() {
        diagnostics.push(Diagnostic {
            code: "codeowners_missing_github_team".to_string(),
            severity: Severity::Warning,
            message: "CODEOWNERS is enabled, but no Teams with 'github_team' handles are configured yet; add a Team with a valid 'github_team' handle before adding owned entities or disable CODEOWNERS generation".to_string(),
            file: Some("teams.yaml".to_string()),
            line: None,
            entity_id: None,
        });
        return;
    }
    for team in teams {
        let missing = team
            .github_team
            .as_deref()
            .map(str::trim)
            .is_none_or(str::is_empty);
        if missing {
            diagnostics.push(Diagnostic {
                code: "codeowners_missing_github_team".to_string(),
                severity: Severity::Warning,
                message: format!(
                    "CODEOWNERS is enabled, but Team '{}' has no 'github_team' handle; set a valid GitHub handle before assigning ownership to this Team or disable CODEOWNERS generation",
                    team.id
                ),
                file: Some("teams.yaml".to_string()),
                line: None,
                entity_id: Some(team.id.clone()),
            });
        }
    }
}

fn is_valid_release_tag(tag: &str) -> bool {
    if tag.is_empty() || tag.eq_ignore_ascii_case("latest") || tag.contains("..") {
        return false;
    }
    let mut bytes = tag.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
}

fn render_pr_review_workflow(release_tag: &str, check_codeowners: bool) -> String {
    format!(
        r#"name: Architecture PR Review

on:
  pull_request:
    branches:
      - main

permissions:
  contents: read
  pull-requests: write

jobs:
  arction-review:
    uses: auto-ee-arch/arction/.github/workflows/pr-review.yml@{release_tag}
    with:
      version: {release_tag}
      project_path: "."
      check_codeowners: {check_codeowners}
      auto_request_reviewers: false
"#
    )
}

fn render_deploy_pages_workflow(release_tag: &str) -> String {
    format!(
        r#"name: Deploy Architecture Pages

on:
  push:
    branches:
      - main
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: "pages"
  cancel-in-progress: false

jobs:
  arction-pages:
    uses: auto-ee-arch/arction/.github/workflows/deploy-pages.yml@{release_tag}
    with:
      version: {release_tag}
      project_path: "."
"#
    )
}

fn codeowners_error_to_diagnostic(err: &CodeownersError) -> Diagnostic {
    match err {
        CodeownersError::MissingGithubHandle { team_id } => Diagnostic {
            code: "codeowners_missing_github_team".to_string(),
            severity: Severity::Error,
            message: format!(
                "CODEOWNERS is enabled, but Team '{team_id}' has no 'github_team' handle; set a valid GitHub handle or disable CODEOWNERS generation"
            ),
            file: Some("teams.yaml".to_string()),
            line: None,
            entity_id: Some(team_id.clone()),
        },
        CodeownersError::InvalidGithubHandle { team_id, handle } => Diagnostic {
            code: "codeowners_invalid_github_team".to_string(),
            severity: Severity::Error,
            message: format!(
                "CODEOWNERS is enabled, but Team '{team_id}' has invalid 'github_team' handle '{handle}'"
            ),
            file: Some("teams.yaml".to_string()),
            line: None,
            entity_id: Some(team_id.clone()),
        },
        other => Diagnostic {
            code: "codeowners_generation_failed".to_string(),
            severity: Severity::Error,
            message: other.to_string().trim().to_string(),
            file: Some(".github/CODEOWNERS".to_string()),
            line: None,
            entity_id: None,
        },
    }
}

fn detect_path_conflicts<'a>(
    target_dir: &Path,
    planned_paths: impl Iterator<Item = &'a String>,
) -> Vec<PathConflict> {
    if !target_dir.exists() {
        return Vec::new();
    }
    let mut conflicts = Vec::new();
    for rel in planned_paths {
        let full = target_dir.join(rel);
        if fs::symlink_metadata(&full).is_ok() {
            conflicts.push(PathConflict {
                path: rel.clone(),
                reason: "path already exists".to_string(),
            });
            continue;
        }
        // Check whether any intermediate parent segment exists as a non-directory file.
        let mut cursor = target_dir.to_path_buf();
        if let Some(parent) = Path::new(rel).parent() {
            for comp in parent.components() {
                cursor.push(comp);
                if let Ok(meta) = fs::symlink_metadata(&cursor) {
                    if !meta.is_dir() {
                        conflicts.push(PathConflict {
                            path: rel.clone(),
                            reason: format!(
                                "parent path '{}' exists and is not a directory",
                                cursor
                                    .strip_prefix(target_dir)
                                    .unwrap_or(&cursor)
                                    .to_string_lossy()
                                    .replace('\\', "/")
                            ),
                        });
                        break;
                    }
                }
            }
        }
    }
    conflicts
}

fn write_stage_file(stage_root: &Path, rel: &str, bytes: &[u8]) -> Result<(), InitProjectError> {
    let dest = stage_root.join(rel);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|err| InitProjectError::Io {
            path: parent.to_path_buf(),
            message: err.to_string(),
        })?;
    }
    fs::write(&dest, bytes).map_err(|err| InitProjectError::Io {
        path: dest,
        message: err.to_string(),
    })
}

fn write_planned_files(
    target_dir: &Path,
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<(), InitProjectError> {
    let mut created_dirs: Vec<PathBuf> = Vec::new();
    let mut created_files: Vec<PathBuf> = Vec::new();

    let result = (|| -> Result<(), InitProjectError> {
        ensure_dir_tracked(target_dir, &mut created_dirs)?;

        for (rel, bytes) in files {
            let dest = target_dir.join(rel);
            if let Some(parent) = dest.parent() {
                ensure_dir_tracked(parent, &mut created_dirs)?;
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&dest)
                .map_err(|err| {
                    if err.kind() == std::io::ErrorKind::AlreadyExists {
                        InitProjectError::PathConflicts(vec![PathConflict {
                            path: rel.clone(),
                            reason: "path already exists".to_string(),
                        }])
                    } else {
                        InitProjectError::Io {
                            path: dest.clone(),
                            message: err.to_string(),
                        }
                    }
                })?;
            file.write_all(bytes).map_err(|err| InitProjectError::Io {
                path: dest.clone(),
                message: err.to_string(),
            })?;
            file.sync_all().map_err(|err| InitProjectError::Io {
                path: dest.clone(),
                message: err.to_string(),
            })?;
            created_files.push(dest);
        }
        Ok(())
    })();

    if result.is_err() {
        for file in created_files.into_iter().rev() {
            let _ = fs::remove_file(file);
        }
        for dir in created_dirs.into_iter().rev() {
            let _ = fs::remove_dir(dir);
        }
    }

    result
}

fn ensure_dir_tracked(dir: &Path, created_dirs: &mut Vec<PathBuf>) -> Result<(), InitProjectError> {
    if dir.exists() {
        return Ok(());
    }
    let mut missing = Vec::new();
    let mut cursor = dir.to_path_buf();
    while !cursor.exists() {
        missing.push(cursor.clone());
        let Some(parent) = cursor.parent() else {
            break;
        };
        if parent.as_os_str().is_empty() {
            break;
        }
        cursor = parent.to_path_buf();
    }
    for path in missing.into_iter().rev() {
        fs::create_dir(&path).map_err(|err| InitProjectError::Io {
            path: path.clone(),
            message: err.to_string(),
        })?;
        created_dirs.push(path);
    }
    Ok(())
}

fn default_teams() -> Vec<Team> {
    vec![Team {
        id: "team-architecture".to_string(),
        name: "E/E Architecture Team".to_string(),
        github_team: Some("@org/ee-architecture".to_string()),
        email: None,
        description: Some("Vehicle E/E architecture governance and platform team".to_string()),
    }]
}

fn default_domains(teams: &[Team]) -> Vec<Domain> {
    vec![Domain {
        id: "domain-platform".to_string(),
        name: "Platform".to_string(),
        default_owner: teams.first().map(|t| t.id.clone()),
        description: Some("Core vehicle E/E platform domain".to_string()),
    }]
}

fn default_entity_ownership(
    teams: &[Team],
    domains: &[Domain],
) -> (Option<String>, Option<String>) {
    if let Some(dom) = domains.iter().find(|d| d.default_owner.is_some()) {
        return (Some(dom.id.clone()), None);
    }
    if let Some(dom) = domains.first() {
        return (Some(dom.id.clone()), teams.first().map(|t| t.id.clone()));
    }
    (None, teams.first().map(|t| t.id.clone()))
}

fn starter_power_draw(power_modes: &[String], scale: f64) -> BTreeMap<String, PowerDraw> {
    let mut map = BTreeMap::new();
    for mode in power_modes {
        let base_w = match mode.as_str() {
            "sleep" => 0.2,
            "standby" => 4.0,
            "normal" => 25.0,
            "peak" => 45.0,
            _ => 15.0,
        };
        map.insert(
            mode.clone(),
            PowerDraw {
                power_w: Some((base_w * scale * 100.0).round() / 100.0),
                current_a: None,
            },
        );
    }
    map
}

fn build_minimal_layers(
    request: &InitProjectRequest,
    teams: &[Team],
    domains: &[Domain],
    power_modes: &[String],
) -> (
    LogicalFile,
    NodesFile,
    NetworksFile,
    PowerFile,
    AllocationsFile,
) {
    let (domain, owner) = default_entity_ownership(teams, domains);

    let nodes = request.nodes.clone().unwrap_or_else(|| {
        vec![
            Node {
                id: "node-ccu".to_string(),
                name: "Central Compute Unit".to_string(),
                kind: NodeKind::CentralCompute,
                parent_node: None,
                domain: domain.clone(),
                owner: owner.clone(),
                voltage_v: Some(12.0),
                power_draw: starter_power_draw(power_modes, 1.0),
                compute_capacity: Some(ComputeResources {
                    cpu_cores: Some(8.0),
                    ram_mb: Some(8192.0),
                    flash_mb: Some(32768.0),
                    npu_tops: None,
                }),
                partitions: Vec::new(),
                ports: Vec::new(),
                description: Some("Primary vehicle central compute Node".to_string()),
            },
            Node {
                id: "node-zone-front".to_string(),
                name: "Front Zone Controller".to_string(),
                kind: NodeKind::ZoneController,
                parent_node: None,
                domain: domain.clone(),
                owner: owner.clone(),
                voltage_v: Some(12.0),
                power_draw: starter_power_draw(power_modes, 0.4),
                compute_capacity: Some(ComputeResources {
                    cpu_cores: Some(2.0),
                    ram_mb: Some(512.0),
                    flash_mb: Some(4096.0),
                    npu_tops: None,
                }),
                partitions: Vec::new(),
                ports: Vec::new(),
                description: Some("Front zonal gateway and I/O controller Node".to_string()),
            },
        ]
    });

    let networks = request.networks.clone().unwrap_or_else(|| {
        vec![Network {
            id: "net-eth-backbone".to_string(),
            name: "Automotive Ethernet Backbone".to_string(),
            technology: Some("ethernet".to_string()),
            topology: None,
            max_bandwidth_mbps: Some(1000.0),
            domain: domain.clone(),
            owner: owner.clone(),
            description: Some("Primary zonal Ethernet communication backbone".to_string()),
        }]
    });

    let power_rails = request.power_rails.clone().unwrap_or_else(|| {
        vec![PowerRail {
            id: "rail-12v".to_string(),
            name: "12V Primary Power Rail".to_string(),
            voltage_v: 12.0,
            max_current_a: Some(100.0),
            max_power_w: Some(1200.0),
            mode_limits: BTreeMap::new(),
            domain: domain.clone(),
            owner: owner.clone(),
            description: Some("Primary 12V vehicle electrical supply rail".to_string()),
        }]
    });

    let links = build_starter_links(&nodes, &networks, domain.clone(), owner.clone());
    let power_channels =
        build_starter_power_channels(&nodes, &power_rails, domain.clone(), owner.clone());
    let (functions, interfaces, function_allocations) =
        build_starter_logical_and_allocations(&nodes, domain, owner);

    (
        LogicalFile {
            functions,
            interfaces,
        },
        NodesFile { nodes },
        NetworksFile { networks, links },
        PowerFile {
            power_rails,
            power_channels,
        },
        AllocationsFile {
            function_allocations,
            interface_routes: Vec::new(),
        },
    )
}

fn build_starter_links(
    nodes: &[Node],
    networks: &[Network],
    domain: Option<String>,
    owner: Option<String>,
) -> Vec<Link> {
    let from = nodes
        .iter()
        .find(|n| n.id == "node-ccu")
        .or_else(|| nodes.first());
    let Some(from_node) = from else {
        return Vec::new();
    };
    let to = nodes
        .iter()
        .find(|n| n.id == "node-zone-front" && n.id != from_node.id)
        .or_else(|| nodes.iter().find(|n| n.id != from_node.id));
    let Some(to_node) = to else {
        return Vec::new();
    };

    let network = networks
        .iter()
        .find(|n| n.id == "net-eth-backbone")
        .or_else(|| networks.first())
        .map(|n| n.id.clone());

    vec![Link {
        id: "link-ccu-zone-front".to_string(),
        name: format!("{} to {} Link", from_node.name, to_node.name),
        from_node: from_node.id.clone(),
        from_port: None,
        to_node: Some(to_node.id.clone()),
        to_port: None,
        network,
        max_bandwidth_mbps: Some(1000.0),
        domain,
        owner,
        description: Some("Starter communication link between physical Nodes".to_string()),
    }]
}

fn build_starter_power_channels(
    nodes: &[Node],
    power_rails: &[PowerRail],
    domain: Option<String>,
    owner: Option<String>,
) -> Vec<PowerChannel> {
    let Some(rail) = power_rails
        .iter()
        .find(|r| r.id == "rail-12v")
        .or_else(|| power_rails.first())
    else {
        return Vec::new();
    };

    let compatible_nodes: Vec<&Node> = nodes
        .iter()
        .filter(|n| {
            n.voltage_v
                .map(|v| (v - rail.voltage_v).abs() <= 1e-6)
                .unwrap_or(true)
        })
        .collect();
    if compatible_nodes.is_empty() {
        return Vec::new();
    }

    let max_mode_current_a = estimate_peak_current_a(&compatible_nodes, rail.voltage_v);
    let max_current_a = (max_mode_current_a * 2.0).ceil().max(40.0);

    vec![PowerChannel {
        id: "pwr-ch-main".to_string(),
        name: "Primary Compute & Zone Feed".to_string(),
        source: rail.id.clone(),
        targets: compatible_nodes.iter().map(|n| n.id.clone()).collect(),
        voltage_v: Some(rail.voltage_v),
        max_current_a: Some(max_current_a),
        max_power_w: None,
        mode_limits: BTreeMap::new(),
        efficiency: None,
        share_ratio: None,
        domain,
        owner,
        description: Some("Protected supply channel feeding starter Nodes".to_string()),
    }]
}

fn estimate_peak_current_a(nodes: &[&Node], rail_voltage_v: f64) -> f64 {
    if !rail_voltage_v.is_finite() || rail_voltage_v <= 0.0 {
        return 0.0;
    }
    let mut per_mode_a: BTreeMap<&str, f64> = BTreeMap::new();
    for node in nodes {
        for (mode, draw) in &node.power_draw {
            let current = match (draw.current_a, draw.power_w) {
                (Some(i), _) if i.is_finite() && i >= 0.0 => i,
                (None, Some(w)) if w.is_finite() && w >= 0.0 => w / rail_voltage_v,
                _ => 0.0,
            };
            *per_mode_a.entry(mode.as_str()).or_insert(0.0) += current;
        }
    }
    per_mode_a.values().copied().fold(0.0, f64::max)
}

fn clamp_starter_dimension(default_val: f64, capacity: Option<f64>) -> Option<f64> {
    match capacity {
        Some(cap) if cap.is_finite() && cap > 0.0 => {
            let safe_limit = (cap * 0.25 * 100.0).floor() / 100.0;
            let chosen = default_val.min(safe_limit);
            if chosen > 0.0 {
                Some(chosen)
            } else {
                Some(cap * 0.1)
            }
        }
        Some(_) => None,
        None => Some(default_val),
    }
}

fn build_starter_logical_and_allocations(
    nodes: &[Node],
    domain: Option<String>,
    owner: Option<String>,
) -> (Vec<LogicalFunction>, Vec<Interface>, Vec<FunctionAllocation>) {
    let Some(target_node) = nodes
        .iter()
        .find(|n| n.id == "node-ccu")
        .or_else(|| nodes.first())
    else {
        return (Vec::new(), Vec::new(), Vec::new());
    };

    let (partition_id, target_capacity) = match target_node.partitions.first() {
        Some(part) => (Some(part.id.clone()), part.compute_capacity.as_ref()),
        None => (None, target_node.compute_capacity.as_ref()),
    };

    let demand = ComputeResources {
        cpu_cores: clamp_starter_dimension(1.0, target_capacity.and_then(|c| c.cpu_cores)),
        ram_mb: clamp_starter_dimension(512.0, target_capacity.and_then(|c| c.ram_mb)),
        flash_mb: clamp_starter_dimension(1024.0, target_capacity.and_then(|c| c.flash_mb)),
        npu_tops: None,
    };
    let compute_demand = if demand.cpu_cores.is_some()
        || demand.ram_mb.is_some()
        || demand.flash_mb.is_some()
    {
        Some(demand)
    } else {
        None
    };

    let functions = vec![LogicalFunction {
        id: "fn-vehicle-control".to_string(),
        name: "Vehicle Control".to_string(),
        domain: domain.clone(),
        owner: owner.clone(),
        compute_demand,
        description: Some("Starter core vehicle control LogicalFunction".to_string()),
    }];

    let interfaces = vec![Interface {
        id: "if-vehicle-state".to_string(),
        name: "Vehicle State Signal".to_string(),
        kind: InterfaceKind::Signal,
        producer: Some("fn-vehicle-control".to_string()),
        consumers: vec!["fn-vehicle-control".to_string()],
        domain: domain.clone(),
        owner: owner.clone(),
        payload_bytes: Some(64),
        rate_hz: Some(10.0),
        overhead_factor: None,
        bandwidth_mbps: None,
        avg_mbps: None,
        peak_mbps: None,
        description: Some("Starter vehicle operating state Signal".to_string()),
    }];

    let allocations = vec![FunctionAllocation {
        id: "alloc-fn-vehicle-control".to_string(),
        function: "fn-vehicle-control".to_string(),
        node: target_node.id.clone(),
        partition: partition_id,
        domain,
        owner,
    }];

    (functions, interfaces, allocations)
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
        schema_version: SUPPORTED_SCHEMA_VERSION,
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
    let pruned = prune_nulls_and_empty_maps(raw);
    match pruned {
        Some(YamlValue::Mapping(m)) if m.is_empty() => Ok(None),
        other => Ok(other),
    }
}

fn render_clean_yaml<T: Serialize>(value: &T) -> Result<String, InitProjectError> {
    let raw = serde_yaml_ng::to_value(value).map_err(|err| InitProjectError::Io {
        path: PathBuf::from("<yaml>"),
        message: format!("failed to serialize YAML: {err}"),
    })?;
    let cleaned = prune_nulls_keep_top_level(raw);
    let mut yaml = serde_yaml_ng::to_string(&cleaned).map_err(|err| InitProjectError::Io {
        path: PathBuf::from("<yaml>"),
        message: format!("failed to render YAML: {err}"),
    })?;
    if !yaml.ends_with('\n') {
        yaml.push('\n');
    }
    Ok(yaml)
}

fn prune_nulls_and_empty_maps(value: YamlValue) -> Option<YamlValue> {
    match value {
        YamlValue::Null => None,
        YamlValue::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                if let Some(cleaned) = prune_nulls_and_empty_maps(v) {
                    out.insert(k, cleaned);
                }
            }
            if out.is_empty() {
                None
            } else {
                Some(YamlValue::Mapping(out))
            }
        }
        YamlValue::Sequence(seq) => {
            let out: Vec<YamlValue> = seq
                .into_iter()
                .filter_map(prune_nulls_and_empty_maps)
                .collect();
            Some(YamlValue::Sequence(out))
        }
        other => Some(other),
    }
}

fn prune_nulls_keep_top_level(value: YamlValue) -> YamlValue {
    match value {
        YamlValue::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                let cleaned = match v {
                    YamlValue::Sequence(seq) => YamlValue::Sequence(
                        seq.into_iter()
                            .filter_map(prune_nulls_and_empty_maps_in_entity)
                            .collect(),
                    ),
                    other => prune_nulls_and_empty_maps_in_entity(other)
                        .unwrap_or(YamlValue::Sequence(Vec::new())),
                };
                out.insert(k, cleaned);
            }
            YamlValue::Mapping(out)
        }
        other => other,
    }
}

fn prune_nulls_and_empty_maps_in_entity(value: YamlValue) -> Option<YamlValue> {
    match value {
        YamlValue::Null => None,
        YamlValue::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                match v {
                    YamlValue::Null => {}
                    YamlValue::Sequence(seq) if seq.is_empty() => {}
                    YamlValue::Mapping(inner) if inner.is_empty() => {}
                    other => {
                        if let Some(cleaned) = prune_nulls_and_empty_maps_in_entity(other) {
                            out.insert(k, cleaned);
                        }
                    }
                }
            }
            Some(YamlValue::Mapping(out))
        }
        YamlValue::Sequence(seq) => Some(YamlValue::Sequence(
            seq.into_iter()
                .filter_map(prune_nulls_and_empty_maps_in_entity)
                .collect(),
        )),
        other => Some(other),
    }
}
