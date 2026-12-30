use crate::diff::{DiffError, DiffSide};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::thread::JoinHandle;
use tempfile::TempDir;

const MANIFEST_FILENAME: &str = "arction.yaml";

pub(crate) enum ResolvedProjectDir {
    Existing(PathBuf),
    Temporary(TempDir),
}

impl ResolvedProjectDir {
    pub(crate) fn path(&self) -> &Path {
        match self {
            Self::Existing(p) => p.as_path(),
            Self::Temporary(d) => d.path(),
        }
    }
}

/// Execution policy for Git child processes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GitCommandPolicy {
    /// Block Git transport fetches (including lazy partial-clone downloads).
    pub offline: bool,
    /// Pass `--no-optional-locks` so read-only queries never contend with index locks.
    pub read_only: bool,
    /// Hide console windows when spawning Git from a GUI app on Windows.
    pub suppress_window: bool,
}

impl GitCommandPolicy {
    pub const fn inherit() -> Self {
        Self {
            offline: false,
            read_only: false,
            suppress_window: false,
        }
    }

    pub const fn desktop_offline() -> Self {
        Self {
            offline: true,
            read_only: true,
            suppress_window: true,
        }
    }

    pub fn command(self, repo_root: &Path) -> Command {
        let mut cmd = Command::new("git");
        if self.offline {
            // Older Git versions don't understand GIT_NO_LAZY_FETCH.
            cmd.env("GIT_NO_LAZY_FETCH", "1")
                .env("GIT_ALLOW_PROTOCOL", "");
        }
        if self.read_only {
            cmd.arg("--no-optional-locks");
        }
        #[cfg(windows)]
        if self.suppress_window {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.arg("-C").arg(repo_root);
        cmd
    }
}

#[derive(Clone, Copy)]
enum TargetOrigin {
    PathOrRef,
    GitRefOnly,
}

struct GitSnapshotContext<'a> {
    side: DiffSide,
    rev: &'a str,
    repo_root: &'a Path,
    policy: GitCommandPolicy,
    origin: TargetOrigin,
}

impl<'a> GitSnapshotContext<'a> {
    fn invalid_target(&self, reason: impl Into<String>) -> DiffError {
        invalid_target(self.side, self.rev, reason)
    }

    fn run_git_output(&self, args: &[&str], action: &str) -> Result<Output, DiffError> {
        self.policy
            .command(self.repo_root)
            .args(args)
            .output()
            .map_err(|err| self.invalid_target(format!("failed to {action}: {err}")))
    }

    fn resolve_tree_oid(&self) -> Result<String, DiffError> {
        if self.rev.is_empty() || self.rev.starts_with('-') {
            return Err(self.invalid_target("invalid Git reference name"));
        }

        let prefix_out = self.run_git_output(&["rev-parse", "--show-prefix"], "execute git")?;
        if !prefix_out.status.success() {
            let reason = match self.origin {
                TargetOrigin::PathOrRef => format!(
                    "neither an existing directory nor inside a Git repository at '{}'",
                    self.repo_root.display()
                ),
                TargetOrigin::GitRefOnly => format!(
                    "project directory '{}' is not inside a Git repository",
                    self.repo_root.display()
                ),
            };
            return Err(self.invalid_target(reason));
        }

        let prefix = String::from_utf8_lossy(&prefix_out.stdout)
            .trim()
            .trim_end_matches('/')
            .to_string();

        let treeish = if prefix.is_empty() {
            format!("{}^{{tree}}", self.rev)
        } else {
            format!("{}:{prefix}", self.rev)
        };

        let verify_out = self.run_git_output(
            &["rev-parse", "--verify", "--quiet", "--end-of-options", &treeish],
            "execute git rev-parse",
        )?;
        if !verify_out.status.success() {
            let reason = match self.origin {
                TargetOrigin::PathOrRef => format!(
                    "neither an existing directory nor a valid Git ref in '{}'",
                    self.repo_root.display()
                ),
                TargetOrigin::GitRefOnly => format!(
                    "not a valid Git ref in '{}'",
                    self.repo_root.display()
                ),
            };
            return Err(self.invalid_target(reason));
        }

        Ok(String::from_utf8_lossy(&verify_out.stdout)
            .trim()
            .to_string())
    }

