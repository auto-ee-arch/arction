use crate::model::SourceSpan;
use crate::yaml_cst::{
    extract_section_item_spans, is_blank_or_comment, is_doc_end_marker, is_doc_marker,
    leading_indent, parse_flow_sequence_item_spans, parse_mapping_entries, parse_mapping_key,
    parse_sequence_items, split_lines, strip_inline_comment_in_value, strip_sequence_dash,
    LineInfo, MappingEntry,
};
use serde_yaml_ng::Value;

mod tsn;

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
    if s.chars()
        .any(|c| c.is_control() || matches!(c, '\u{0085}' | '\u{2028}' | '\u{2029}'))
    {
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
    let unsigned = lower.trim_start_matches(['+', '-']);
    if unsigned.starts_with("0x") || unsigned.starts_with("0o") || unsigned.starts_with("0b") {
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
    !(s.contains(": ")
        || s.contains(":\t")
        || s.ends_with(':')
        || s.contains(" #")
        || s.contains("\t#"))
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
    render_key_value_with_prefix(&format!("{pad}{key_str}:"), value, indent, eol, None)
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
        out.push_str(&render_key_value_with_prefix(&prefix, v, key_indent, eol, None)?);
    }
    Ok(out)
}

fn render_sequence_item(item: &Value, dash_indent: usize, eol: &str) -> Result<String, String> {
    let item_pad = " ".repeat(dash_indent);
    match item {
        Value::Mapping(_) => render_sequence_item_mapping(item, dash_indent, eol),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            let scalar = format_yaml_scalar(item)?;
            Ok(format!("{item_pad}- {scalar}{eol}"))
        }
        _ => {
            let yaml = serde_yaml_ng::to_string(item).map_err(|e| e.to_string())?;
            let mut out = String::new();
            for (j, line) in yaml.lines().enumerate() {
                if j == 0 {
                    out.push_str(&format!("{item_pad}- {line}{eol}"));
                } else {
                    out.push_str(&format!("{item_pad}  {line}{eol}"));
                }
            }
            Ok(out)
        }
    }
}

fn format_comment_suffix(inline_comment: Option<(&str, &str)>) -> String {
    match inline_comment {
        Some((ws, comment)) => {
            let eff_ws = if ws.is_empty() { " " } else { ws };
            format!("{eff_ws}{comment}")
        }
        None => String::new(),
    }
}

fn format_line_with_preserved_comment(
    prefix: &str,
    inline_value: Option<&str>,
    rest: &str,
    line_ending: &str,
    fallback_eol: &str,
) -> String {
    let (comment_ws, comment_text) = extract_inline_comment_with_spacing(rest);
    let eff_eol = if line_ending.is_empty() {
        fallback_eol
    } else {
        line_ending
    };
    let comment_suffix = format_comment_suffix(comment_text.map(|c| (comment_ws, c)));
    match inline_value {
        Some(val) => format!("{prefix} {val}{comment_suffix}{eff_eol}"),
        None => format!("{prefix}{comment_suffix}{eff_eol}"),
    }
}

fn should_render_as_block_scalar(s: &str) -> bool {
    if !s.contains('\n') || s.contains('\r') {
        return false;
    }
    if s.trim().is_empty() {
        return false;
    }
    // Avoid control chars (other than '\n') or Unicode line separators that could corrupt YAML
    if s.chars().any(|c| {
        (c.is_control() && c != '\n') || matches!(c, '\u{0085}' | '\u{2028}' | '\u{2029}')
    }) {
        return false;
    }
    // If the first non-empty line starts with spaces or tabs, YAML explicit block-scalar
    // indentation indicators vary across sequence-dash vs mapping-line parents; double-quoting
    // round-trips leading whitespace losslessly across all YAML 1.2 parsers.
    let first_non_empty = s.split('\n').find(|l| !l.is_empty());
    !first_non_empty.is_some_and(|l| l.starts_with(' ') || l.starts_with('\t'))
}

