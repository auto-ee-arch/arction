use crate::model::SourceSpan;
use crate::yaml_cst::{
    block_scalar_header_indent, consume_block_scalar, extract_section_item_spans,
    is_blank_or_comment, is_doc_marker, is_sequence_dash, leading_indent, parse_mapping_key,
    scan_flow_and_quotes, split_lines, strip_inline_comment, LineInfo,
};
use serde_yaml_ng::Value;

#[derive(Debug, Clone)]
pub(crate) struct MappingEntry {
    pub key: String,
    pub key_line_idx: usize,
    pub key_col: usize,
    pub is_on_dash_line: bool,
    pub dash_col: usize,
    pub colon_byte_in_line: usize,
    pub end_line_idx: usize,
    pub has_inline_value: bool,
    pub is_flow_value: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct SeqItemRange {
    pub start_line_idx: usize,
    pub end_line_idx: usize,
}

pub(crate) fn detect_line_ending(src: &str) -> &'static str {
    if src.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

/// Format a YAML scalar value cleanly, preferring plain scalars when safe and double-quoting
/// whenever YAML syntax requires it.
pub(crate) fn format_yaml_scalar(value: &Value) -> Result<String, String> {
    match value {
        Value::Null => Ok("null".to_string()),
        Value::Bool(b) => Ok(if *b { "true" } else { "false" }.to_string()),
        Value::Number(n) => {
            let s = serde_yaml_ng::to_string(n).map_err(|e| e.to_string())?;
            Ok(s.trim().to_string())
        }
        Value::String(s) => {
            if is_safe_plain_scalar(s) {
                Ok(s.clone())
            } else {
                serde_json::to_string(s).map_err(|e| e.to_string())
            }
        }
        _ => Err("expected scalar YAML value".to_string()),
    }
}

pub(crate) fn format_yaml_key(key: &str) -> String {
    if is_safe_plain_key(key) {
        key.to_string()
    } else {
        serde_json::to_string(key).unwrap_or_else(|_| format!("\"{key}\""))
    }
}

fn is_safe_plain_key(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "true" | "false" | "yes" | "no" | "on" | "off" | "null" | "~"
    ) {
        return false;
    }
    let first = s.as_bytes()[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn is_safe_plain_scalar(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    if s.starts_with(' ') || s.ends_with(' ') || s.starts_with('\t') || s.ends_with('\t') {
        return false;
    }
    if s.chars().any(|c| c.is_control()) {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "true" | "false" | "yes" | "no" | "on" | "off" | "null" | "~" | ".inf" | "-.inf" | "+.inf" | ".nan"
    ) {
        return false;
    }
    if s.parse::<i64>().is_ok() || s.parse::<f64>().is_ok() {
        return false;
    }
    if s.starts_with("0x") || s.starts_with("0o") || s.starts_with("0b") {
        return false;
    }
    let first = s.as_bytes()[0];
    if matches!(
        first,
        b'-' | b'?' | b':' | b',' | b'[' | b']' | b'{' | b'}' | b'#' | b'&' | b'*' | b'!' | b'|'
            | b'>' | b'\'' | b'"' | b'%' | b'@' | b'`'
    ) {
        return false;
    }
    if s.contains(": ") || s.ends_with(':') || s.contains(" #") || s.contains("\t#") {
        return false;
    }
    true
}

/// Render a `key: value` mapping entry at `indent` using `eol`.
pub(crate) fn render_mapping_entry(
    key: &str,
    value: &Value,
    indent: usize,
    eol: &str,
) -> Result<String, String> {
    let pad = " ".repeat(indent);
    let key_str = format_yaml_key(key);
    render_key_value_with_prefix(&format!("{pad}{key_str}:"), value, indent, eol)
}

/// Render a sequence item mapping at `dash_indent` (keys sit at `dash_indent + 2`).
pub(crate) fn render_sequence_item_mapping(
    value: &Value,
    dash_indent: usize,
    eol: &str,
) -> Result<String, String> {
    let Value::Mapping(map) = value else {
        return Err("expected YAML mapping for entity item".to_string());
    };
    let dash_pad = " ".repeat(dash_indent);
    let key_indent = dash_indent + 2;
    if map.is_empty() {
        return Ok(format!("{dash_pad}- {{}}{eol}"));
    }

    let mut out = String::new();
    for (idx, (k, v)) in map.iter().enumerate() {
        let key_str = match k {
            Value::String(s) => format_yaml_key(s),
            other => format_yaml_scalar(other)?,
        };
        let prefix = if idx == 0 {
            format!("{dash_pad}- {key_str}:")
        } else {
            format!("{}{key_str}:", " ".repeat(key_indent))
        };
        out.push_str(&render_key_value_with_prefix(&prefix, v, key_indent, eol)?);
    }
    Ok(out)
}

fn render_key_value_with_prefix(
    prefix: &str,
    value: &Value,
    key_indent: usize,
    eol: &str,
) -> Result<String, String> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => {
            let scalar = format_yaml_scalar(value)?;
            Ok(format!("{prefix} {scalar}{eol}"))
        }
        Value::String(s) if s.contains('\n') => {
            let body_pad = " ".repeat(key_indent + 2);
            let chomp = if s.ends_with('\n') { "|" } else { "|-" };
            let mut out = format!("{prefix} {chomp}{eol}");
            let trimmed = s.strip_suffix('\n').unwrap_or(s);
            for line in trimmed.split('\n') {
                if line.is_empty() {
                    out.push_str(eol);
                } else {
                    out.push_str(&format!("{body_pad}{line}{eol}"));
                }
            }
            Ok(out)
        }
        Value::String(_) => {
            let scalar = format_yaml_scalar(value)?;
            Ok(format!("{prefix} {scalar}{eol}"))
        }
        Value::Sequence(items) => {
            if items.is_empty() {
                return Ok(format!("{prefix} []{eol}"));
            }
            let item_indent = key_indent + 2;
            let item_pad = " ".repeat(item_indent);
            let mut out = format!("{prefix}{eol}");
            for item in items {
                match item {
                    Value::Mapping(_) => {
                        out.push_str(&render_sequence_item_mapping(item, item_indent, eol)?);
                    }
                    Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
                        let scalar = format_yaml_scalar(item)?;
                        out.push_str(&format!("{item_pad}- {scalar}{eol}"));
                    }
                    _ => {
                        let yaml = serde_yaml_ng::to_string(item).map_err(|e| e.to_string())?;
                        for (j, line) in yaml.lines().enumerate() {
                            if j == 0 {
                                out.push_str(&format!("{item_pad}- {line}{eol}"));
                            } else {
                                out.push_str(&format!("{item_pad}  {line}{eol}"));
                            }
                        }
                    }
                }
            }
            Ok(out)
        }
        Value::Mapping(map) => {
            if map.is_empty() {
                return Ok(format!("{prefix} {{}}{eol}"));
            }
            let child_indent = key_indent + 2;
            let mut out = format!("{prefix}{eol}");
            for (k, v) in map {
                let key_str = match k {
                    Value::String(s) => s.as_str(),
                    _ => return Err("non-string mapping key".to_string()),
                };
                out.push_str(&render_mapping_entry(key_str, v, child_indent, eol)?);
            }
            Ok(out)
        }
        Value::Tagged(_) => Err("tagged YAML values are not supported".to_string()),
    }
}

