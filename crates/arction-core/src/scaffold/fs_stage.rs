use super::{InitProjectError, PathConflict};
use crate::loader::normalize_rel_path;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

pub(super) struct StageBuilder {
    stage: TempDir,
    planned_paths: BTreeSet<String>,
    files: BTreeMap<String, Vec<u8>>,
}

impl StageBuilder {
    pub(super) fn new(target_dir: &Path) -> Result<Self, InitProjectError> {
        let stage = TempDir::new().map_err(|err| InitProjectError::Io {
            path: target_dir.to_path_buf(),
            message: format!("failed to create staging directory: {err}"),
        })?;
        Ok(Self {
            stage,
            planned_paths: BTreeSet::new(),
            files: BTreeMap::new(),
        })
    }

    pub(super) fn root(&self) -> &Path {
        self.stage.path()
    }

    pub(super) fn reserve_path(&mut self, rel: impl Into<String>) {
        self.planned_paths.insert(rel.into());
    }

    pub(super) fn write_file(
        &mut self,
        rel: impl Into<String>,
        bytes: Vec<u8>,
    ) -> Result<(), InitProjectError> {
        let rel = rel.into();
        let dest = self.stage.path().join(&rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|err| InitProjectError::Io {
                path: parent.to_path_buf(),
                message: err.to_string(),
            })?;
        }
        fs::write(&dest, &bytes).map_err(|err| InitProjectError::Io {
            path: dest,
            message: err.to_string(),
        })?;
        self.planned_paths.insert(rel.clone());
        self.files.insert(rel, bytes);
        Ok(())
    }

    pub(super) fn record_existing_file(&mut self, rel: String, bytes: Vec<u8>) {
        self.planned_paths.insert(rel.clone());
        self.files.insert(rel, bytes);
    }

    pub(super) fn into_parts(self) -> (BTreeSet<String>, BTreeMap<String, Vec<u8>>) {
        (self.planned_paths, self.files)
    }
}

pub(super) fn validate_target_dir(target_dir: &Path) -> Result<(), InitProjectError> {
    if target_dir.as_os_str().is_empty() {
        return Err(InitProjectError::InvalidTargetDir {
            path: target_dir.to_path_buf(),
            message: "target directory path must not be empty".to_string(),
        });
    }
    match fs::metadata(target_dir) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(InitProjectError::InvalidTargetDir {
                    path: target_dir.to_path_buf(),
                    message: "target path exists and is not a directory".to_string(),
                });
            }
        }
        Err(_) if fs::symlink_metadata(target_dir).is_ok() => {
            return Err(InitProjectError::InvalidTargetDir {
                path: target_dir.to_path_buf(),
                message: "target path is a broken symlink".to_string(),
            });
        }
        Err(_) => {
            // Ensure no existing ancestor path component is a regular file or broken symlink.
            for ancestor in target_dir.ancestors().skip(1) {
                if ancestor.as_os_str().is_empty() {
                    break;
                }
                match fs::metadata(ancestor) {
                    Ok(meta) => {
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
                    Err(_) if fs::symlink_metadata(ancestor).is_ok() => {
                        return Err(InitProjectError::InvalidTargetDir {
                            path: target_dir.to_path_buf(),
                            message: format!(
                                "ancestor path '{}' is a broken symlink",
                                ancestor.display()
                            ),
                        });
                    }
                    Err(_) => {}
                }
            }
        }
    }
    Ok(())
}

pub(super) fn detect_path_conflicts<'a>(
    target_dir: &Path,
    planned_paths: impl Iterator<Item = &'a String>,
) -> Vec<PathConflict> {
    if !target_dir.exists() {
        return Vec::new();
    }
    let mut conflicts = Vec::new();
    'planned: for rel in planned_paths {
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
                                normalize_rel_path(target_dir, &cursor)
                            ),
                        });
                        continue 'planned;
                    }
                }
            }
        }
        let full = target_dir.join(rel);
        if fs::symlink_metadata(&full).is_ok() {
            conflicts.push(PathConflict {
                path: rel.clone(),
                reason: "path already exists".to_string(),
            });
        }
    }
    let communication = target_dir.join("communication");
    if fs::symlink_metadata(&communication).is_ok_and(|meta| meta.is_dir()) {
        if let Err(err) = check_communication_inputs(target_dir, communication, &mut conflicts) {
            conflicts.push(PathConflict {
                path: "communication".into(),
                reason: format!("cannot inspect existing communication inputs: {err}"),
            });
        }
    }
    conflicts.sort_by(|a, b| a.path.cmp(&b.path));
    conflicts.dedup_by(|a, b| a.path == b.path);
    conflicts
}

// The v2 loader reads all communication YAML, including files absent from staging.
fn check_communication_inputs(
    target_dir: &Path,
    root: PathBuf,
    conflicts: &mut Vec<PathConflict>,
) -> std::io::Result<()> {
    let mut pending = vec![root];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            let path = entry.path();
            if kind.is_dir() {
                pending.push(path);
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let reason = if kind.is_symlink() {
                "cannot safely inspect symbolic links under communication/"
            } else if name.ends_with(".yaml") || name.ends_with(".yml") {
                "existing YAML would be loaded as communication data"
            } else {
                continue;
            };
            let rel = normalize_rel_path(target_dir, &path);
            conflicts.push(PathConflict {
                path: rel,
                reason: reason.into(),
            });
        }
    }
    Ok(())
}

pub(super) fn write_planned_files(
    target_dir: &Path,
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<(), InitProjectError> {
    write_planned_files_with(target_dir, files, |_dest, file, bytes| {
        file.write_all(bytes)?;
        file.sync_all()
    })
}

fn write_planned_files_with<F>(
    target_dir: &Path,
    files: &BTreeMap<String, Vec<u8>>,
    mut write_fn: F,
) -> Result<(), InitProjectError>
where
    F: FnMut(&Path, &mut fs::File, &[u8]) -> std::io::Result<()>,
{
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
            created_files.push(dest.clone());
            write_fn(&dest, &mut file, bytes).map_err(|err| InitProjectError::Io {
                path: dest.clone(),
                message: err.to_string(),
            })?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_planned_files_rolls_back_partial_file_and_dirs_when_write_fails() {
        let parent = TempDir::new().expect("create parent tempdir");
        let target = parent.path().join("new-project");

        let mut files = BTreeMap::new();
        files.insert("arction.yaml".to_string(), b"schema_version: 1\n".to_vec());
        files.insert(
            "logical/functions.yaml".to_string(),
            b"functions: []\n".to_vec(),
        );

        let err = write_planned_files_with(&target, &files, |dest, file, bytes| {
            if dest.ends_with("logical/functions.yaml") {
                file.write_all(&bytes[..4])?;
                return Err(std::io::Error::other("simulated disk full during write"));
            }
            file.write_all(bytes)?;
            file.sync_all()
        })
        .expect_err("expected simulated I/O error");

        assert!(matches!(err, InitProjectError::Io { .. }));
        assert!(
            !target.join("logical/functions.yaml").exists(),
            "partial file must be removed during rollback"
        );
        assert!(
            !target.exists(),
            "newly created target directory must be completely removed on failure"
        );
    }
}
