use crate::loader::normalize_rel_path;
use crate::mutation::{atomic_write_file, WriteObserver};
use crate::yaml_edit::format_yaml_key;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_VIEWS_LAYOUT_DIR: &str = ".arction/views";

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NodeLayout {
    pub x: f64,
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ViewLayout {
    pub view: String,
    pub nodes: BTreeMap<String, NodeLayout>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct LayoutFile {
    #[serde(default)]
    view: Option<String>,
    #[serde(default)]
    nodes: BTreeMap<String, NodeLayout>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LayoutError {
    InvalidViewName { view: String, message: String },
    InvalidCoordinates { file: String, message: String },
    ParseError { file: String, message: String },
    DuplicateView { file: String, view: String },
    IoError(String),
}

impl LayoutError {
    pub fn file(&self) -> Option<&str> {
        match self {
            Self::InvalidCoordinates { file, .. }
            | Self::ParseError { file, .. }
            | Self::DuplicateView { file, .. } => Some(file.as_str()),
            Self::InvalidViewName { .. } | Self::IoError(_) => None,
        }
    }
}

impl fmt::Display for LayoutError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidViewName { view, message } => {
                write!(f, "invalid layout view name '{view}': {message}")
            }
            Self::InvalidCoordinates { file, message } => {
                write!(f, "invalid layout override '{file}': {message}")
            }
            Self::ParseError { file, message } => {
                write!(f, "invalid layout override '{file}': {message}")
            }
            Self::DuplicateView { file, view } => {
                write!(
                    f,
                    "invalid layout override '{file}': duplicate layout override for view '{view}'"
                )
            }
            Self::IoError(msg) => write!(f, "I/O error: {msg}"),
        }
    }
}

impl std::error::Error for LayoutError {}

pub fn validate_view_name(view: &str) -> Result<(), LayoutError> {
    if view.is_empty() {
        return Err(LayoutError::InvalidViewName {
            view: view.to_string(),
            message: "view name must not be empty".to_string(),
        });
    }
    if view.contains('/') || view.contains('\\') || view.contains("..") {
        return Err(LayoutError::InvalidViewName {
            view: view.to_string(),
            message: "view name must be a single path segment without separators or '..'".to_string(),
        });
    }
    let valid = view
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return Err(LayoutError::InvalidViewName {
            view: view.to_string(),
            message: "view name must contain only ASCII letters, digits, '-' or '_'".to_string(),
        });
    }
    Ok(())
}

fn validate_node_layout(file: &str, node_id: &str, pos: &NodeLayout) -> Result<(), LayoutError> {
    if node_id.trim().is_empty() {
        return Err(LayoutError::InvalidCoordinates {
            file: file.to_string(),
            message: "layout node id must not be empty".to_string(),
        });
    }
    if !pos.x.is_finite() || !pos.y.is_finite() {
        return Err(LayoutError::InvalidCoordinates {
            file: file.to_string(),
            message: format!("node '{node_id}' has non-finite x/y coordinates"),
        });
    }
    if let Some(w) = pos.width {
        if !w.is_finite() || w <= 0.0 {
            return Err(LayoutError::InvalidCoordinates {
                file: file.to_string(),
                message: format!("node '{node_id}' width must be a finite positive number"),
            });
        }
    }
    if let Some(h) = pos.height {
        if !h.is_finite() || h <= 0.0 {
            return Err(LayoutError::InvalidCoordinates {
                file: file.to_string(),
                message: format!("node '{node_id}' height must be a finite positive number"),
            });
        }
    }
    Ok(())
}

fn list_layout_files(project_root: &Path) -> Result<Vec<PathBuf>, LayoutError> {
    let views_dir = project_root.join(DEFAULT_VIEWS_LAYOUT_DIR);
    if !views_dir.exists() {
        return Ok(Vec::new());
    }
    if !views_dir.is_dir() {
        return Err(LayoutError::ParseError {
            file: DEFAULT_VIEWS_LAYOUT_DIR.to_string(),
            message: "expected a directory".to_string(),
        });
    }

    let mut files: Vec<PathBuf> = Vec::new();
    let entries = fs::read_dir(&views_dir).map_err(|err| {
        LayoutError::IoError(format!(
            "failed to read layout directory '{}': {err}",
            views_dir.display()
        ))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| {
            LayoutError::IoError(format!(
                "failed to iterate layout directory '{}': {err}",
                views_dir.display()
            ))
        })?;
        let path = entry.path();
        if path.is_file() && layout_view_stem(&path).is_some() {
            files.push(path);
        }
    }
    files.sort();
    Ok(files)
}