/// Parse direct child entries of a YAML block mapping spanning `start_idx..=end_idx` (0-based line indices).
pub(crate) fn parse_mapping_entries(
    lines: &[LineInfo<'_>],
    start_idx: usize,
    end_idx: usize,
) -> Vec<MappingEntry> {
    let mut entries: Vec<MappingEntry> = Vec::new();
    let mut map_col: Option<usize> = None;
    let mut i = start_idx;
    let mut flow_depth = 0usize;
    let mut in_single = false;
    let mut in_double = false;

    while i <= end_idx && i < lines.len() {
        let line = lines[i].content;
        if flow_depth > 0 || in_single || in_double {
            let (fd, s, d) = scan_flow_and_quotes(line, flow_depth, in_single, in_double);
            flow_depth = fd;
            in_single = s;
            in_double = d;
            if !is_blank_or_comment(line) {
                if let Some(last) = entries.last_mut() {
                    last.end_line_idx = i;
                }
            }
            i += 1;
            continue;
        }

        if is_blank_or_comment(line) {
            i += 1;
            continue;
        }

        let indent = leading_indent(line);
        let slice = &line[indent..];

        // First line may be a sequence item dash (`- key: value` or bare `-`)
        let (is_dash, dash_col, key_col, key_slice) = if i == start_idx && is_sequence_dash(slice) {
            let after_dash = slice.strip_prefix('-').unwrap_or("");
            let trimmed = after_dash.trim_start();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                // Bare `-` on its own line; mapping starts on the next line
                i += 1;
                continue;
            }
            let col = indent + 1 + (after_dash.len() - trimmed.len());
            (true, indent, col, trimmed)
        } else {
            (false, indent, indent, slice)
        };

        let expected_col = *map_col.get_or_insert(key_col);

        if key_col == expected_col {
            if let Some((key, rel_colon, rest)) = parse_mapping_key(key_slice) {
                let (code_rest, _) = strip_inline_comment(rest);
                let code_trimmed = code_rest.trim();
                let is_flow_value = code_trimmed.starts_with('[') || code_trimmed.starts_with('{');
                let has_inline_value = !code_trimmed.is_empty();

                entries.push(MappingEntry {
                    key,
                    key_line_idx: i,
                    key_col,
                    is_on_dash_line: is_dash,
                    dash_col,
                    colon_byte_in_line: key_col + rel_colon,
                    end_line_idx: i,
                    has_inline_value,
                    is_flow_value,
                });

                if let Some(exp) = block_scalar_header_indent(rest) {
                    let (next_i, last_line_num) = consume_block_scalar(lines, i, key_col, exp);
                    if let Some(last) = entries.last_mut() {
                        last.end_line_idx = last_line_num.saturating_sub(1).min(end_idx);
                    }
                    i = next_i;
                    continue;
                }

                let (fd, s, d) = scan_flow_and_quotes(rest, 0, false, false);
                flow_depth = fd;
                in_single = s;
                in_double = d;
                i += 1;
                continue;
            }
        }

        // Nested line inside the current entry
        if let Some(last) = entries.last_mut() {
            last.end_line_idx = i;
        }

        // Advance past nested block scalars or flow values so their lines don't confuse key detection
        let nested_pair = if is_sequence_dash(slice) {
            let after_dash = slice.strip_prefix('-').unwrap_or("");
            let trimmed = after_dash.trim_start();
            let col = indent + 1 + (after_dash.len() - trimmed.len());
            (col, trimmed)
        } else {
            (indent, slice)
        };
        if let Some((_, _, val_rest)) = parse_mapping_key(nested_pair.1) {
            if let Some(exp) = block_scalar_header_indent(val_rest) {
                let (next_i, last_line_num) =
                    consume_block_scalar(lines, i, nested_pair.0, exp);
                if let Some(last) = entries.last_mut() {
                    last.end_line_idx = last_line_num.saturating_sub(1).min(end_idx);
                }
                i = next_i;
                continue;
            }
            let (fd, s, d) = scan_flow_and_quotes(val_rest, 0, false, false);
            flow_depth = fd;
            in_single = s;
            in_double = d;
        } else {
            let (fd, s, d) = scan_flow_and_quotes(nested_pair.1, 0, false, false);
            flow_depth = fd;
            in_single = s;
            in_double = d;
        }

        i += 1;
    }

    entries
}

