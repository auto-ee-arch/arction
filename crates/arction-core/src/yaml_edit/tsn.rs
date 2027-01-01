use super::*;

// TSN rows have no IDs. Match unchanged members before pairing edited rows
// so insertions, deletions and moves carry each surviving row's comments.
pub(super) fn edit_rows(
    src: &str,
    lines: &[LineInfo<'_>],
    entry: &MappingEntry,
    items: &[Value],
) -> Result<Option<String>, String> {
    edit_sequence(
        src,
        lines,
        entry.key_line_idx + 1,
        entry.end_line_idx,
        items,
    )
}

fn edit_sequence(
    src: &str,
    lines: &[LineInfo<'_>],
    first: usize,
    last: usize,
    items: &[Value],
) -> Result<Option<String>, String> {
    let rows = parse_sequence_items(lines, first, last);
    if rows.is_empty() || items.is_empty() {
        return Ok(None);
    }
    let indent = leading_indent(lines[rows[0].start_line_idx].content);
    let eol = detect_line_ending(src);
    let start = lines[first].start;
    let mut end = start;
    let mut old = Vec::new();
    for row in rows {
        let first = lines[row.start_line_idx].start;
        let prefix = &src[end..first];
        end = lines[row.end_line_idx].end;
        let raw = &src[first..end];
        let mut values: Vec<Value> = serde_yaml_ng::from_str(raw).map_err(|e| e.to_string())?;
        let Some(value) = values.pop() else {
            return Ok(None);
        };
        old.push(Some((value, prefix, raw)));
    }
    let matched: Vec<_> = items
        .iter()
        .map(|item| {
            let row = old
                .iter_mut()
                .find(|r| r.as_ref().is_some_and(|(v, _, _)| v == item))?;
            row.take()
        })
        .collect();
    let mut remaining = old.into_iter().flatten();
    let mut out = src[..start].to_owned();
    for (item, exact) in items.iter().zip(matched) {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push_str(eol);
        }
        if let Some((_, prefix, raw)) = exact {
            out.push_str(prefix);
            out.push_str(raw);
        } else if let Some((before, prefix, raw)) = remaining.next() {
            out.push_str(prefix);
            out.push_str(&edit_row(raw, &before, item, indent, eol)?);
        } else {
            out.push_str(&render_sequence_item(item, indent, eol)?);
        }
    }
    if end < src.len() && !out.ends_with('\n') {
        out.push_str(eol);
    }
    out.push_str(&src[end..]);
    Ok(Some(out))
}

fn edit_row(
    raw: &str,
    before: &Value,
    item: &Value,
    indent: usize,
    eol: &str,
) -> Result<String, String> {
    if let Some(map) = item.as_mapping() {
        let mut text = raw.to_owned();
        for (key, value) in map {
            if before.get(key) != Some(value) {
                let key = key.as_str().ok_or("expected a TSN field name")?;
                text = edit_mapping_range(
                    &text,
                    0,
                    split_lines(&text).len() - 1,
                    &[key.to_owned()],
                    Some(value),
                )?;
            }
        }
        return Ok(text);
    }
    if let Some(path) = item.as_sequence() {
        // Treat the inner dashes of "- - link" as their own block sequence.
        if raw[indent + 1..].trim_start().starts_with('-') {
            let mut inner = raw.to_owned();
            inner.replace_range(indent..indent + 1, " ");
            let lines = split_lines(&inner);
            if let Some(mut updated) = edit_sequence(&inner, &lines, 0, lines.len() - 1, path)? {
                updated.replace_range(indent..indent + 1, "-");
                return Ok(updated);
            }
        }
        if raw[indent + 1..].trim_start().starts_with('[') && !raw.trim_end().contains('\n') {
            let start = raw.find('[').unwrap();
            let end = strip_inline_comment_in_value(raw)
                .0
                .rfind(']')
                .ok_or("expected end of member path")?;
            let hops = path
                .iter()
                .map(format_yaml_scalar)
                .collect::<Result<Vec<_>, _>>()?;
            return Ok(format!(
                "{}{}{}",
                &raw[..=start],
                hops.join(", "),
                &raw[end..]
            ));
        }
    }
    if item.is_string() {
        let (ws, comment) = extract_inline_comment_with_spacing(raw.trim_end());
        let suffix = format_comment_suffix(comment.map(|c| (ws, c)));
        return Ok(format!(
            "{}- {}{suffix}{eol}",
            " ".repeat(indent),
            format_yaml_scalar(item)?
        ));
    }
    render_sequence_item(item, indent, eol)
}

// A TSN form can update several scalar fields in a single flow collection.
// Verify the entire collection after each replacement to disambiguate e.g.
// two gates with the same queue or close time.
pub(super) fn edit_flow(src: &str, range: std::ops::Range<usize>, value: &Value) -> Option<String> {
    let mut current: Value = serde_yaml_ng::from_str(&src[range.clone()]).ok()?;
    let mut text = src[range.clone()].to_owned();
    while current != *value {
        text = match next_change(&mut current, value)? {
            FlowEdit::Scalar(key, next) => {
                edit_flow_scalar(&text, 0..text.len(), &[key], Some(next), &current)?
            }
            FlowEdit::Hop(next) => {
                let scalar = format_yaml_scalar(next).ok()?;
                // A hop may follow a comment on the preceding line. Verify
                // the entire collection to target the right occurrence of an ID.
                text.match_indices(['[', ',', '\n'])
                    .find_map(|(start, _)| {
                        let rest = text[start + 1..].trim_start();
                        let token = rest.split([',', ']', '\n', '\r']).next()?;
                        let token = strip_inline_comment_in_value(token).0.trim_end();
                        if token.is_empty() || token.starts_with('[') {
                            return None;
                        }
                        let offset = text.len() - rest.len();
                        let mut candidate = text.clone();
                        candidate.replace_range(offset..offset + token.len(), &scalar);
                        (serde_yaml_ng::from_str::<Value>(&candidate).ok()? == current)
                            .then_some(candidate)
                    })?
            }
            FlowEdit::Remove => remove_flow_row(&text, &current)?,
            FlowEdit::Append(next) => {
                // Find the correct closing bracket, even inside a nested flow mapping.
                let row = if let Some(path) = next.as_sequence() {
                    let hops = path
                        .iter()
                        .map(format_yaml_scalar)
                        .collect::<Result<Vec<_>, _>>()
                        .ok()?;
                    format!("[{}]", hops.join(", "))
                } else {
                    serde_json::to_string(next).ok()?
                };
                text.match_indices(']').find_map(|(end, _)| {
                    let mut candidate = text.clone();
                    let separator = if text[..end].trim_end().ends_with(['[', ',']) {
                        ""
                    } else {
                        ", "
                    };
                    candidate.insert_str(end, &format!("{separator}{row}"));
                    (serde_yaml_ng::from_str::<Value>(&candidate).ok()? == current)
                        .then_some(candidate)
                })?
            }
        };
    }
    let mut out = src.to_owned();
    out.replace_range(range, &text);
    Some(out)
}

// A trailing comma is legal YAML. Leave it in place when the last row
// is removed so any inline comment on its predecessor stays attached.
fn remove_flow_row(text: &str, expected: &Value) -> Option<String> {
    for (start, open) in text.match_indices(['[', '{']) {
        let close = if open == "[" { ']' } else { '}' };
        let Some(len) = text[start..].find(close) else {
            continue;
        };
        let end = start + len + 1;
        let rest = &text[end..];
        let mut candidate = text.to_owned();
        let end = if rest.trim_start().starts_with(',') {
            text.len() - rest.trim_start().len() + 1
        } else {
            end
        };
        candidate.replace_range(start..end, "");
        if serde_yaml_ng::from_str::<Value>(&candidate).ok().as_ref() == Some(expected) {
            return Some(candidate);
        }
    }
    None
}

enum FlowEdit<'a> {
    Scalar(String, &'a Value),
    Hop(&'a Value),
    Append(&'a Value),
    Remove,
}

fn next_change<'a>(old: &mut Value, new: &'a Value) -> Option<FlowEdit<'a>> {
    match (old, new) {
        (Value::Mapping(a), Value::Mapping(b)) => {
            for (key, next) in b {
                let prev = a.get_mut(key)?;
                if prev == next {
                    continue;
                }
                if next.is_number() || next.is_string() || next.is_bool() || next.is_null() {
                    *prev = next.clone();
                    return Some(FlowEdit::Scalar(key.as_str()?.to_owned(), next));
                }
                return next_change(prev, next);
            }
            None
        }
        (Value::Sequence(a), Value::Sequence(b)) if b.len() > a.len() && b.starts_with(a) => {
            let item = &b[a.len()];
            a.push(item.clone());
            Some(FlowEdit::Append(item))
        }
        (Value::Sequence(a), Value::Sequence(b)) if a.len() > b.len() => {
            let removed = a
                .iter()
                .zip(b)
                .position(|(old, new)| old != new)
                .unwrap_or(b.len());
            a.remove(removed);
            Some(FlowEdit::Remove)
        }
        (Value::Sequence(a), Value::Sequence(b)) if a.len() == b.len() => {
            let (prev, next) = a.iter_mut().zip(b).find(|(prev, next)| **prev != **next)?;
            if prev.is_string() && next.is_string() {
                *prev = next.clone();
                return Some(FlowEdit::Hop(next));
            }
            next_change(prev, next)
        }
        _ => None,
    }
}