fn load_view_layouts_with_paths(
    project_root: &Path,
) -> Result<BTreeMap<String, (PathBuf, ViewLayout)>, LayoutError> {
    let files = list_layout_files(project_root)?;
    let mut layouts = BTreeMap::new();

    for path in files {
        let rel = normalize_rel_path(project_root, &path);
        let default_view = layout_view_stem(&path).unwrap_or_default();
        let content = fs::read_to_string(&path).map_err(|err| {
            LayoutError::IoError(format!("failed to read layout file '{rel}': {err}"))
        })?;
        let parsed: LayoutFile = serde_yaml_ng::from_str::<Option<LayoutFile>>(&content)
            .map_err(|err| LayoutError::ParseError {
                file: rel.clone(),
                message: err.to_string(),
            })?
            .unwrap_or_default();

        let view_name = match parsed.view {
            Some(v) if !v.trim().is_empty() => v,
            Some(_) => {
                return Err(LayoutError::ParseError {
                    file: rel,
                    message: "'view' must not be empty".to_string(),
                });
            }
            None => default_view,
        };

        validate_view_name(&view_name)?;

        for (node_id, pos) in &parsed.nodes {
            validate_node_layout(&rel, node_id, pos)?;
        }

        if layouts.contains_key(&view_name) {
            return Err(LayoutError::DuplicateView {
                file: rel,
                view: view_name,
            });
        }

        layouts.insert(
            view_name.clone(),
            (
                path,
                ViewLayout {
                    view: view_name,
                    nodes: parsed.nodes,
                },
            ),
        );
    }

    Ok(layouts)
}

/// Find existing layout file(s) under `.arction/views/` that declare `view` (matching either
/// explicit `view:` field or filename stem when `view:` is omitted).
fn find_existing_files_for_view(project_root: &Path, view: &str) -> Result<Vec<PathBuf>, LayoutError> {
    let files = list_layout_files(project_root)?;
    let mut matched = Vec::new();
    for path in files {
        let stem = layout_view_stem(&path).unwrap_or_default();
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(parsed) = serde_yaml_ng::from_str::<Option<LayoutFile>>(&content) {
                let effective_view = parsed
                    .and_then(|f| f.view)
                    .filter(|v| !v.trim().is_empty())
                    .unwrap_or(stem);
                if effective_view == view {
                    matched.push(path);
                }
            } else if stem == view {
                matched.push(path);
            }
        } else if stem == view {
            matched.push(path);
        }
    }
    Ok(matched)
}

/// Load all decoupled view layout override files under `.arction/views/*.layout.{yaml,yml}`.
pub fn load_view_layouts(project_root: &Path) -> Result<BTreeMap<String, ViewLayout>, LayoutError> {
    let with_paths = load_view_layouts_with_paths(project_root)?;
    Ok(with_paths
        .into_iter()
        .map(|(view, (_path, layout))| (view, layout))
        .collect())
}

/// Discover the actual project-relative file path for every loaded `.arction/views/*.layout.{yaml,yml}` file.
pub fn load_view_layout_files(project_root: &Path) -> Result<BTreeMap<String, String>, LayoutError> {
    let with_paths = load_view_layouts_with_paths(project_root)?;
    Ok(with_paths
        .into_iter()
        .map(|(view, (path, _layout))| (view, normalize_rel_path(project_root, &path)))
        .collect())
}

/// Returns `true` when `rel_path` is a `.arction/views/*.layout.{yaml,yml}` file.
pub fn is_view_layout_rel_path(rel_path: &str) -> bool {
    let clean = rel_path.replace('\\', "/");
    let Some(file_name) = clean.strip_prefix(&format!("{DEFAULT_VIEWS_LAYOUT_DIR}/")) else {
        return false;
    };
    !file_name.contains('/') && layout_view_stem(Path::new(file_name)).is_some()
}