    fn resolve_git_tree_entries(&self, tree_oid: &str) -> Result<Vec<(String, PathBuf)>, DiffError> {
        let ls_out = self.run_git_output(
            &["ls-tree", "--full-tree", "-r", "-z", tree_oid],
            &format!("list Git tree '{tree_oid}'"),
        )?;
        if !ls_out.status.success() {
            return Err(self.invalid_target(format!(
                "git ls-tree failed: {}",
                String::from_utf8_lossy(&ls_out.stderr).trim()
            )));
        }

        let mut entries = Vec::new();
        for raw in ls_out.stdout.split(|&b| b == 0) {
            if raw.is_empty() {
                continue;
            }
            let Some(tab_pos) = raw.iter().position(|&b| b == b'\t') else {
                continue;
            };
            let meta = std::str::from_utf8(&raw[..tab_pos]).unwrap_or("");
            let Ok(rel_str) = std::str::from_utf8(&raw[tab_pos + 1..]) else {
                continue;
            };
            let mut parts = meta.split_whitespace();
            let mode = parts.next().unwrap_or("");
            let kind = parts.next().unwrap_or("");
            let oid = parts.next().unwrap_or("");

            if kind != "blob" || (mode != "100644" && mode != "100755") {
                continue;
            }
            let rel_path = PathBuf::from(rel_str);
            if is_safe_rel_path(&rel_path) {
                entries.push((oid.to_string(), rel_path));
            }
        }

        Ok(entries)
    }

    fn materialize_tree_oid(&self, tree_oid: &str) -> Result<TempDir, DiffError> {
        let entries = self.resolve_git_tree_entries(tree_oid)?;
        let temp_dir = TempDir::new().map_err(|err| {
            self.invalid_target(format!("failed to create temporary directory: {err}"))
        })?;
        if !entries.is_empty() {
            self.materialize_blobs(&entries, temp_dir.path())?;
        }
        Ok(temp_dir)
    }

    fn materialize(&self) -> Result<TempDir, DiffError> {
        let tree_oid = self.resolve_tree_oid()?;
        self.materialize_tree_oid(&tree_oid)
    }

    fn materialize_blobs(
        &self,
        entries: &[(String, PathBuf)],
        dest_root: &Path,
    ) -> Result<(), DiffError> {
        let mut child = self
            .policy
            .command(self.repo_root)
            .args(["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| self.invalid_target(format!("failed to spawn git cat-file: {err}")))?;

        let mut stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");

        let oids: Vec<String> = entries.iter().map(|(oid, _)| oid.clone()).collect();
        let writer = std::thread::spawn(move || -> io::Result<()> {
            for oid in oids {
                writeln!(stdin, "{oid}")?;
            }
            stdin.flush()?;
            Ok(())
        });

        let guard = CatFileGuard {
            child: Some(child),
            writer: Some(writer),
        };

        let mut reader = BufReader::new(stdout);
        let mut header = String::new();
        let mut nl_buf = [0u8; 1];

        for (expected_oid, rel_path) in entries {
            header.clear();
            let read_bytes = reader.read_line(&mut header).map_err(|err| {
                self.invalid_target(format!("failed to read git cat-file header: {err}"))
            })?;
            if read_bytes == 0 {
                return Err(self.invalid_target(format!(
                    "Git could not read blob '{expected_oid}'. Fetch missing objects outside Arction."
                )));
            }

            let mut parts = header.trim_end_matches(['\r', '\n']).split_whitespace();
            let _oid = parts.next().unwrap_or("");
            let obj_type = parts.next().unwrap_or("");
            let size_str = parts.next().unwrap_or("");
            if obj_type != "blob" {
                return Err(self.invalid_target(format!(
                    "expected blob for '{expected_oid}', got '{header}'"
                )));
            }
            let size: usize = size_str.parse().map_err(|err| {
                self.invalid_target(format!("invalid blob size '{size_str}': {err}"))
            })?;

            let mut content = vec![0u8; size];
            reader.read_exact(&mut content).map_err(|err| {
                self.invalid_target(format!("failed to read blob '{expected_oid}': {err}"))
            })?;
            reader.read_exact(&mut nl_buf).map_err(|err| {
                self.invalid_target(format!("failed to read blob delimiter: {err}"))
            })?;

            let dest = dest_root.join(rel_path);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|err| {
                    self.invalid_target(format!(
                        "failed to create directory '{}': {err}",
                        parent.display()
                    ))
                })?;
            }
            fs::write(&dest, &content).map_err(|err| {
                self.invalid_target(format!("failed to write '{}': {err}", dest.display()))
            })?;
        }

        drop(reader);
        guard.finish(self.side, self.rev)
    }
}

