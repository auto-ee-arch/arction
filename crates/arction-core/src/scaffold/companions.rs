use super::fs_stage::StageBuilder;
use super::{CompanionFilesConfig, InitProjectError, DEFAULT_WORKFLOW_RELEASE_TAG};
use crate::codeowners::{sync_codeowners, CodeownersError, DEFAULT_CODEOWNERS_REL_PATH};
use crate::problems::{Problem, Severity};
use crate::loader::normalize_rel_path;
use crate::model::Team;
use crate::schema::export_schemas_to_dir;
use std::fs;

const VSCODE_SETTINGS_JSON: &str = r#"{
  "yaml.schemas": {
    "./.arction/schemas/arction.schema.json": "arction.yaml",
    "./.arction/schemas/teams.schema.json": ["teams.yaml", "teams.yml"],
    "./.arction/schemas/communication.schema.json": "communication/**/*.y*ml",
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

pub(super) fn stage_companion_files(
    config: &CompanionFilesConfig,
    teams: &[Team],
    stage: &mut StageBuilder,
    problems: &mut Vec<Problem>,
) -> Result<(), InitProjectError> {
    if config.schemas {
        stage_schemas_and_vscode(stage)?;
    }
    if config.codeowners {
        stage_codeowners(teams, stage, problems)?;
    }
    if config.workflows {
        stage_workflows(config, stage, problems)?;
    }
    if config.gitignore {
        stage.write_file(".gitignore", GITIGNORE_CONTENT.as_bytes().to_vec())?;
    }
    Ok(())
}

fn stage_schemas_and_vscode(stage: &mut StageBuilder) -> Result<(), InitProjectError> {
    let schemas_dir = stage.root().join(".arction/schemas");
    let exported = export_schemas_to_dir(&schemas_dir).map_err(|err| InitProjectError::Io {
        path: schemas_dir,
        message: format!("failed to export JSON Schemas: {err}"),
    })?;
    for path in exported {
        let rel = normalize_rel_path(stage.root(), &path);
        let bytes = fs::read(&path).map_err(|err| InitProjectError::Io {
            path: path.clone(),
            message: format!("failed to read staged schema: {err}"),
        })?;
        stage.record_existing_file(rel, bytes);
    }
    stage.write_file(
        ".vscode/settings.json",
        VSCODE_SETTINGS_JSON.as_bytes().to_vec(),
    )?;
    Ok(())
}

fn stage_codeowners(
    teams: &[Team],
    stage: &mut StageBuilder,
    problems: &mut Vec<Problem>,
) -> Result<(), InitProjectError> {
    stage.reserve_path(DEFAULT_CODEOWNERS_REL_PATH);
    match sync_codeowners(stage.root(), None, false) {
        Ok(_) => {
            let path = stage.root().join(DEFAULT_CODEOWNERS_REL_PATH);
            let bytes = fs::read(&path).map_err(|err| InitProjectError::Io {
                path,
                message: format!("failed to read staged CODEOWNERS: {err}"),
            })?;
            stage.record_existing_file(DEFAULT_CODEOWNERS_REL_PATH.to_string(), bytes);
            append_codeowners_handle_warnings(teams, problems);
        }
        Err(err) => {
            problems.push(codeowners_error_to_problem(&err));
        }
    }
    Ok(())
}

fn stage_workflows(
    config: &CompanionFilesConfig,
    stage: &mut StageBuilder,
    problems: &mut Vec<Problem>,
) -> Result<(), InitProjectError> {
    stage.reserve_path(".github/workflows/pr-review.yml");
    stage.reserve_path(".github/workflows/deploy-pages.yml");
    let tag = config
        .workflow_release_tag
        .as_deref()
        .unwrap_or(DEFAULT_WORKFLOW_RELEASE_TAG)
        .trim();
    if !is_valid_release_tag(tag) {
        problems.push(Problem {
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
        let pr_review = render_pr_review_workflow(tag, config.codeowners);
        let deploy_pages = render_deploy_pages_workflow(tag);
        stage.write_file(".github/workflows/pr-review.yml", pr_review.into_bytes())?;
        stage.write_file(
            ".github/workflows/deploy-pages.yml",
            deploy_pages.into_bytes(),
        )?;
    }
    Ok(())
}

fn append_codeowners_handle_warnings(teams: &[Team], problems: &mut Vec<Problem>) {
    if teams.is_empty() {
        problems.push(Problem {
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
            problems.push(Problem {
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

fn codeowners_error_to_problem(err: &CodeownersError) -> Problem {
    match err {
        CodeownersError::MissingGithubHandle { team_id } => Problem {
            code: "codeowners_missing_github_team".to_string(),
            severity: Severity::Error,
            message: format!(
                "CODEOWNERS is enabled, but Team '{team_id}' has no 'github_team' handle; set a valid GitHub handle or disable CODEOWNERS generation"
            ),
            file: Some("teams.yaml".to_string()),
            line: None,
            entity_id: Some(team_id.clone()),
        },
        CodeownersError::InvalidGithubHandle { team_id, handle } => Problem {
            code: "codeowners_invalid_github_team".to_string(),
            severity: Severity::Error,
            message: format!(
                "CODEOWNERS is enabled, but Team '{team_id}' has invalid 'github_team' handle '{handle}'"
            ),
            file: Some("teams.yaml".to_string()),
            line: None,
            entity_id: Some(team_id.clone()),
        },
        other => Problem {
            code: "codeowners_generation_failed".to_string(),
            severity: Severity::Error,
            message: other.to_string().trim().to_string(),
            file: Some(DEFAULT_CODEOWNERS_REL_PATH.to_string()),
            line: None,
            entity_id: None,
        },
    }
}