/// Validate candidate layout file content before writing it to `rel_path`, checking YAML schema,
/// view name, finite positive coordinates, and duplicate view declarations against sibling files.
pub fn validate_view_layout_content(
    project_root: &Path,
    rel_path: &str,
    content: &str,
) -> Result<ViewLayout, LayoutError> {
    let clean_rel = rel_path.replace('\\', "/");
    let default_view = layout_view_stem(Path::new(&clean_rel)).unwrap_or_default();
    let parsed: LayoutFile = serde_yaml_ng::from_str::<Option<LayoutFile>>(content)
        .map_err(|err| LayoutError::ParseError {
            file: clean_rel.clone(),
            message: err.to_string(),
        })?
        .unwrap_or_default();

    let view_name = match parsed.view {
        Some(v) if !v.trim().is_empty() => v,
        Some(_) => {
            return Err(LayoutError::ParseError {
                file: clean_rel,
                message: "'view' must not be empty".to_string(),
            });
        }
        None => default_view,
    };

    validate_view_name(&view_name)?;
    for (node_id, pos) in &parsed.nodes {
        validate_node_layout(&clean_rel, node_id, pos)?;
    }

    for existing_path in list_layout_files(project_root)? {
        let existing_rel = normalize_rel_path(project_root, &existing_path);
        if existing_rel == clean_rel {
            continue;
        }
        let existing_stem = layout_view_stem(&existing_path).unwrap_or_default();
        if let Ok(existing_content) = fs::read_to_string(&existing_path) {
            if let Ok(existing_parsed) =
                serde_yaml_ng::from_str::<Option<LayoutFile>>(&existing_content)
            {
                let effective_view = existing_parsed
                    .and_then(|f| f.view)
                    .filter(|v| !v.trim().is_empty())
                    .unwrap_or(existing_stem);
                if effective_view == view_name {
                    return Err(LayoutError::DuplicateView {
                        file: clean_rel,
                        view: view_name,
                    });
                }
            }
        }
    }

    Ok(ViewLayout {
        view: view_name,
        nodes: parsed.nodes,
    })
}

/// Load a single view's decoupled layout override from `.arction/views/`.
pub fn load_view_layout(project_root: &Path, view: &str) -> Result<Option<ViewLayout>, LayoutError> {
    validate_view_name(view)?;
    let mut all = load_view_layouts(project_root)?;
    Ok(all.remove(view))
}

/// Resolve the layout file path for `view`, reusing any existing file that already declares `view`
/// (including custom-stemmed files or `.layout.yml`) so writes never create conflicting duplicates.
pub fn resolve_view_layout_path(project_root: &Path, view: &str) -> Result<PathBuf, LayoutError> {
    validate_view_name(view)?;
    let existing = find_existing_files_for_view(project_root, view)?;
    if let Some(first) = existing.into_iter().next() {
        return Ok(first);
    }

    let views_dir = project_root.join(DEFAULT_VIEWS_LAYOUT_DIR);
    let yaml_path = views_dir.join(format!("{view}.layout.yaml"));
    let yml_path = views_dir.join(format!("{view}.layout.yml"));
    if !yaml_path.exists() && yml_path.exists() {
        Ok(yml_path)
    } else {
        Ok(yaml_path)
    }
}

/// Write a complete `ViewLayout` to `.arction/views/<view>.layout.yaml` with deterministic key sorting.
pub fn write_view_layout(project_root: &Path, layout: &ViewLayout) -> Result<PathBuf, LayoutError> {
    write_view_layout_observed(project_root, layout, None)
}

pub fn write_view_layout_observed(project_root: &Path, layout: &ViewLayout,
    observer: Option<&dyn WriteObserver>,
) -> Result<PathBuf, LayoutError> {
    validate_view_name(&layout.view)?;
    let target = resolve_view_layout_path(project_root, &layout.view)?;
    let rel = normalize_rel_path(project_root, &target);

    for (node_id, pos) in &layout.nodes {
        validate_node_layout(&rel, node_id, pos)?;
    }

    let rendered = serialize_view_layout(layout);
    if let Some(observer) = observer {
        observer.before_write(&rel, rendered.as_bytes());
    }
    atomic_write_file(&target, rendered.as_bytes()).map_err(|err| {
        LayoutError::IoError(format!("failed to write layout file '{rel}': {err}"))
    })?;

    Ok(target)
}

/// Insert or update node coordinates in `.arction/views/<view>.layout.yaml`, preserving untouched
/// nodes and deterministic alphabetical key sorting.
pub fn upsert_view_node_layouts(
    project_root: &Path,
    view: &str,
    updates: BTreeMap<String, NodeLayout>,
) -> Result<ViewLayout, LayoutError> {
    upsert_view_node_layouts_observed(project_root, view, updates, None)
}

