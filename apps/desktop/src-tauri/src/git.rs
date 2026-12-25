use crate::{normalize_path, GitStatus};
use arction_core::GitCommandPolicy;
use std::path::{Path, PathBuf};

impl GitStatus {
    pub fn not_a_repo() -> Self {
        Self {
            is_git_repo: false,
            branch: None,
            modified_files: 0,
            repo_root: None,
        }
    }
}

fn run_git_readonly(dir: &Path, args: &[&str]) -> Option<std::process::Output> {
    GitCommandPolicy::desktop_offline()
        .command(dir)
        .args(args)
        .output()
        .ok()
}

/// SHA and revision expressions have no symbolic ref. Keep the original in that case.
pub fn full_ref(dir: &Path, base: &str) -> Option<String> {
    let output = run_git_readonly(
        dir,
        &[
            "rev-parse",
            "--verify",
            "--symbolic-full-name",
            "--end-of-options",
            base,
        ],
    )?;
    let name = String::from_utf8(output.stdout).ok()?;
    let name = name.trim();
    (output.status.success() && name.starts_with("refs/")).then(|| name.to_owned())
}

/// Lists read-only candidate Git base refs (`HEAD`, local branches, and
/// remote-tracking branches) for the Local Impact Preview selector.
pub fn list_refs(dir: &Path) -> Vec<String> {
    let Some(toplevel_out) = run_git_readonly(dir, &["rev-parse", "--show-toplevel"]) else {
        return Vec::new();
    };
    if !toplevel_out.status.success() {
        return Vec::new();
    }

    let mut refs = Vec::new();
    let has_head = run_git_readonly(dir, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .is_some_and(|out| out.status.success());
    if has_head {
        refs.push("HEAD".to_string());
    }

    let Some(output) = run_git_readonly(
        dir,
        &[
            "for-each-ref",
            "--sort=refname",
            "--format=%(refname)\t%(refname:short)\t%(symref)",
            "refs/heads",
            "refs/remotes",
        ],
    ) else {
        return refs;
    };
    if !output.status.success() {
        return refs;
    }

    let mut local_branches = Vec::new();
    let mut remote_branches = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let mut parts = line.splitn(3, '\t');
        let full = parts.next().unwrap_or("").trim();
        let short = parts.next().unwrap_or("").trim();
        let symref = parts.next().unwrap_or("").trim();
        if short.is_empty() || !symref.is_empty() {
            continue;
        }
        if full.starts_with("refs/heads/") {
            local_branches.push(short.to_string());
        } else if full.starts_with("refs/remotes/") {
            remote_branches.push(short.to_string());
        }
    }

    for branch in local_branches.into_iter().chain(remote_branches) {
        if !refs.contains(&branch) {
            refs.push(branch);
        }
    }
    refs
}

/// Resolves any Git metadata directories (`.git` dir and common dir for worktrees)
/// that live outside `project_dir`, so the live watcher can observe branch switches
/// and commits when opening a project nested inside a parent repo or Git worktree.
pub fn resolve_external_git_dirs(project_dir: &Path) -> Vec<PathBuf> {
    let normalized_project = normalize_path(project_dir);
    let mut external_dirs = Vec::new();

    for flag in ["--git-dir", "--git-common-dir"] {
        let Some(out) = run_git_readonly(&normalized_project, &["rev-parse", flag]) else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if raw.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(&raw);
        let resolved = if candidate.is_absolute() {
            candidate
        } else {
            normalized_project.join(candidate)
        };
        let canonical = resolved
            .canonicalize()
            .map(|p| normalize_path(&p))
            .unwrap_or_else(|_| normalize_path(&resolved));

        if !canonical.is_dir() || canonical.starts_with(&normalized_project) {
            continue;
        }
        if !external_dirs.contains(&canonical) {
            external_dirs.push(canonical);
        }
    }

    external_dirs
}

pub fn read_git_status(project_dir: &Path) -> GitStatus {
    let Some(toplevel_out) = run_git_readonly(project_dir, &["rev-parse", "--show-toplevel"]) else {
        return GitStatus::not_a_repo();
    };
    if !toplevel_out.status.success() {
        return GitStatus::not_a_repo();
    }

    let repo_root = String::from_utf8_lossy(&toplevel_out.stdout)
        .trim()
        .to_string();
    if repo_root.is_empty() {
        return GitStatus::not_a_repo();
    }

    let branch = read_branch_name(project_dir);
    let modified_files = read_modified_file_count(project_dir);

    GitStatus {
        is_git_repo: true,
        branch,
        modified_files,
        repo_root: Some(repo_root),
    }
}

fn read_branch_name(project_dir: &Path) -> Option<String> {
    if let Some(sym_out) = run_git_readonly(project_dir, &["symbolic-ref", "--short", "HEAD"]) {
        if sym_out.status.success() {
            let name = String::from_utf8_lossy(&sym_out.stdout).trim().to_string();
            if !name.is_empty() {
                return Some(name);
            }
        }
    }

    if let Some(sha_out) = run_git_readonly(project_dir, &["rev-parse", "--short", "HEAD"]) {
        if sha_out.status.success() {
            let sha = String::from_utf8_lossy(&sha_out.stdout).trim().to_string();
            if !sha.is_empty() {
                return Some(format!("HEAD ({sha})"));
            }
        }
    }

    Some("HEAD".to_string())
}

fn read_modified_file_count(project_dir: &Path) -> usize {
    let Some(status_out) = run_git_readonly(
        project_dir,
        &[
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v1",
            "--",
            ".",
        ],
    ) else {
        return 0;
    };
    if !status_out.status.success() {
        return 0;
    }

    String::from_utf8_lossy(&status_out.stdout)
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count()
}