pub(crate) fn resolve_target_dir(
    side: DiffSide,
    target: &str,
    repo_root: &Path,
) -> Result<ResolvedProjectDir, DiffError> {
    let as_path = Path::new(target);

    // 1. Absolute filesystem paths are never Git references.
    if as_path.is_absolute() {
        if as_path.is_dir() {
            return Ok(ResolvedProjectDir::Existing(as_path.to_path_buf()));
        }
        return Err(invalid_target(side, target, "directory does not exist"));
    }

    // 2. Pure dot-paths (`.` / `..`) are always filesystem targets anchored to `repo_root`.
    if matches!(target, "." | "..") {
        let candidate = repo_root.join(as_path);
        if candidate.is_dir() {
            return Ok(ResolvedProjectDir::Existing(candidate));
        }
        return Err(invalid_target(
            side,
            target,
            format!("directory '{}' does not exist", candidate.display()),
        ));
    }

    let snapshot_ctx = GitSnapshotContext {
        side,
        rev: target,
        repo_root,
        policy: GitCommandPolicy::inherit(),
        origin: TargetOrigin::PathOrRef,
    };

    // 3. A bare name shared by a ref and a project means the ref, as in
    // Desktop. An explicit ./path or ../path always selects the directory.
    let repo_candidate = repo_root.join(as_path);
    let project = [repo_candidate.as_path(), as_path]
        .into_iter()
        .find(|path| is_project_dir(path))
        .map(Path::to_path_buf);
    if let Some(path) = project {
        let explicit = matches!(
            as_path.components().next(),
            Some(Component::CurDir | Component::ParentDir)
        );
        if !explicit {
            if let Ok(tree_oid) = snapshot_ctx.resolve_tree_oid() {
                return snapshot_ctx
                    .materialize_tree_oid(&tree_oid)
                    .map(ResolvedProjectDir::Temporary);
            }
        }
        return Ok(ResolvedProjectDir::Existing(path));
    }

    // 4. Try resolving as a Git reference inside `repo_root`.
    //    This prevents a branch/tag named after a non-project subdirectory (e.g., `logical`,
    //    `physical`, `allocations`, `docs`) from being hijacked as a local directory.
    let git_err = if repo_root.is_dir() {
        match snapshot_ctx.materialize() {
            Ok(temp_dir) => return Ok(ResolvedProjectDir::Temporary(temp_dir)),
            Err(err) => Some(err),
        }
    } else {
        None
    };

    // 5. Fallback: if the target is an existing directory without `arction.yaml`
    //    (and not a valid Git ref), return it so the project loader reports `manifest_not_found`.
    if repo_candidate.is_dir() {
        return Ok(ResolvedProjectDir::Existing(repo_candidate));
    }
    if as_path.is_dir() {
        return Ok(ResolvedProjectDir::Existing(as_path.to_path_buf()));
    }

    if let Some(err) = git_err {
        return Err(err);
    }

    Err(invalid_target(
        side,
        target,
        format!(
            "path does not exist and repository directory '{}' does not exist",
            repo_root.display()
        ),
    ))
}

pub(crate) fn materialize_git_ref(
    side: DiffSide,
    rev: &str,
    repo_root: &Path,
    policy: GitCommandPolicy,
) -> Result<TempDir, DiffError> {
    GitSnapshotContext {
        side,
        rev,
        repo_root,
        policy,
        origin: TargetOrigin::GitRefOnly,
    }
    .materialize()
}

pub(crate) fn resolve_commit_oid(
    rev: &str,
    repo_root: &Path,
    policy: GitCommandPolicy,
) -> Option<String> {
    if rev.is_empty() || rev.starts_with('-') {
        return None;
    }
    let commitish = format!("{rev}^{{commit}}");
    let out = policy
        .command(repo_root)
        .args(["rev-parse", "--verify", "--quiet", "--end-of-options", &commitish])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if oid.is_empty() {
        None
    } else {
        Some(oid)
    }
}

fn is_project_dir(path: &Path) -> bool {
    path.is_dir() && path.join(MANIFEST_FILENAME).is_file()
}

fn invalid_target(side: DiffSide, target: &str, reason: impl Into<String>) -> DiffError {
    DiffError::InvalidTarget {
        side,
        target: target.to_string(),
        reason: reason.into(),
    }
}

/// Ensures the spawned `git cat-file --batch` child process and its stdin writer
/// thread are always cleaned up, even on early error returns.
struct CatFileGuard {
    child: Option<Child>,
    writer: Option<JoinHandle<io::Result<()>>>,
}

impl CatFileGuard {
    fn finish(mut self, side: DiffSide, rev: &str) -> Result<(), DiffError> {
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
        if let Some(mut child) = self.child.take() {
            let status = child.wait().map_err(|err| {
                invalid_target(side, rev, format!("failed waiting for git cat-file: {err}"))
            })?;
            if !status.success() {
                return Err(invalid_target(
                    side,
                    rev,
                    "git cat-file exited with non-zero status",
                ));
            }
        }
        Ok(())
    }
}

impl Drop for CatFileGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}

fn is_safe_rel_path(path: &Path) -> bool {
    !path.is_absolute()
        && path
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}