pub fn upsert_view_node_layouts_observed(
    project_root: &Path,
    view: &str,
    updates: BTreeMap<String, NodeLayout>,
    observer: Option<&dyn WriteObserver>,
) -> Result<ViewLayout, LayoutError> {
    validate_view_name(view)?;
    let target = resolve_view_layout_path(project_root, view)?;
    let rel = normalize_rel_path(project_root, &target);

    for (node_id, pos) in &updates {
        validate_node_layout(&rel, node_id, pos)?;
    }

    let mut layout = load_view_layout(project_root, view)?.unwrap_or_else(|| ViewLayout {
        view: view.to_string(),
        nodes: BTreeMap::new(),
    });
    for (node_id, pos) in updates {
        layout.nodes.insert(node_id, pos);
    }

    write_view_layout_observed(project_root, &layout, observer)?;
    Ok(layout)
}

/// Remove specific node coordinate overrides from `.arction/views/<view>.layout.yaml`.
/// Returns `Ok(None)` if no layout file existed for `view`.
pub fn remove_view_node_layouts(
    project_root: &Path,
    view: &str,
    node_ids: &[String],
) -> Result<Option<ViewLayout>, LayoutError> {
    validate_view_name(view)?;
    let Some(mut layout) = load_view_layout(project_root, view)? else {
        return Ok(None);
    };

    for id in node_ids {
        layout.nodes.remove(id);
    }
    write_view_layout(project_root, &layout)?;
    Ok(Some(layout))
}

/// Remove the `.arction/views/<view>.layout.{yaml,yml}` file(s) (and any custom-named layout file
/// declaring `view`) so the view falls back cleanly to auto-layout.
/// Returns `true` if at least one file was deleted.
pub fn reset_view_layout(project_root: &Path, view: &str) -> Result<bool, LayoutError> {
    reset_view_layout_observed(project_root, view, None)
}

pub fn reset_view_layout_observed(project_root: &Path, view: &str,
    observer: Option<&dyn WriteObserver>,
) -> Result<bool, LayoutError> {
    validate_view_name(view)?;
    let mut targets: std::collections::BTreeSet<PathBuf> =
        find_existing_files_for_view(project_root, view)?
            .into_iter()
            .collect();
    let views_dir = project_root.join(DEFAULT_VIEWS_LAYOUT_DIR);
    for ext in ["layout.yaml", "layout.yml"] {
        let path = views_dir.join(format!("{view}.{ext}"));
        if path.exists() {
            targets.insert(path);
        }
    }

    let mut removed = false;
    for path in targets {
        if path.exists() {
            if let Some(observer) = observer {
                observer.before_remove(&normalize_rel_path(project_root, &path));
            }
            fs::remove_file(&path).map_err(|err| {
                LayoutError::IoError(format!(
                    "failed to remove layout file '{}': {err}",
                    path.display()
                ))
            })?;
            removed = true;
        }
    }
    Ok(removed)
}

fn serialize_view_layout(layout: &ViewLayout) -> String {
    let mut out = String::new();
    out.push_str(&format!("view: {}\n", format_yaml_key(&layout.view)));
    if layout.nodes.is_empty() {
        out.push_str("nodes: {}\n");
        return out;
    }

    out.push_str("nodes:\n");
    for (node_id, pos) in &layout.nodes {
        out.push_str(&format!("  {}:\n", format_yaml_key(node_id)));
        out.push_str(&format!("    x: {}\n", format_coord(pos.x)));
        out.push_str(&format!("    y: {}\n", format_coord(pos.y)));
        if let Some(w) = pos.width {
            out.push_str(&format!("    width: {}\n", format_coord(w)));
        }
        if let Some(h) = pos.height {
            out.push_str(&format!("    height: {}\n", format_coord(h)));
        }
    }
    out
}

fn format_coord(value: f64) -> String {
    let normalized = if value == 0.0 { 0.0 } else { value };
    serde_yaml_ng::to_string(&normalized)
        .unwrap_or_else(|_| normalized.to_string())
        .trim()
        .to_string()
}

fn layout_view_stem(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let lower = name.to_ascii_lowercase();
    let suffix_len = if lower.ends_with(".layout.yaml") {
        ".layout.yaml".len()
    } else if lower.ends_with(".layout.yml") {
        ".layout.yml".len()
    } else {
        return None;
    };
    let stem = &name[..name.len() - suffix_len];
    if stem.is_empty() {
        None
    } else {
        Some(stem.to_string())
    }
}
