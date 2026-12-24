use crate::GitStatus;
use std::path::Path;
use std::process::Command;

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
    Command::new("git")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .ok()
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
        &["-c", "core.quotepath=false", "status", "--porcelain=v1"],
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
