use crate::{load_project_snapshot, DesktopCommandError, DesktopErrorCode, DesktopProjectSnapshot};
use arction_core::mutation::{atomic_write_file, WriteObserver};
use arction_core::{generate_codeowners, DEFAULT_CODEOWNERS_REL_PATH};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Status {
    Current,
    Drift,
    Unavailable { message: String },
}

fn pending_content(root: &Path) -> Result<Option<String>, String> {
    let generated = generate_codeowners(root).map_err(|err| err.to_string())?;
    let target = root.join(DEFAULT_CODEOWNERS_REL_PATH);
    // The core writer replaces the file atomically. Reject redirected parents
    // and special files before even reading the existing rules.
    for path in [root.join(".github"), target.clone()] {
        let metadata = match path.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == ErrorKind::NotFound => break,
            Err(err) => return Err(err.to_string()),
        };
        let expected_type = if path == target {
            metadata.is_file()
        } else {
            metadata.is_dir()
        };
        if !expected_type
            || crate::normalize_path(&path.canonicalize().map_err(|e| e.to_string())?) != path
        {
            return Err(format!("Unsafe CODEOWNERS path: {}", path.display()));
        }
    }
    match fs::read(target) {
        Ok(bytes) if bytes == generated.content.as_bytes() => return Ok(None),
        Err(err) if err.kind() != ErrorKind::NotFound => return Err(err.to_string()),
        _ => {}
    }
    Ok(Some(generated.content))
}

pub fn status(root: &Path) -> Status {
    match pending_content(root) {
        Ok(None) => Status::Current,
        Ok(Some(_)) => Status::Drift,
        Err(message) => Status::Unavailable { message },
    }
}

pub fn sync(
    root: &Path,
    observer: &dyn WriteObserver,
) -> Result<DesktopProjectSnapshot, DesktopCommandError> {
    let error = |message| DesktopCommandError::new(DesktopErrorCode::FileError, message);
    if let Some(content) = pending_content(root).map_err(error)? {
        observer.before_write(DEFAULT_CODEOWNERS_REL_PATH, content.as_bytes());
        atomic_write_file(&root.join(DEFAULT_CODEOWNERS_REL_PATH), content.as_bytes())
            .map_err(|err| error(err.to_string()))?;
    }
    load_project_snapshot(root)
}
