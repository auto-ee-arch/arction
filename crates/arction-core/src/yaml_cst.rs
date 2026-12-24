use crate::model::SourceSpan;
use std::collections::BTreeMap;

/// Line metadata for a YAML source document.
#[derive(Debug, Clone)]
pub(crate) struct LineInfo<'a> {
    pub line_num: usize,
    pub start: usize,
    pub end: usize,
    pub content: &'a str,
}

/// Split a YAML document into 1-indexed line metadata (stripping trailing `\r`/`\n` in `content`,
/// while keeping exact byte offsets `start..end` including the line ending).
pub(crate) fn split_lines(src: &str) -> Vec<LineInfo<'_>> {
    let mut lines = Vec::new();
    let bytes = src.as_bytes();
    let mut pos = 0;
    let mut line_num = 1;

    while pos < bytes.len() {
        let start = pos;
        while pos < bytes.len() && bytes[pos] != b'\n' {
            pos += 1;
        }
        let line_end_no_lf = pos;
        if pos < bytes.len() && bytes[pos] == b'\n' {
            pos += 1;
        }
        let content_end = if line_end_no_lf > start && bytes[line_end_no_lf - 1] == b'\r' {
            line_end_no_lf - 1
        } else {
            line_end_no_lf
        };
        lines.push(LineInfo {
            line_num,
            start,
            end: pos,
            content: &src[start..content_end],
        });
        line_num += 1;
    }

    lines
}

/// Count leading spaces (tabs count as 1 column if encountered).
pub(crate) fn leading_indent(line: &str) -> usize {
    line.bytes().take_while(|b| *b == b' ').count()
}

/// Strip an unquoted YAML `#` comment from a single line, returning `(code_part, comment_start_byte_opt)`.
/// Comments only begin when `#` is at byte 0 or preceded by ASCII whitespace (` ` or `\t`) outside quotes.
pub(crate) fn strip_inline_comment(line: &str) -> (&str, Option<usize>) {
    let bytes = line.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;

    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
        } else if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
        } else {
            match b {
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'#' => {
                    if i == 0 || bytes[i - 1] == b' ' || bytes[i - 1] == b'\t' {
                        return (&line[..i], Some(i));
                    }
                }
                _ => {}
            }
        }
        i += 1;
    }

    (line, None)
}

/// Returns true if a line contains only whitespace or a YAML comment.
pub(crate) fn is_blank_or_comment(line: &str) -> bool {
    let (code, _) = strip_inline_comment(line);
    code.trim().is_empty()
}

/// Returns true if the line is a YAML document start (`---`) or end (`...`) marker at column 0.
pub(crate) fn is_doc_marker(line: &str) -> bool {
    if leading_indent(line) != 0 {
        return false;
    }
    let (code, _) = strip_inline_comment(line);
    let trimmed = code.trim_end();
    trimmed == "---" || trimmed == "..."
}

/// Parse a YAML mapping key at the start of `slice` (which should already have leading indent removed).
/// Returns `(decoded_key, colon_byte_offset_in_slice, rest_after_colon)` if `slice` starts with a mapping key.
pub(crate) fn parse_mapping_key(slice: &str) -> Option<(String, usize, &str)> {
    let bytes = slice.as_bytes();
    if bytes.is_empty() {
        return None;
    }

    // Sequence dash cannot be a mapping key
    if bytes[0] == b'-' && (bytes.len() == 1 || bytes[1] == b' ' || bytes[1] == b'\t') {
        return None;
    }

    if bytes[0] == b'"' {
        let mut i = 1;
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                i += 2;
                continue;
            }
            if bytes[i] == b'"' {
                let after = i + 1;
                if after < bytes.len() && bytes[after] == b':' {
                    let after_colon = after + 1;
                    if after_colon == bytes.len()
                        || bytes[after_colon] == b' '
                        || bytes[after_colon] == b'\t'
                    {
                        let raw_key = &slice[..=i];
                        let decoded: String = serde_yaml_ng::from_str(raw_key)
                            .unwrap_or_else(|_| slice[1..i].to_string());
                        return Some((decoded, after, &slice[after_colon..]));
                    }
                }
                return None;
            }
            i += 1;
        }
        return None;
    }

    if bytes[0] == b'\'' {
        let mut i = 1;
        while i < bytes.len() {
            if bytes[i] == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                let after = i + 1;
                if after < bytes.len() && bytes[after] == b':' {
                    let after_colon = after + 1;
                    if after_colon == bytes.len()
                        || bytes[after_colon] == b' '
                        || bytes[after_colon] == b'\t'
                    {
                        let decoded = slice[1..i].replace("''", "'");
                        return Some((decoded, after, &slice[after_colon..]));
                    }
                }
                return None;
            }
            i += 1;
        }
        return None;
    }

    // Plain key: scan up to `:` followed by whitespace or end-of-line (ignoring `#` comment and flow chars)
    if matches!(bytes[0], b'[' | b']' | b'{' | b'}' | b'#' | b',') {
        return None;
    }

    let (code, _) = strip_inline_comment(slice);
    let cbytes = code.as_bytes();
    for i in 0..cbytes.len() {
        if cbytes[i] == b':' {
            let at_end = i + 1 == cbytes.len();
            let followed_by_ws = !at_end && (cbytes[i + 1] == b' ' || cbytes[i + 1] == b'\t');
            if at_end || followed_by_ws {
                let key = code[..i].trim_end();
                if !key.is_empty() {
                    return Some((key.to_string(), i, &slice[i + 1..]));
                }
                return None;
            }
        }
    }

    None
}