fn render_key_value_with_prefix(
    prefix: &str,
    value: &Value,
    key_indent: usize,
    eol: &str,
    inline_comment: Option<(&str, &str)>,
) -> Result<String, String> {
    let comment_suffix = format_comment_suffix(inline_comment);
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => {
            let scalar = format_yaml_scalar(value)?;
            Ok(format!("{prefix} {scalar}{comment_suffix}{eol}"))
        }
        Value::String(s) if should_render_as_block_scalar(s) => {
            let body_pad = " ".repeat(key_indent + 2);
            let chomp = if !s.ends_with('\n') {
                "|-"
            } else if s.ends_with("\n\n") || s == "\n" {
                "|+"
            } else {
                "|"
            };
            let mut out = format!("{prefix} {chomp}{comment_suffix}{eol}");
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
            Ok(format!("{prefix} {scalar}{comment_suffix}{eol}"))
        }
        Value::Sequence(items) => {
            if items.is_empty() {
                return Ok(format!("{prefix} []{comment_suffix}{eol}"));
            }
            let item_indent = key_indent + 2;
            let mut out = format!("{prefix}{comment_suffix}{eol}");
            for item in items {
                out.push_str(&render_sequence_item(item, item_indent, eol)?);
            }
            Ok(out)
        }
        Value::Mapping(map) => {
            if map.is_empty() {
                return Ok(format!("{prefix} {{}}{comment_suffix}{eol}"));
            }
            let child_indent = key_indent + 2;
            let mut out = format!("{prefix}{comment_suffix}{eol}");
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

/// Apply a single path-based field set (`Some(value)`) or remove (`None`) inside a top-level YAML
/// mapping document (such as `arction.yaml`) while preserving comments, whitespace, and key order.
pub(crate) fn apply_document_field_edit(
    src: &str,
    path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    if path.is_empty() {
        return Err("field path must not be empty".to_string());
    }
    let lines = split_lines(src);
    if lines.is_empty() {
        return Err("YAML document is empty".to_string());
    }
    let mut start_idx = 0;
    while start_idx < lines.len()
        && (is_blank_or_comment(lines[start_idx].content) || is_doc_marker(lines[start_idx].content))
    {
        start_idx += 1;
    }
    if start_idx >= lines.len() {
        return Err("YAML document has no mapping entries".to_string());
    }
    let mut end_idx = lines.len() - 1;
    while end_idx > start_idx && is_doc_end_marker(lines[end_idx].content) {
        end_idx -= 1;
    }
    edit_mapping_range(src, start_idx, end_idx, path, new_value)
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
    if let Some(section) = find_top_level_section(src, section_key) {
        if section.is_flow_sequence {
            return edit_flow_section_item(src, &section, item_index, path, new_value);
        }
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

fn find_nested_mapping_entry(
    lines: &[LineInfo<'_>],
    start_idx: usize,
    end_idx: usize,
    path: &[String],
) -> Option<MappingEntry> {
    let (first, rest) = path.split_first()?;
    let mut cur_start = start_idx;
    let mut cur_end = end_idx;
    let mut entry = parse_mapping_entries(lines, cur_start, cur_end)
        .into_iter()
        .find(|e| e.key == *first)?;
    for segment in rest {
        if entry.is_flow_value || entry.key_line_idx >= entry.end_line_idx {
            return None;
        }
        cur_start = entry.key_line_idx + 1;
        cur_end = entry.end_line_idx;
        entry = parse_mapping_entries(lines, cur_start, cur_end)
            .into_iter()
            .find(|e| e.key == *segment)?;
    }
    Some(entry)
}

/// A block sequence can be edited as its own YAML section without changing indentation.
pub(crate) fn nested_sequence_range(
    src: &str,
    section: &str,
    item_index: usize,
    path: &[String],
) -> Option<std::ops::Range<usize>> {
    let span = *extract_section_item_spans(src)
        .get(section)?
        .get(item_index)?;
    let lines = split_lines(src);
    let entry = find_nested_mapping_entry(&lines, span.start_line - 1, span.end_line - 1, path)?;
    if entry.is_flow_value || entry.key_line_idx == entry.end_line_idx {
        return None;
    }
    Some(lines[entry.key_line_idx].start..lines[entry.end_line_idx].end)
}

/// Apply a path-based field edit inside a nested sequence item (e.g., `partitions[i]`, `ports[i]`,
/// or `ethernet.vlans[i]`) of an entity at `(section_key, item_index)`.
pub(crate) fn apply_nested_seq_item_field_edit(
    src: &str,
    section_key: &str,
    item_index: usize,
    seq_path: &[String],
    nested_index: usize,
    sub_path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    let seq_label = seq_path.join(".");
    if let Some(section) = find_top_level_section(src, section_key) {
        if section.is_flow_sequence {
            let [seq_field] = seq_path else {
                return Err(format!(
                    "nested flow section sequence '{seq_label}' requires fallback"
                ));
            };
            return edit_flow_section_nested_seq_item(
                src,
                &section,
                item_index,
                seq_field,
                nested_index,
                sub_path,
                new_value,
            );
        }
    }

    let spans = extract_section_item_spans(src);
    let item_span = spans
        .get(section_key)
        .and_then(|v| v.get(item_index))
        .copied()
        .ok_or_else(|| format!("entity item #{item_index} not found in section '{section_key}'"))?;

    let lines = split_lines(src);
    let start_idx = item_span.start_line.saturating_sub(1);
    let end_idx = item_span.end_line.saturating_sub(1);
    if is_flow_mapping_item(&lines, start_idx) {
        let [seq_field] = seq_path else {
            return Err(format!(
                "nested flow mapping sequence '{seq_label}' requires fallback"
            ));
        };
        return edit_flow_mapping_item_nested_seq(
            src,
            &lines,
            start_idx,
            end_idx,
            seq_field,
            nested_index,
            sub_path,
            new_value,
        );
    }

    let seq_entry = find_nested_mapping_entry(&lines, start_idx, end_idx, seq_path)
        .ok_or_else(|| format!("nested sequence field '{seq_label}' not found"))?;
    if seq_entry.is_flow_value {
        let eol = detect_line_ending(src);
        let raw_val = extract_entry_value_text(&lines, &seq_entry);
        let mut parsed: Vec<Value> = serde_yaml_ng::from_str(&raw_val)
            .map_err(|e| format!("failed to parse flow sequence '{seq_label}': {e}"))?;
        let item = parsed
            .get_mut(nested_index)
            .ok_or_else(|| format!("nested sequence item #{nested_index} not found in '{seq_label}'"))?;
        apply_value_path(item, sub_path, new_value)?;
        let expected = Value::Sequence(parsed);
        let start = lines[seq_entry.key_line_idx].start + seq_entry.colon_byte_in_line + 1;
        let range = start..lines[seq_entry.end_line_idx].end;
        if let Some(updated) = edit_flow_scalar(src, range, sub_path, new_value, &expected) {
            return Ok(updated);
        }
        return replace_entry_value(src, &lines, &seq_entry, &expected, eol);
    }
    if seq_entry.key_line_idx >= seq_entry.end_line_idx {
        return Err(format!("nested sequence '{seq_label}' is not a block sequence"));
    }
    let seq_items = parse_sequence_items(&lines, seq_entry.key_line_idx + 1, seq_entry.end_line_idx);
    let target = seq_items
        .get(nested_index)
        .ok_or_else(|| format!("nested sequence item #{nested_index} not found in '{seq_label}'"))?;

    edit_mapping_range(
        src,
        target.start_line_idx,
        target.end_line_idx,
        sub_path,
        new_value,
    )
}

/// Surgically append a single item to an existing nested block sequence field (e.g. `partitions`,
/// `ports`, `consumers`, `targets`, `path`, `ethernet.vlans`) on an entity, preserving sibling
/// items and comments. Returns `Ok(None)` if the sequence field is not currently a block sequence
/// so the caller can fall back to replacing the field value.
pub(crate) fn try_append_nested_seq_item(
    src: &str,
    section_key: &str,
    item_index: usize,
    seq_path: &[String],
    new_item: &Value,
) -> Result<Option<String>, String> {
    if find_top_level_section(src, section_key).is_some_and(|s| s.is_flow_sequence) {
        return Ok(None);
    }
    let spans = extract_section_item_spans(src);
    let Some(item_span) = spans.get(section_key).and_then(|v| v.get(item_index)).copied() else {
        return Ok(None);
    };
    let lines = split_lines(src);
    let start_idx = item_span.start_line.saturating_sub(1);
    let end_idx = item_span.end_line.saturating_sub(1);
    if is_flow_mapping_item(&lines, start_idx) {
        return Ok(None);
    }
    let Some(seq_entry) = find_nested_mapping_entry(&lines, start_idx, end_idx, seq_path) else {
        return Ok(None);
    };
    if seq_entry.is_flow_value || seq_entry.key_line_idx >= seq_entry.end_line_idx {
        return Ok(None);
    }
    let seq_items = parse_sequence_items(&lines, seq_entry.key_line_idx + 1, seq_entry.end_line_idx);
    let Some(last_item) = seq_items.last() else {
        return Ok(None);
    };

    let eol = detect_line_ending(src);
    let dash_indent = leading_indent(lines[seq_items[0].start_line_idx].content);
    let rendered = render_sequence_item(new_item, dash_indent, eol)?;
    let anchor = &lines[last_item.end_line_idx];
    let needs_leading_eol = anchor.end == anchor.start + anchor.content.len();

    let mut out = String::with_capacity(src.len() + rendered.len() + eol.len());
    out.push_str(&src[..anchor.end]);
    if needs_leading_eol {
        out.push_str(eol);
    }
    out.push_str(&rendered);
    out.push_str(&src[anchor.end..]);
    Ok(Some(out))
}

/// Surgically delete a single item from an existing nested block sequence field on an entity,
/// preserving sibling items and comments. Returns `Ok(None)` if not a multi-item block sequence.
pub(crate) fn try_delete_nested_seq_item(
    src: &str,
    section_key: &str,
    item_index: usize,
    seq_path: &[String],
    nested_index: usize,
) -> Result<Option<String>, String> {
    if find_top_level_section(src, section_key).is_some_and(|s| s.is_flow_sequence) {
        return Ok(None);
    }
    let spans = extract_section_item_spans(src);
    let Some(item_span) = spans.get(section_key).and_then(|v| v.get(item_index)).copied() else {
        return Ok(None);
    };
    let lines = split_lines(src);
    let start_idx = item_span.start_line.saturating_sub(1);
    let end_idx = item_span.end_line.saturating_sub(1);
    if is_flow_mapping_item(&lines, start_idx) {
        return Ok(None);
    }
    let Some(seq_entry) = find_nested_mapping_entry(&lines, start_idx, end_idx, seq_path) else {
        return Ok(None);
    };
    if seq_entry.is_flow_value || seq_entry.key_line_idx >= seq_entry.end_line_idx {
        return Ok(None);
    }
    let seq_items = parse_sequence_items(&lines, seq_entry.key_line_idx + 1, seq_entry.end_line_idx);
    if seq_items.len() <= 1 {
        return Ok(None);
    }
    let Some(target) = seq_items.get(nested_index) else {
        return Ok(None);
    };

    let del_start = lines[target.start_line_idx].start;
    let del_end = lines[target.end_line_idx].end;
    let mut out = String::with_capacity(src.len());
    out.push_str(&src[..del_start]);
    out.push_str(&src[del_end..]);
    Ok(Some(out))
}

fn is_flow_mapping_item(lines: &[LineInfo<'_>], start_idx: usize) -> bool {
    let Some(line) = lines.get(start_idx) else {
        return false;
    };
    let indent = leading_indent(line.content);
    let slice = &line.content[indent..];
    if let Some((_, trimmed)) = strip_sequence_dash(indent, slice) {
        return trimmed.starts_with('{');
    }
    slice.starts_with('{')
}

fn extract_flow_mapping_item_text(
    lines: &[LineInfo<'_>],
    start_idx: usize,
    end_idx: usize,
) -> (usize, String) {
    let first_line = lines[start_idx].content;
    let dash_indent = leading_indent(first_line);
    let slice = &first_line[dash_indent..];
    let first_body = strip_sequence_dash(dash_indent, slice)
        .map(|(_, trimmed)| trimmed)
        .unwrap_or(slice);
    let mut text = String::from(first_body);
    for line in &lines[(start_idx + 1)..=end_idx] {
        text.push('\n');
        text.push_str(line.content);
    }
    (dash_indent, text)
}

// Keep flow syntax and comments. Only accept a scalar replacement if parsing
// yields exactly the requested collection, even for repeated or quoted keys.
fn edit_flow_scalar(
    src: &str,
    range: std::ops::Range<usize>,
    path: &[String],
    new_value: Option<&Value>,
    expected: &Value,
) -> Option<String> {
    let [key] = path else { return None };
    let scalar = format_yaml_scalar(new_value?).ok()?;
    let text = &src[range.clone()];
    for (separator, _) in text.match_indices(['{', ',']) {
        let field = text[separator + 1..].trim_start();
        let Some((name, _, rest)) = parse_mapping_key(field) else {
            continue;
        };
        if &name != key {
            continue;
        }
        let rest = rest.trim_start();
        let token = rest.split([',', '}', '\n', '\r']).next()?;
        let token = strip_inline_comment_in_value(token).0.trim_end();
        let offset = text.len() - rest.len();
        let mut candidate = text.to_owned();
        candidate.replace_range(offset..offset + token.len(), &scalar);
        if serde_yaml_ng::from_str::<Value>(&candidate).ok().as_ref() == Some(expected) {
            let mut out = src.to_owned();
            out.replace_range(range, &candidate);
            return Some(out);
        }
    }
    None
}

fn edit_flow_mapping_item(
    src: &str,
    lines: &[LineInfo<'_>],
    start_idx: usize,
    end_idx: usize,
    path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    let eol = detect_line_ending(src);
    let (dash_indent, raw_text) = extract_flow_mapping_item_text(lines, start_idx, end_idx);
    let mut parsed: Value = serde_yaml_ng::from_str(&raw_text)
        .map_err(|e| format!("failed to parse flow mapping item: {e}"))?;
    apply_value_path(&mut parsed, path, new_value)?;
    if let Some(brace) = lines[start_idx].content.find('{') {
        let start = lines[start_idx].start + brace;
        if let Some(updated) =
            edit_flow_scalar(src, start..lines[end_idx].end, path, new_value, &parsed)
        {
            return Ok(updated);
        }
    }
    let rendered = render_sequence_item_mapping(&parsed, dash_indent, eol)?;
    let replace_start = lines[start_idx].start;
    let replace_end = lines[end_idx].end;
    let mut out = String::with_capacity(src.len() + rendered.len());
    out.push_str(&src[..replace_start]);
    out.push_str(&rendered);
    out.push_str(&src[replace_end..]);
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn edit_flow_mapping_item_nested_seq(
    src: &str,
    lines: &[LineInfo<'_>],
    start_idx: usize,
    end_idx: usize,
    seq_field: &str,
    nested_index: usize,
    sub_path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    let eol = detect_line_ending(src);
    let (dash_indent, raw_text) = extract_flow_mapping_item_text(lines, start_idx, end_idx);
    let mut parsed: Value = serde_yaml_ng::from_str(&raw_text)
        .map_err(|e| format!("failed to parse flow mapping item: {e}"))?;
    let seq = parsed
        .as_mapping_mut()
        .and_then(|m| m.get_mut(Value::String(seq_field.to_string())))
        .and_then(Value::as_sequence_mut)
        .ok_or_else(|| format!("nested sequence field '{seq_field}' not found"))?;
    let target = seq
        .get_mut(nested_index)
        .ok_or_else(|| format!("nested sequence item #{nested_index} not found in '{seq_field}'"))?;
    apply_value_path(target, sub_path, new_value)?;
    let rendered = render_sequence_item_mapping(&parsed, dash_indent, eol)?;
    let replace_start = lines[start_idx].start;
    let replace_end = lines[end_idx].end;
    let mut out = String::with_capacity(src.len() + rendered.len());
    out.push_str(&src[..replace_start]);
    out.push_str(&rendered);
    out.push_str(&src[replace_end..]);
    Ok(out)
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

    if is_flow_mapping_item(&lines, start_idx) {
        return edit_flow_mapping_item(src, &lines, start_idx, end_idx, path, new_value);
    }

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
    if matches!(entry.key.as_str(), "gates" | "cbs" | "redundant_paths") && !entry.has_inline_value {
        if let Value::Sequence(items) = value {
            if let Some(updated) = tsn::edit_rows(src, lines, entry, items)? {
                return Ok(updated);
            }
        }
    }
    if entry.is_flow_value
        && (matches!(
            entry.key.as_str(),
            "tsn" | "qbv" | "gates" | "cbs" | "redundant_paths" | "frer" | "sequence_recovery"
        ) || (entry.key == "ethernet" && value.get("tsn").is_some()))
    {
        let start = lines[entry.key_line_idx].start + entry.colon_byte_in_line + 1;
        if let Some(updated) = tsn::edit_flow(src, start..lines[entry.end_line_idx].end, value) {
            return Ok(updated);
        }
    }
    let key_line = &lines[entry.key_line_idx];
    let raw_prefix = &key_line.content[..=entry.colon_byte_in_line];
    let rest_on_key_line = &key_line.content[entry.colon_byte_in_line + 1..];
    let line_ending = &src[key_line.start + key_line.content.len()..key_line.end];
    let eff_eol = if line_ending.is_empty() {
        eol
    } else {
        line_ending
    };

    let (comment_ws, comment_text) = extract_inline_comment_with_spacing(rest_on_key_line);
    let inline_comment = comment_text.map(|c| (comment_ws, c));

    let is_single_line_scalar = matches!(
        value,
        Value::Null | Value::Bool(_) | Value::Number(_)
    ) || matches!(value, Value::String(s) if !should_render_as_block_scalar(s));

    let replacement = if is_single_line_scalar {
        let scalar = format_yaml_scalar(value)?;
        format_line_with_preserved_comment(
            raw_prefix,
            Some(&scalar),
            rest_on_key_line,
            line_ending,
            eol,
        )
    } else if matches!(value, Value::Sequence(items) if items.is_empty())
        || matches!(value, Value::Mapping(map) if map.is_empty())
    {
        let empty_tok = if matches!(value, Value::Sequence(_)) {
            "[]"
        } else {
            "{}"
        };
        format_line_with_preserved_comment(
            raw_prefix,
            Some(empty_tok),
            rest_on_key_line,
            line_ending,
            eol,
        )
    } else {
        render_key_value_with_prefix(raw_prefix, value, entry.key_col, eff_eol, inline_comment)?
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
    let (before_comment, comment_start) = strip_inline_comment_in_value(rest);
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

/// Top-level section location metadata used by create/delete/edit operations.
#[derive(Debug, Clone)]
pub(crate) struct TopLevelSection {
    pub key_line_idx: usize,
    pub colon_byte_in_line: usize,
    pub section_end_line_idx: usize,
    pub is_flow_sequence: bool,
    pub flow_end_line_idx: usize,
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

        let (rest_code, _) = strip_inline_comment_in_value(rest);
        let rest_trimmed = rest_code.trim();
        let is_flow_sequence = rest_trimmed.starts_with('[');
        let (item_spans, flow_end_line_idx) = if is_flow_sequence {
            let (flow_spans, end_idx, _) = parse_flow_sequence_item_spans(&lines, idx, rest);
            (flow_spans, end_idx)
        } else {
            (spans_map.get(section_key).cloned().unwrap_or_default(), idx)
        };
        let section_end_line_idx = if is_flow_sequence {
            flow_end_line_idx
        } else {
            item_spans
                .last()
                .map(|s| s.end_line.saturating_sub(1))
                .unwrap_or(idx)
        };
        let item_dash_indent = if is_flow_sequence {
            indent + 2
        } else {
            item_spans
                .first()
                .map(|s| leading_indent(lines[s.start_line.saturating_sub(1)].content))
                .unwrap_or(indent + 2)
        };

        return Some(TopLevelSection {
            key_line_idx: idx,
            colon_byte_in_line: indent + rel_colon,
            section_end_line_idx,
            is_flow_sequence,
            flow_end_line_idx,
            item_spans,
            item_dash_indent,
        });
    }

    None
}

fn parse_flow_section_items(
    lines: &[LineInfo<'_>],
    section: &TopLevelSection,
) -> Result<Vec<Value>, String> {
    let mut raw = String::new();
    let first = &lines[section.key_line_idx].content[section.colon_byte_in_line + 1..];
    raw.push_str(first);
    for line in &lines[(section.key_line_idx + 1)..=section.flow_end_line_idx] {
        raw.push('\n');
        raw.push_str(line.content);
    }
    serde_yaml_ng::from_str::<Vec<Value>>(&raw)
        .map_err(|e| format!("failed to parse flow sequence section: {e}"))
}

fn rewrite_flow_section(
    src: &str,
    lines: &[LineInfo<'_>],
    section: &TopLevelSection,
    items: &[Value],
) -> Result<String, String> {
    let eol = detect_line_ending(src);
    let header = &lines[section.key_line_idx];
    let prefix = &header.content[..=section.colon_byte_in_line];
    let rest = &header.content[section.colon_byte_in_line + 1..];
    let closing = &lines[section.flow_end_line_idx];
    let closing_eol = &src[closing.start + closing.content.len()..closing.end];

    let mut replacement = if items.is_empty() {
        format_line_with_preserved_comment(prefix, Some("[]"), rest, closing_eol, eol)
    } else {
        let mut block = format_line_with_preserved_comment(prefix, None, rest, closing_eol, eol);
        for item in items {
            block.push_str(&render_sequence_item(item, section.item_dash_indent, eol)?);
        }
        block
    };

    // Preserve a trailing inline comment on the closing `]` line when multi-line flow had no comment on the header line
    if section.flow_end_line_idx > section.key_line_idx
        && extract_inline_comment_with_spacing(rest).1.is_none()
    {
        let (close_ws, close_comment) = extract_inline_comment_with_spacing(closing.content);
        if let Some(comment) = close_comment {
            if let Some(first_eol_pos) = replacement.find(eol) {
                let eff_ws = if close_ws.is_empty() { " " } else { close_ws };
                replacement.insert_str(first_eol_pos, &format!("{eff_ws}{comment}"));
            }
        }
    }

    let mut out = String::with_capacity(src.len() + replacement.len());
    out.push_str(&src[..header.start]);
    out.push_str(&replacement);
    out.push_str(&src[closing.end..]);
    Ok(out)
}

fn patch_flow_section(
    src: &str,
    lines: &[LineInfo<'_>],
    section: &TopLevelSection,
    items: Vec<Value>,
) -> Result<String, String> {
    let start = lines[section.key_line_idx].start + section.colon_byte_in_line + 1;
    let end = lines[section.flow_end_line_idx].end;
    let expected = Value::Sequence(items);
    if let Some(updated) = tsn::edit_flow(src, start..end, &expected) {
        return Ok(updated);
    }
    // A structural rewrite would discard comments within the sequence.
    if lines[section.key_line_idx..=section.flow_end_line_idx]
        .iter()
        .any(|line| strip_inline_comment_in_value(line.content).1.is_some())
    {
        return Err("cannot safely rewrite commented flow sequence; edit the YAML directly".into());
    }
    rewrite_flow_section(src, lines, section, expected.as_sequence().unwrap())
}

fn edit_flow_section_item(
    src: &str,
    section: &TopLevelSection,
    item_index: usize,
    path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    let lines = split_lines(src);
    let mut items = parse_flow_section_items(&lines, section)?;
    let target = items
        .get_mut(item_index)
        .ok_or_else(|| format!("entity item #{item_index} not found in flow sequence"))?;
    apply_value_path(target, path, new_value)?;
    patch_flow_section(src, &lines, section, items)
}

fn edit_flow_section_nested_seq_item(
    src: &str,
    section: &TopLevelSection,
    item_index: usize,
    seq_field: &str,
    nested_index: usize,
    sub_path: &[String],
    new_value: Option<&Value>,
) -> Result<String, String> {
    let lines = split_lines(src);
    let mut items = parse_flow_section_items(&lines, section)?;
    let item = items
        .get_mut(item_index)
        .ok_or_else(|| format!("entity item #{item_index} not found in flow sequence"))?;
    let seq = item
        .as_mapping_mut()
        .and_then(|m| m.get_mut(Value::String(seq_field.to_string())))
        .and_then(Value::as_sequence_mut)
        .ok_or_else(|| format!("nested sequence field '{seq_field}' not found"))?;
    let target = seq
        .get_mut(nested_index)
        .ok_or_else(|| format!("nested sequence item #{nested_index} not found in '{seq_field}'"))?;
    apply_value_path(target, sub_path, new_value)?;
    patch_flow_section(src, &lines, section, items)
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

    if src.trim_start_matches('\u{FEFF}').trim().is_empty() {
        let item_yaml = render_sequence_item_mapping(entity_value, 2, eol)?;
        let mut out = String::new();
        out.push_str(src);
        let non_bom = out.trim_start_matches('\u{FEFF}');
        if !non_bom.is_empty() && !out.ends_with('\n') {
            out.push_str(eol);
        }
        out.push_str(&format!("{section_key}:{eol}{item_yaml}"));
        return Ok(out);
    }

    let lines = split_lines(src);
    if let Some(section) = find_top_level_section(src, section_key) {
        if section.is_flow_sequence {
            let mut items = parse_flow_section_items(&lines, &section)?;
            items.push(entity_value.clone());
            // Keep comments and formatting inside a multi-line flow collection.
            // JSON mappings are valid flow YAML. Check the parsed result, including
            // the case where the last existing item already has a trailing comma.
            if section.flow_end_line_idx > section.key_line_idx
                && lines[section.key_line_idx..=section.flow_end_line_idx]
                    .iter().any(|line| line.content.contains('#'))
            {
                let closing = &lines[section.flow_end_line_idx];
                let end = strip_inline_comment_in_value(closing.content).0.trim_end()
                    .strip_suffix(']').ok_or("cannot locate closing flow bracket")?;
                let pos = closing.start + end.len();
                let start = lines[section.key_line_idx].start + section.colon_byte_in_line + 1;
                let item = serde_json::to_string(entity_value).map_err(|e| e.to_string())?;
                for separator in ["", ", "] {
                    let mut out = src.to_owned();
                    let insertion = format!("{separator}  {item}{eol}");
                    out.insert_str(pos, &insertion);
                    if serde_yaml_ng::from_str::<Vec<Value>>(&out[start..closing.end + insertion.len()])
                        .is_ok_and(|parsed| parsed == items)
                    {
                        return Ok(out);
                    }
                }
                return Err(format!("cannot safely append to commented '{section_key}'"));
            }
            return rewrite_flow_section(src, &lines, &section, &items);
        }

        let item_yaml = render_sequence_item_mapping(entity_value, section.item_dash_indent, eol)?;

        if section.item_spans.is_empty() {
            // Section header exists with empty/null value
            let header = &lines[section.key_line_idx];
            let prefix = &header.content[..=section.colon_byte_in_line];
            let rest = &header.content[section.colon_byte_in_line + 1..];
            let header_eol = &src[header.start + header.content.len()..header.end];
            let new_header =
                format_line_with_preserved_comment(prefix, None, rest, header_eol, eol);

            let mut out = String::with_capacity(src.len() + item_yaml.len() + 16);
            out.push_str(&src[..header.start]);
            if !rest.trim().is_empty() {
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
        // Section does not exist yet in this file; insert before any trailing `...` doc-end marker
        let item_yaml = render_sequence_item_mapping(entity_value, 2, eol)?;
        let insert_pos = lines
            .iter()
            .find(|l| is_doc_end_marker(l.content))
            .map(|l| l.start)
            .unwrap_or(src.len());

        let before = &src[..insert_pos];
        let after = &src[insert_pos..];

        let mut out = String::with_capacity(src.len() + section_key.len() + item_yaml.len() + 8);
        out.push_str(before);
        if !before.trim_start_matches('\u{FEFF}').is_empty() {
            if !out.ends_with('\n') {
                out.push_str(eol);
            }
            let ends_with_blank = out.ends_with(&format!("{eol}{eol}"));
            if !ends_with_blank {
                out.push_str(eol);
            }
        }
        out.push_str(&format!("{section_key}:{eol}{item_yaml}"));
        out.push_str(after);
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

    if section.is_flow_sequence {
        let mut items = parse_flow_section_items(&lines, &section)?;
        if item_index >= items.len() {
            return Err(format!(
                "item #{item_index} not found in section '{section_key}'"
            ));
        }
        items.remove(item_index);
        if items.is_empty() {
            return rewrite_flow_section(src, &lines, &section, &items);
        }
        return patch_flow_section(src, &lines, &section, items);
    }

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
    let header_eol = &src[header.start + header.content.len()..header.end];
    let new_header = format_line_with_preserved_comment(prefix, Some("[]"), rest, header_eol, eol);

    let mut out = String::with_capacity(src.len());
    out.push_str(&src[..header.start]);
    out.push_str(&new_header);
    if header.end < del_start {
        out.push_str(&src[header.end..del_start]);
    }
    out.push_str(&src[del_end..]);
    Ok(out)
}