/// Parse direct block sequence items inside a line range `start_idx..=end_idx`.
pub(crate) fn parse_sequence_items(
    lines: &[LineInfo<'_>],
    start_idx: usize,
    end_idx: usize,
) -> Vec<SeqItemRange> {
    let mut items = Vec::new();
    let mut seq_col: Option<usize> = None;
    let mut current: Option<SeqItemRange> = None;
    let mut i = start_idx;
    let mut flow_depth = 0usize;
    let mut in_single = false;
    let mut in_double = false;

    while i <= end_idx && i < lines.len() {
        let line = lines[i].content;
        if flow_depth > 0 || in_single || in_double {
            let (fd, s, d) = scan_flow_and_quotes(line, flow_depth, in_single, in_double);
            flow_depth = fd;
            in_single = s;
            in_double = d;
            if !is_blank_or_comment(line) {
                if let Some(cur) = current.as_mut() {
                    cur.end_line_idx = i;
                }
            }
            i += 1;
            continue;
        }

        if is_blank_or_comment(line) {
            i += 1;
            continue;
        }

        let indent = leading_indent(line);
        let slice = &line[indent..];

        if is_sequence_dash(slice) {
            let target_col = *seq_col.get_or_insert(indent);
            if indent == target_col {
                if let Some(prev) = current.take() {
                    items.push(prev);
                }
                current = Some(SeqItemRange {
                    start_line_idx: i,
                    end_line_idx: i,
                });

                let after_dash = slice.strip_prefix('-').unwrap_or("");
                let trimmed = after_dash.trim_start();
                let col = indent + 1 + (after_dash.len() - trimmed.len());
                if let Some((_, _, val_rest)) = parse_mapping_key(trimmed) {
                    if let Some(exp) = block_scalar_header_indent(val_rest) {
                        let (next_i, scalar_end) = consume_block_scalar(lines, i, col, exp);
                        if let Some(cur) = current.as_mut() {
                            cur.end_line_idx = scalar_end.saturating_sub(1).min(end_idx);
                        }
                        i = next_i;
                        continue;
                    }
                    let (fd, s, d) = scan_flow_and_quotes(val_rest, 0, false, false);
                    flow_depth = fd;
                    in_single = s;
                    in_double = d;
                } else {
                    let (fd, s, d) = scan_flow_and_quotes(trimmed, 0, false, false);
                    flow_depth = fd;
                    in_single = s;
                    in_double = d;
                }
                i += 1;
                continue;
            }
        }

        if let Some(cur) = current.as_mut() {
            cur.end_line_idx = i;
        }
        let nested_pair = if is_sequence_dash(slice) {
            let after_dash = slice.strip_prefix('-').unwrap_or("");
            let trimmed = after_dash.trim_start();
            let col = indent + 1 + (after_dash.len() - trimmed.len());
            (col, trimmed)
        } else {
            (indent, slice)
        };
        if let Some((_, _, val_rest)) = parse_mapping_key(nested_pair.1) {
            if let Some(exp) = block_scalar_header_indent(val_rest) {
                let (next_i, scalar_end) = consume_block_scalar(lines, i, nested_pair.0, exp);
                if let Some(cur) = current.as_mut() {
                    cur.end_line_idx = scalar_end.saturating_sub(1).min(end_idx);
                }
                i = next_i;
                continue;
            }
            let (fd, s, d) = scan_flow_and_quotes(val_rest, 0, false, false);
            flow_depth = fd;
            in_single = s;
            in_double = d;
        } else {
            let (fd, s, d) = scan_flow_and_quotes(nested_pair.1, 0, false, false);
            flow_depth = fd;
            in_single = s;
            in_double = d;
        }
        i += 1;
    }

    if let Some(prev) = current.take() {
        items.push(prev);
    }

    items
}

/// Apply a single path-based field set (`Some(value)`) or remove (`None`) inside a target entity
/// located at `(section_key, item_index)` while preserving comments, whitespace, and key order.
pub(crate) fn apply_entity_field_edit(
    src: &str,
    section_key: &str,
    item_index: usize,
    path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    if path.is_empty() {
        return Err("field path must not be empty".to_string());
    }
    let spans = extract_section_item_spans(src);
    let item_span = spans
        .get(section_key)
        .and_then(|v| v.get(item_index))
        .copied()
        .ok_or_else(|| format!("entity item #{item_index} not found in section '{section_key}'"))?;

    let start_idx = item_span.start_line.saturating_sub(1);
    let end_idx = item_span.end_line.saturating_sub(1);
    edit_mapping_range(src, start_idx, end_idx, path, new_value)
}

/// Apply a path-based field edit inside a nested sequence item (e.g., `partitions[i]` or `ports[i]`)
/// of an entity at `(section_key, item_index)`.
pub(crate) fn apply_nested_seq_item_field_edit(
    src: &str,
    section_key: &str,
    item_index: usize,
    seq_field: &str,
    nested_index: usize,
    sub_path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    let spans = extract_section_item_spans(src);
    let item_span = spans
        .get(section_key)
        .and_then(|v| v.get(item_index))
        .copied()
        .ok_or_else(|| format!("entity item #{item_index} not found in section '{section_key}'"))?;

    let lines = split_lines(src);
    let entries = parse_mapping_entries(
        &lines,
        item_span.start_line.saturating_sub(1),
        item_span.end_line.saturating_sub(1),
    );
    let seq_entry = entries
        .iter()
        .find(|e| e.key == seq_field)
        .ok_or_else(|| format!("nested sequence field '{seq_field}' not found"))?;
    if seq_entry.is_flow_value || seq_entry.key_line_idx >= seq_entry.end_line_idx {
        return Err(format!("nested sequence '{seq_field}' is not a block sequence"));
    }
    let seq_items = parse_sequence_items(&lines, seq_entry.key_line_idx + 1, seq_entry.end_line_idx);
    let target = seq_items
        .get(nested_index)
        .ok_or_else(|| format!("nested sequence item #{nested_index} not found in '{seq_field}'"))?;

    edit_mapping_range(
        src,
        target.start_line_idx,
        target.end_line_idx,
        sub_path,
        new_value,
    )
}

fn edit_mapping_range(
    src: &str,
    start_idx: usize,
    end_idx: usize,
    path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    let eol = detect_line_ending(src);
    let lines = split_lines(src);
    let entries = parse_mapping_entries(&lines, start_idx, end_idx);
    let target_key = &path[0];

    if path.len() == 1 {
        if let Some(entry_pos) = entries.iter().position(|e| e.key == *target_key) {
            let entry = &entries[entry_pos];
            match new_value {
                Some(val) => replace_entry_value(src, &lines, entry, val, eol),
                None => remove_entry(src, &lines, &entries, entry_pos, eol),
            }
        } else {
            match new_value {
                Some(val) => {
                    let insert_col = entries
                        .first()
                        .map(|e| e.key_col)
                        .unwrap_or_else(|| leading_indent(lines[start_idx].content) + 2);
                    let insert_after_idx = entries
                        .last()
                        .map(|e| e.end_line_idx)
                        .unwrap_or(end_idx);
                    insert_entry_after(src, &lines, insert_after_idx, target_key, val, insert_col, eol)
                }
                None => Ok(src.to_string()),
            }
        }
    } else {
        // Nested path
        let rest_path = &path[1..];
        if let Some(entry_pos) = entries.iter().position(|e| e.key == *target_key) {
            let entry = &entries[entry_pos];
            if entry.is_flow_value {
                // Parse the existing flow mapping, apply nested change, rewrite entry
                let raw_val = extract_entry_value_text(&lines, entry);
                let mut parsed: Value = serde_yaml_ng::from_str(&raw_val)
                    .map_err(|e| format!("failed to parse flow mapping '{target_key}': {e}"))?;
                apply_value_path(&mut parsed, rest_path, new_value)?;
                if is_empty_mapping(&parsed) && new_value.is_none() {
                    return remove_entry(src, &lines, &entries, entry_pos, eol);
                }
                return replace_entry_value(src, &lines, entry, &parsed, eol);
            }
            if !entry.has_inline_value && entry.end_line_idx > entry.key_line_idx {
                let updated = edit_mapping_range(
                    src,
                    entry.key_line_idx + 1,
                    entry.end_line_idx,
                    rest_path,
                    new_value,
                )?;
                // If we removed the last child of this nested block mapping, remove the now-empty parent key too
                if new_value.is_none() {
                    let new_lines = split_lines(&updated);
                    let new_end = end_idx
                        .saturating_sub(lines.len().saturating_sub(new_lines.len()))
                        .min(new_lines.len().saturating_sub(1));
                    let new_entries = parse_mapping_entries(&new_lines, start_idx, new_end);
                    if let Some(parent_pos) = new_entries.iter().position(|e| e.key == *target_key) {
                        let parent = &new_entries[parent_pos];
                        if !parent.has_inline_value && parent.end_line_idx == parent.key_line_idx {
                            return remove_entry(&updated, &new_lines, &new_entries, parent_pos, eol);
                        }
                    }
                }
                return Ok(updated);
            }
            // Existing entry was null/empty scalar; if setting nested value, build nested map
            match new_value {
                Some(val) => {
                    let nested = build_nested_mapping(rest_path, val.clone());
                    replace_entry_value(src, &lines, entry, &nested, eol)
                }
                None => Ok(src.to_string()),
            }
        } else {
            match new_value {
                Some(val) => {
                    let nested = build_nested_mapping(rest_path, val.clone());
                    let insert_col = entries
                        .first()
                        .map(|e| e.key_col)
                        .unwrap_or_else(|| leading_indent(lines[start_idx].content) + 2);
                    let insert_after_idx = entries
                        .last()
                        .map(|e| e.end_line_idx)
                        .unwrap_or(end_idx);
                    insert_entry_after(
                        src,
                        &lines,
                        insert_after_idx,
                        target_key,
                        &nested,
                        insert_col,
                        eol,
                    )
                }
                None => Ok(src.to_string()),
            }
        }
    }
}

fn replace_entry_value(
    src: &str,
    lines: &[LineInfo<'_>],
    entry: &MappingEntry,
    value: &Value,
    eol: &str,
) -> Result<String, String> {
    let key_line = &lines[entry.key_line_idx];
    let raw_prefix = &key_line.content[..=entry.colon_byte_in_line];
    let rest_on_key_line = &key_line.content[entry.colon_byte_in_line + 1..];

    // Extract any inline comment on the key line together with exact preceding spacing
    let (comment_ws, comment_text) = extract_inline_comment_with_spacing(rest_on_key_line);

    let is_single_line_scalar = matches!(
        value,
        Value::Null | Value::Bool(_) | Value::Number(_)
    ) || matches!(value, Value::String(s) if !s.contains('\n'));

    let replacement = if is_single_line_scalar {
        let scalar = format_yaml_scalar(value)?;
        let line_ending = &src[key_line.start + key_line.content.len()..key_line.end];
        let eff_eol = if line_ending.is_empty() {
            eol
        } else {
            line_ending
        };
        if let Some(comment) = comment_text {
            let ws = if comment_ws.is_empty() {
                " "
            } else {
                comment_ws
            };
            format!("{raw_prefix} {scalar}{ws}{comment}{eff_eol}")
        } else {
            format!("{raw_prefix} {scalar}{eff_eol}")
        }
    } else if matches!(value, Value::Sequence(items) if items.is_empty())
        || matches!(value, Value::Mapping(map) if map.is_empty())
    {
        let empty_tok = if matches!(value, Value::Sequence(_)) {
            "[]"
        } else {
            "{}"
        };
        let line_ending = &src[key_line.start + key_line.content.len()..key_line.end];
        let eff_eol = if line_ending.is_empty() {
            eol
        } else {
            line_ending
        };
        if let Some(comment) = comment_text {
            let ws = if comment_ws.is_empty() {
                " "
            } else {
                comment_ws
            };
            format!("{raw_prefix} {empty_tok}{ws}{comment}{eff_eol}")
        } else {
            format!("{raw_prefix} {empty_tok}{eff_eol}")
        }
    } else {
        let prefix_with_comment = if let Some(comment) = comment_text {
            let ws = if comment_ws.is_empty() {
                " "
            } else {
                comment_ws
            };
            format!("{raw_prefix}{ws}{comment}")
        } else {
            raw_prefix.to_string()
        };
        render_key_value_with_prefix(&prefix_with_comment, value, entry.key_col, eol)?
    };

    let replace_start = lines[entry.key_line_idx].start;
    let replace_end = lines[entry.end_line_idx].end;
    let mut out = String::with_capacity(src.len() + replacement.len());
    out.push_str(&src[..replace_start]);
    out.push_str(&replacement);
    out.push_str(&src[replace_end..]);
    Ok(out)
}

fn remove_entry(
    src: &str,
    lines: &[LineInfo<'_>],
    entries: &[MappingEntry],
    entry_pos: usize,
    eol: &str,
) -> Result<String, String> {
    let entry = &entries[entry_pos];
    let remove_start = lines[entry.key_line_idx].start;
    let remove_end = lines[entry.end_line_idx].end;

    if !entry.is_on_dash_line {
        let mut out = String::with_capacity(src.len());
        out.push_str(&src[..remove_start]);
        out.push_str(&src[remove_end..]);
        return Ok(out);
    }

    // Key sat on the `- ` sequence dash line: promote the next sibling key onto the `- ` line
    if let Some(next_entry) = entries.get(entry_pos + 1) {
        let next_line = &lines[next_entry.key_line_idx];
        let next_content = next_line.content;
        let next_rest = next_content
            .get(next_entry.key_col..)
            .unwrap_or(next_content.trim_start());
        let gap = next_entry
            .key_col
            .saturating_sub(entry.dash_col + 1)
            .max(1);
        let promoted_line = format!(
            "{}-{}{}",
            " ".repeat(entry.dash_col),
            " ".repeat(gap),
            next_rest
        );
        let next_line_eol = &src[next_line.start + next_line.content.len()..next_line.end];

        let mut out = String::with_capacity(src.len());
        out.push_str(&src[..remove_start]);
        // Keep any standalone comment/blank lines between removed entry and next entry
        if remove_end < next_line.start {
            out.push_str(&src[remove_end..next_line.start]);
        }
        out.push_str(&promoted_line);
        out.push_str(next_line_eol);
        out.push_str(&src[next_line.end..]);
        Ok(out)
    } else {
        // Removing the only field in a sequence item mapping
        let replacement = format!("{}- {{}}{eol}", " ".repeat(entry.dash_col));
        let mut out = String::with_capacity(src.len());
        out.push_str(&src[..remove_start]);
        out.push_str(&replacement);
        out.push_str(&src[remove_end..]);
        Ok(out)
    }
}

fn insert_entry_after(
    src: &str,
    lines: &[LineInfo<'_>],
    insert_after_idx: usize,
    key: &str,
    value: &Value,
    indent: usize,
    eol: &str,
) -> Result<String, String> {
    let rendered = render_mapping_entry(key, value, indent, eol)?;
    let anchor = &lines[insert_after_idx];
    let needs_leading_eol = anchor.end == anchor.start + anchor.content.len();

    let mut out = String::with_capacity(src.len() + rendered.len() + eol.len());
    out.push_str(&src[..anchor.end]);
    if needs_leading_eol {
        out.push_str(eol);
    }
    out.push_str(&rendered);
    out.push_str(&src[anchor.end..]);
    Ok(out)
}

fn extract_inline_comment_with_spacing(rest: &str) -> (&str, Option<&str>) {
    let (before_comment, comment_start) = strip_inline_comment(rest);
    let Some(c_idx) = comment_start else {
        return ("", None);
    };
    let comment = &rest[c_idx..];
    let code_trimmed_end = before_comment.trim_end_matches([' ', '\t']);
    let ws = &before_comment[code_trimmed_end.len()..];
    (ws, Some(comment))
}

fn extract_entry_value_text(lines: &[LineInfo<'_>], entry: &MappingEntry) -> String {
    let mut out = String::new();
    let first = &lines[entry.key_line_idx].content[entry.colon_byte_in_line + 1..];
    out.push_str(first);
    for line in &lines[(entry.key_line_idx + 1)..=entry.end_line_idx] {
        out.push('\n');
        out.push_str(line.content);
    }
    out
}

fn build_nested_mapping(path: &[String], leaf: Value) -> Value {
    let mut current = leaf;
    for seg in path.iter().rev() {
        let mut map = serde_yaml_ng::Mapping::new();
        map.insert(Value::String(seg.clone()), current);
        current = Value::Mapping(map);
    }
    current
}

fn apply_value_path(
    target: &mut Value,
    path: &[String],
    new_value: Option<&Value>,
) -> Result<(), String> {
    let Value::Mapping(map) = target else {
        return Err("expected YAML mapping for nested flow update".to_string());
    };
    let key = Value::String(path[0].clone());
    if path.len() == 1 {
        match new_value {
            Some(v) => {
                map.insert(key, v.clone());
            }
            None => {
                map.remove(&key);
            }
        }
        return Ok(());
    }
    if let Some(child) = map.get_mut(&key) {
        apply_value_path(child, &path[1..], new_value)?;
        if is_empty_mapping(child) && new_value.is_none() {
            map.remove(&key);
        }
    } else if let Some(v) = new_value {
        map.insert(key, build_nested_mapping(&path[1..], v.clone()));
    }
    Ok(())
}

fn is_empty_mapping(val: &Value) -> bool {
    matches!(val, Value::Mapping(m) if m.is_empty())
}

/// Top-level section location metadata used by create/delete operations.
#[derive(Debug, Clone)]
pub(crate) struct TopLevelSection {
    pub key_line_idx: usize,
    pub colon_byte_in_line: usize,
    pub section_end_line_idx: usize,
    pub is_flow_empty: bool,
    pub item_spans: Vec<SourceSpan>,
    pub item_dash_indent: usize,
}

pub(crate) fn find_top_level_section(src: &str, section_key: &str) -> Option<TopLevelSection> {
    let lines = split_lines(src);
    let spans_map = extract_section_item_spans(src);
    let mut root_indent: Option<usize> = None;

    for (idx, line_info) in lines.iter().enumerate() {
        let line = line_info.content;
        if is_blank_or_comment(line) || is_doc_marker(line) {
            continue;
        }
        let indent = leading_indent(line);
        let slice = &line[indent..];
        let Some((key, rel_colon, rest)) = parse_mapping_key(slice) else {
            continue;
        };
        let top_indent = *root_indent.get_or_insert(indent);
        if indent != top_indent {
            continue;
        }
        if key != section_key {
            continue;
        }

        let (rest_code, _) = strip_inline_comment(rest);
        let is_flow_empty = rest_code.trim() == "[]";
        let item_spans = spans_map.get(section_key).cloned().unwrap_or_default();
        let section_end_line_idx = item_spans
            .last()
            .map(|s| s.end_line.saturating_sub(1))
            .unwrap_or(idx);
        let item_dash_indent = item_spans
            .first()
            .map(|s| leading_indent(lines[s.start_line.saturating_sub(1)].content))
            .unwrap_or(indent + 2);

        return Some(TopLevelSection {
            key_line_idx: idx,
            colon_byte_in_line: indent + rel_colon,
            section_end_line_idx,
            is_flow_empty,
            item_spans,
            item_dash_indent,
        });
    }

    None
}

/// Append a new entity mapping item to `section_key` in `src`, creating the section if absent,
/// converting `section: []` if empty, or inserting after the last item in the section while
/// preserving all unrelated sections, comments, blank lines, and line endings.
pub(crate) fn append_section_item(
    src: &str,
    section_key: &str,
    entity_value: &Value,
) -> Result<String, String> {
    let eol = detect_line_ending(src);

    if src.trim().is_empty() {
        let item_yaml = render_sequence_item_mapping(entity_value, 2, eol)?;
        let mut out = String::new();
        out.push_str(src);
        if !out.is_empty() && !out.ends_with('\n') {
            out.push_str(eol);
        }
        out.push_str(&format!("{section_key}:{eol}{item_yaml}"));
        return Ok(out);
    }

    let lines = split_lines(src);
    if let Some(section) = find_top_level_section(src, section_key) {
        let item_yaml = render_sequence_item_mapping(entity_value, section.item_dash_indent, eol)?;

        if section.item_spans.is_empty() {
            // Section header exists with `[]` or empty/null value
            let header = &lines[section.key_line_idx];
            let prefix = &header.content[..=section.colon_byte_in_line];
            let rest = &header.content[section.colon_byte_in_line + 1..];
            let (comment_ws, comment_text) = extract_inline_comment_with_spacing(rest);
            let header_eol = &src[header.start + header.content.len()..header.end];
            let eff_eol = if header_eol.is_empty() { eol } else { header_eol };

            let new_header = if let Some(comment) = comment_text {
                let ws = if comment_ws.is_empty() { " " } else { comment_ws };
                format!("{prefix}{ws}{comment}{eff_eol}")
            } else {
                format!("{prefix}{eff_eol}")
            };

            let mut out = String::with_capacity(src.len() + item_yaml.len() + 16);
            out.push_str(&src[..header.start]);
            if section.is_flow_empty || !rest.trim().is_empty() {
                out.push_str(&new_header);
            } else {
                out.push_str(&src[header.start..header.end]);
                if header_eol.is_empty() {
                    out.push_str(eol);
                }
            }
            out.push_str(&item_yaml);
            out.push_str(&src[header.end..]);
            return Ok(out);
        }

        // Append immediately after the last item in this section
        let anchor = &lines[section.section_end_line_idx];
        let needs_leading_eol = anchor.end == anchor.start + anchor.content.len();
        let mut out = String::with_capacity(src.len() + item_yaml.len() + eol.len());
        out.push_str(&src[..anchor.end]);
        if needs_leading_eol {
            out.push_str(eol);
        }
        out.push_str(&item_yaml);
        out.push_str(&src[anchor.end..]);
        Ok(out)
    } else {
        // Section does not exist yet in this file; append at end of file
        let item_yaml = render_sequence_item_mapping(entity_value, 2, eol)?;
        let mut out = String::with_capacity(src.len() + section_key.len() + item_yaml.len() + 8);
        out.push_str(src);
        if !out.ends_with('\n') {
            out.push_str(eol);
        }
        // Separate from previous content with a blank line if the file doesn't already end with one
        let ends_with_blank = out.ends_with(&format!("{eol}{eol}"));
        if !ends_with_blank {
            out.push_str(eol);
        }
        out.push_str(&format!("{section_key}:{eol}{item_yaml}"));
        Ok(out)
    }
}

/// Surgically delete item `item_index` from `section_key` in `src`.
/// If it was the only item in the section, converts the section header to `<section>: []`
/// (preserving any inline comment on the header) so the file remains valid typed YAML.
pub(crate) fn delete_section_item(
    src: &str,
    section_key: &str,
    item_index: usize,
) -> Result<String, String> {
    let eol = detect_line_ending(src);
    let lines = split_lines(src);
    let section = find_top_level_section(src, section_key)
        .ok_or_else(|| format!("section '{section_key}' not found"))?;
    let span = section
        .item_spans
        .get(item_index)
        .copied()
        .ok_or_else(|| format!("item #{item_index} not found in section '{section_key}'"))?;

    let del_start = lines[span.start_line.saturating_sub(1)].start;
    let del_end = lines[span.end_line.saturating_sub(1)].end;

    if section.item_spans.len() > 1 {
        let mut out = String::with_capacity(src.len());
        out.push_str(&src[..del_start]);
        out.push_str(&src[del_end..]);
        return Ok(out);
    }

    // Deleting the sole item in the section: convert `<section>:` -> `<section>: []`
    let header = &lines[section.key_line_idx];
    let prefix = &header.content[..=section.colon_byte_in_line];
    let rest = &header.content[section.colon_byte_in_line + 1..];
    let (comment_ws, comment_text) = extract_inline_comment_with_spacing(rest);
    let header_eol = &src[header.start + header.content.len()..header.end];
    let eff_eol = if header_eol.is_empty() { eol } else { header_eol };

    let new_header = if let Some(comment) = comment_text {
        let ws = if comment_ws.is_empty() { " " } else { comment_ws };
        format!("{prefix} []{ws}{comment}{eff_eol}")
    } else {
        format!("{prefix} []{eff_eol}")
    };

    let mut out = String::with_capacity(src.len());
    out.push_str(&src[..header.start]);
    out.push_str(&new_header);
    if header.end < del_start {
        out.push_str(&src[header.end..del_start]);
    }
    out.push_str(&src[del_end..]);
    Ok(out)
}