/// Check if a value token starts a YAML block scalar (`|`, `>`, `|-`, `|+`, `|2`, `>-`, etc.).
/// Returns `Some(explicit_indent_offset)` if it is a block scalar header.
pub(crate) fn block_scalar_header_indent(value_after_colon: &str) -> Option<Option<usize>> {
    let (code, _) = strip_inline_comment(value_after_colon);
    let trimmed = code.trim();
    let mut chars = trimmed.chars();
    let first = chars.next()?;
    if first != '|' && first != '>' {
        return None;
    }
    let mut explicit_indent: Option<usize> = None;
    let mut saw_chomp = false;
    for ch in chars {
        match ch {
            '+' | '-' if !saw_chomp => saw_chomp = true,
            '1'..='9' if explicit_indent.is_none() => {
                explicit_indent = Some((ch as u8 - b'0') as usize);
            }
            _ => return None,
        }
    }
    Some(explicit_indent)
}

/// Advance flow bracket/brace and quote tracking across a single line (outside `#` comments).
/// Returns updated `(flow_depth, in_single, in_double)`.
pub(crate) fn scan_flow_and_quotes(
    line: &str,
    mut flow_depth: usize,
    mut in_single: bool,
    mut in_double: bool,
) -> (usize, bool, bool) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
        } else if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
        } else {
            match b {
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'#' if i == 0 || bytes[i - 1] == b' ' || bytes[i - 1] == b'\t' => break,
                b'[' | b'{' => flow_depth += 1,
                b']' | b'}' => flow_depth = flow_depth.saturating_sub(1),
                _ => {}
            }
        }
        i += 1;
    }
    (flow_depth, in_single, in_double)
}

/// Check whether `trimmed_line` starts a block sequence item (`- ` or `-` at end of code).
pub(crate) fn is_sequence_dash(trimmed_line: &str) -> bool {
    let (code, _) = strip_inline_comment(trimmed_line);
    let code = code.trim_end();
    code == "-" || code.starts_with("- ") || code.starts_with("-\t")
}

