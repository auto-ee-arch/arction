use crate::diff::DiffError;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use tempfile::TempDir;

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

pub(crate) fn resolve_target_dir(
    side: &'static str,
    spec: &str,
    repo_root: &Path,
) -> Result<ResolvedProjectDir, DiffError> {
    let as_path = Path::new(spec);
    if as_path.is_dir() {
        return Ok(ResolvedProjectDir::Existing(as_path.to_path_buf()));
    }

    if !repo_root.is_dir() {
        return Err(DiffError::InvalidTarget {
            side,
            target: spec.to_string(),
            reason: format!(
                "path does not exist and repository directory '{}' does not exist",
                repo_root.display()
            ),
        });
    }

    let temp_dir = materialize_git_tree(side, spec, repo_root)?;
    Ok(ResolvedProjectDir::Temporary(temp_dir))
}

fn materialize_git_tree(
    side: &'static str,
    rev: &str,
    repo_root: &Path,
) -> Result<TempDir, DiffError> {
    if rev.is_empty() || rev.starts_with('-') {
        return Err(DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: "invalid Git reference name".to_string(),
        });
    }

    let prefix_out = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["rev-parse", "--show-prefix"])
        .output()
        .map_err(|err| DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!("failed to execute git: {err}"),
        })?;

    if !prefix_out.status.success() {
        return Err(DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!(
                "neither an existing directory nor inside a Git repository at '{}'",
                repo_root.display()
            ),
        });
    }

    let prefix = String::from_utf8_lossy(&prefix_out.stdout)
        .trim()
        .trim_end_matches('/')
        .to_string();

    let treeish = if prefix.is_empty() {
        format!("{rev}^{{tree}}")
    } else {
        format!("{rev}:{prefix}")
    };

    let verify_out = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["rev-parse", "--verify", "--quiet", &treeish])
        .output()
        .map_err(|err| DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!("failed to execute git rev-parse: {err}"),
        })?;

    if !verify_out.status.success() {
        return Err(DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!(
                "neither an existing directory nor a valid Git ref in '{}'",
                repo_root.display()
            ),
        });
    }

    let tree_oid = String::from_utf8_lossy(&verify_out.stdout)
        .trim()
        .to_string();

    let ls_out = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["ls-tree", "-r", "-z", &tree_oid])
        .output()
        .map_err(|err| DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!("failed to list Git tree '{tree_oid}': {err}"),
        })?;

    if !ls_out.status.success() {
        return Err(DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!(
                "git ls-tree failed: {}",
                String::from_utf8_lossy(&ls_out.stderr).trim()
            ),
        });
    }

    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    for raw in ls_out.stdout.split(|&b| b == 0) {
        if raw.is_empty() {
            continue;
        }
        let Some(tab_pos) = raw.iter().position(|&b| b == b'\t') else {
            continue;
        };
        let meta = std::str::from_utf8(&raw[..tab_pos]).unwrap_or("");
        let rel_str = match std::str::from_utf8(&raw[tab_pos + 1..]) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let mut parts = meta.split_whitespace();
        let mode = parts.next().unwrap_or("");
        let kind = parts.next().unwrap_or("");
        let oid = parts.next().unwrap_or("");

        if kind != "blob" || (mode != "100644" && mode != "100755") {
            continue;
        }
        let rel_path = PathBuf::from(rel_str);
        if !is_safe_rel_path(&rel_path) {
            continue;
        }
        entries.push((oid.to_string(), rel_path));
    }

    let temp_dir = TempDir::new().map_err(|err| DiffError::InvalidTarget {
        side,
        target: rev.to_string(),
        reason: format!("failed to create temporary directory: {err}"),
    })?;

    if entries.is_empty() {
        return Ok(temp_dir);
    }

    let mut child = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!("failed to spawn git cat-file: {err}"),
        })?;

    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");

    let oids: Vec<String> = entries.iter().map(|(oid, _)| oid.clone()).collect();
    let write_handle = std::thread::spawn(move || -> std::io::Result<()> {
        for oid in oids {
            writeln!(stdin, "{oid}")?;
        }
        stdin.flush()?;
        Ok(())
    });

    let mut reader = BufReader::new(stdout);
    let mut header = String::new();
    let mut nl_buf = [0u8; 1];

    for (expected_oid, rel_path) in &entries {
        header.clear();
        let read_bytes = reader.read_line(&mut header).map_err(|err| DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!("failed to read git cat-file header: {err}"),
        })?;
        if read_bytes == 0 {
            return Err(DiffError::InvalidTarget {
                side,
                target: rev.to_string(),
                reason: format!("unexpected EOF from git cat-file while reading blob '{expected_oid}'"),
            });
        }

        let mut parts = header.trim_end_matches(['\r', '\n']).split_whitespace();
        let _oid = parts.next().unwrap_or("");
        let obj_type = parts.next().unwrap_or("");
        let size_str = parts.next().unwrap_or("");
        if obj_type != "blob" {
            return Err(DiffError::InvalidTarget {
                side,
                target: rev.to_string(),
                reason: format!("expected blob for '{expected_oid}', got '{header}'"),
            });
        }
        let size: usize = size_str.parse().map_err(|err| DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!("invalid blob size '{size_str}': {err}"),
        })?;

        let mut content = vec![0u8; size];
        reader
            .read_exact(&mut content)
            .map_err(|err| DiffError::InvalidTarget {
                side,
                target: rev.to_string(),
                reason: format!("failed to read blob '{expected_oid}': {err}"),
            })?;
        reader
            .read_exact(&mut nl_buf)
            .map_err(|err| DiffError::InvalidTarget {
                side,
                target: rev.to_string(),
                reason: format!("failed to read blob delimiter: {err}"),
            })?;

        let dest = temp_dir.path().join(rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|err| DiffError::InvalidTarget {
                side,
                target: rev.to_string(),
                reason: format!("failed to create directory '{}': {err}", parent.display()),
            })?;
        }
        fs::write(&dest, &content).map_err(|err| DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: format!("failed to write '{}': {err}", dest.display()),
        })?;
    }

    let _ = write_handle.join();
    let status = child.wait().map_err(|err| DiffError::InvalidTarget {
        side,
        target: rev.to_string(),
        reason: format!("failed waiting for git cat-file: {err}"),
    })?;
    if !status.success() {
        return Err(DiffError::InvalidTarget {
            side,
            target: rev.to_string(),
            reason: "git cat-file exited with non-zero status".to_string(),
        });
    }

    Ok(temp_dir)
}

fn is_safe_rel_path(path: &Path) -> bool {
    !path.is_absolute()
        && path
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}