/// Advance past a block scalar starting after `header_line_idx` with parent indentation `parent_indent`.
/// Returns `(next_line_idx, last_non_blank_line_num_within_scalar)`.
pub(crate) fn consume_block_scalar(
    lines: &[LineInfo<'_>],
    header_line_idx: usize,
    parent_indent: usize,
    explicit_indent: Option<usize>,
) -> (usize, usize) {
    let mut idx = header_line_idx + 1;
    let mut last_content_line = lines[header_line_idx].line_num;
    let mut content_indent: Option<usize> = explicit_indent.map(|n| parent_indent + n);

    while idx < lines.len() {
        let line = lines[idx].content;
        if line.trim().is_empty() {
            idx += 1;
            continue;
        }
        let indent = leading_indent(line);
        let min_indent = match content_indent {
            Some(c) => c,
            None => {
                if indent > parent_indent {
                    content_indent = Some(indent);
                    indent
                } else {
                    break;
                }
            }
        };
        if indent < min_indent {
            break;
        }
        last_content_line = lines[idx].line_num;
        idx += 1;
    }

    (idx, last_content_line)
}

/// Extract exact 1-indexed line spans for every sequence item under each top-level YAML mapping key.
/// Sequence items are returned in exact document order so they align 1:1 with `serde_yaml_ng` Vec items.
pub(crate) fn extract_section_item_spans(src: &str) -> BTreeMap<String, Vec<SourceSpan>> {
    let lines = split_lines(src);
    let mut result: BTreeMap<String, Vec<SourceSpan>> = BTreeMap::new();
    let mut i = 0;

    // Find top-level mapping indentation (first non-blank, non-comment, non-marker mapping key)
    let mut root_indent: Option<usize> = None;

    while i < lines.len() {
        let line = lines[i].content;
        if is_blank_or_comment(line) || is_doc_marker(line) {
            i += 1;
            continue;
        }

        let indent = leading_indent(line);
        let slice = &line[indent..];

        let Some((section_key, _colon_pos, rest)) = parse_mapping_key(slice) else {
            i += 1;
            continue;
        };

        let top_indent = *root_indent.get_or_insert(indent);
        if indent != top_indent {
            i += 1;
            continue;
        }

        let (rest_code, _) = strip_inline_comment(rest);
        let rest_trimmed = rest_code.trim();

        // Check for flow sequence on the section line (e.g. `functions: [...]`)
        if rest_trimmed.starts_with('[') {
            let (spans, next_i) = parse_flow_sequence_item_spans(&lines, i, rest);
            result.insert(section_key, spans);
            i = next_i;
            continue;
        }

        // Check for block scalar at top level (not a sequence)
        if let Some(exp) = block_scalar_header_indent(rest) {
            let (next_i, _) = consume_block_scalar(&lines, i, indent, exp);
            i = next_i;
            continue;
        }

        // Otherwise scan block sequence items belonging to this section
        let mut spans: Vec<SourceSpan> = Vec::new();
        let mut seq_indent: Option<usize> = None;
        let mut current_start: Option<usize> = None;
        let mut current_end: usize = 0;
        let mut flow_depth = 0usize;
        let mut in_single = false;
        let mut in_double = false;

        i += 1;
        while i < lines.len() {
            let cur_line = lines[i].content;

            // If we're inside a multi-line flow collection or quoted string, continue until closed
            if flow_depth > 0 || in_single || in_double {
                let (fd, s, d) = scan_flow_and_quotes(cur_line, flow_depth, in_single, in_double);
                flow_depth = fd;
                in_single = s;
                in_double = d;
                if !is_blank_or_comment(cur_line) && current_start.is_some() {
                    current_end = lines[i].line_num;
                }
                i += 1;
                continue;
            }

            if is_doc_marker(cur_line) {
                break;
            }
            if is_blank_or_comment(cur_line) {
                i += 1;
                continue;
            }

            let cur_indent = leading_indent(cur_line);
            let cur_slice = &cur_line[cur_indent..];

            // A non-sequence mapping key at <= top_indent starts the next top-level section
            if cur_indent <= top_indent && !is_sequence_dash(cur_slice) {
                break;
            }

            // Detect sequence item start
            if is_sequence_dash(cur_slice) {
                let target_seq_indent = *seq_indent.get_or_insert(cur_indent);
                if cur_indent == target_seq_indent {
                    if let Some(start_line) = current_start.take() {
                        spans.push(SourceSpan {
                            start_line,
                            end_line: current_end,
                        });
                    }
                    current_start = Some(lines[i].line_num);
                    current_end = lines[i].line_num;

                    // Inspect remainder after `-` for block scalar or multi-line flow/quotes
                    let after_dash = cur_slice.strip_prefix('-').unwrap_or("");
                    let after_dash_trimmed = after_dash.trim_start();
                    let content_col = cur_indent + 1 + (after_dash.len() - after_dash_trimmed.len());
                    if let Some((_, _, val_rest)) = parse_mapping_key(after_dash_trimmed) {
                        if let Some(exp) = block_scalar_header_indent(val_rest) {
                            let (next_i, scalar_end) =
                                consume_block_scalar(&lines, i, content_col, exp);
                            current_end = scalar_end;
                            i = next_i;
                            continue;
                        }
                        let (fd, s, d) = scan_flow_and_quotes(val_rest, 0, false, false);
                        flow_depth = fd;
                        in_single = s;
                        in_double = d;
                    } else if let Some(exp) = block_scalar_header_indent(after_dash_trimmed) {
                        let (next_i, scalar_end) =
                            consume_block_scalar(&lines, i, cur_indent, exp);
                        current_end = scalar_end;
                        i = next_i;
                        continue;
                    } else {
                        let (fd, s, d) = scan_flow_and_quotes(after_dash_trimmed, 0, false, false);
                        flow_depth = fd;
                        in_single = s;
                        in_double = d;
                    }

                    i += 1;
                    continue;
                }
            }

            // Regular line inside the current sequence item
            if current_start.is_some() {
                current_end = lines[i].line_num;

                // Check if this nested line starts a block scalar or multi-line flow/quote
                let key_slice = if is_sequence_dash(cur_slice) {
                    let after_dash = cur_slice.strip_prefix('-').unwrap_or("");
                    let trimmed = after_dash.trim_start();
                    let col = cur_indent + 1 + (after_dash.len() - trimmed.len());
                    (col, trimmed)
                } else {
                    (cur_indent, cur_slice)
                };

                if let Some((_, _, val_rest)) = parse_mapping_key(key_slice.1) {
                    if let Some(exp) = block_scalar_header_indent(val_rest) {
                        let (next_i, scalar_end) =
                            consume_block_scalar(&lines, i, key_slice.0, exp);
                        current_end = scalar_end;
                        i = next_i;
                        continue;
                    }
                    let (fd, s, d) = scan_flow_and_quotes(val_rest, 0, false, false);
                    flow_depth = fd;
                    in_single = s;
                    in_double = d;
                } else {
                    let (fd, s, d) = scan_flow_and_quotes(key_slice.1, 0, false, false);
                    flow_depth = fd;
                    in_single = s;
                    in_double = d;
                }
            }

            i += 1;
        }

        if let Some(start_line) = current_start.take() {
            spans.push(SourceSpan {
                start_line,
                end_line: current_end,
            });
        }

        result.insert(section_key, spans);
    }

    result
}

/// Extract item spans for a flow-style top-level sequence like `functions: [{ id: a }, { id: b }]`.
fn parse_flow_sequence_item_spans(
    lines: &[LineInfo<'_>],
    start_idx: usize,
    first_rest: &str,
) -> (Vec<SourceSpan>, usize) {
    let mut spans = Vec::new();
    let mut idx = start_idx;
    let mut depth = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut item_start_line: Option<usize> = None;
    let mut item_last_line: usize = 0;

    while idx < lines.len() {
        let text = if idx == start_idx {
            first_rest
        } else {
            lines[idx].content
        };
        let bytes = text.as_bytes();
        let line_num = lines[idx].line_num;
        let mut j = 0;
        let mut closed_outer = false;

        while j < bytes.len() {
            let b = bytes[j];
            if in_single {
                if b == b'\'' {
                    if j + 1 < bytes.len() && bytes[j + 1] == b'\'' {
                        j += 2;
                        continue;
                    }
                    in_single = false;
                }
                item_last_line = line_num;
            } else if in_double {
                if b == b'\\' {
                    j += 2;
                    continue;
                }
                if b == b'"' {
                    in_double = false;
                }
                item_last_line = line_num;
            } else {
                match b {
                    b'#' if j == 0 || bytes[j - 1] == b' ' || bytes[j - 1] == b'\t' => break,
                    b'\'' => {
                        in_single = true;
                        if depth >= 1 && item_start_line.is_none() {
                            item_start_line = Some(line_num);
                        }
                        item_last_line = line_num;
                    }
                    b'"' => {
                        in_double = true;
                        if depth >= 1 && item_start_line.is_none() {
                            item_start_line = Some(line_num);
                        }
                        item_last_line = line_num;
                    }
                    b'[' | b'{' => {
                        if depth == 1 && item_start_line.is_none() {
                            item_start_line = Some(line_num);
                        }
                        depth += 1;
                        if depth > 1 {
                            item_last_line = line_num;
                        }
                    }
                    b']' | b'}' => {
                        if depth > 1 {
                            item_last_line = line_num;
                        }
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            if let Some(s) = item_start_line.take() {
                                spans.push(SourceSpan {
                                    start_line: s,
                                    end_line: item_last_line,
                                });
                            }
                            closed_outer = true;
                            break;
                        }
                    }
                    b',' if depth == 1 => {
                        if let Some(s) = item_start_line.take() {
                            spans.push(SourceSpan {
                                start_line: s,
                                end_line: item_last_line,
                            });
                        }
                    }
                    b' ' | b'\t' => {}
                    _ => {
                        if depth >= 1 {
                            if item_start_line.is_none() {
                                item_start_line = Some(line_num);
                            }
                            item_last_line = line_num;
                        }
                    }
                }
            }
            j += 1;
        }

        idx += 1;
        if closed_outer {
            break;
        }
    }

    (spans, idx)
}
