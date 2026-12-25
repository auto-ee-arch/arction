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

/// 0-based line bounds produced when consuming a YAML block scalar (`|` / `>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BlockScalarSpan {
    pub next_line_idx: usize,
    pub last_content_line_idx: usize,
}

/// Tracks open YAML flow collections and quoted scalars across lines, respecting YAML 1.2
/// lexical boundaries so `'`, `"`, `[`, and `{` inside plain scalars are never misread as
/// opening quotes or flow collections.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct FlowScanState {
    pub flow_depth: usize,
    pub in_single: bool,
    pub in_double: bool,
    pub at_token_start: bool,
}

impl FlowScanState {
    pub(crate) fn is_open(&self) -> bool {
        self.flow_depth > 0 || self.in_single || self.in_double
    }

    /// Scan a YAML value slice (immediately after `:` or `- `) starting at token-start position.
    pub(crate) fn start_value(value_slice: &str) -> Self {
        let mut state = Self {
            flow_depth: 0,
            in_single: false,
            in_double: false,
            at_token_start: true,
        };
        let _ = state.scan_slice(value_slice, false);
        state
    }

    /// Continue scanning an already-open multi-line flow collection or quoted scalar on the next line.
    pub(crate) fn scan_continuation(&mut self, line: &str) {
        let _ = self.scan_slice(line, false);
    }

    /// Scan `text`, updating quote/flow state and returning the byte offset of an inline `#`
    /// comment if one is encountered outside quotes.
    pub(crate) fn scan_slice(&mut self, text: &str, allow_block_structure: bool) -> Option<usize> {
        let bytes = text.as_bytes();
        let mut i = 0;
        let mut seen_block_colon = !allow_block_structure;

        while i < bytes.len() {
            let b = bytes[i];
            if self.in_single {
                if b == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    self.in_single = false;
                    self.at_token_start = false;
                }
                i += 1;
                continue;
            }
            if self.in_double {
                if b == b'\\' {
                    i += 2;
                    continue;
                }
                if b == b'"' {
                    self.in_double = false;
                    self.at_token_start = false;
                }
                i += 1;
                continue;
            }

            if b == b'#' && (i == 0 || bytes[i - 1] == b' ' || bytes[i - 1] == b'\t') {
                return Some(i);
            }

            if b == b' ' || b == b'\t' {
                i += 1;
                continue;
            }

            if self.flow_depth == 0 {
                if allow_block_structure && !seen_block_colon {
                    if self.at_token_start
                        && b == b'-'
                        && (i + 1 == bytes.len() || bytes[i + 1] == b' ' || bytes[i + 1] == b'\t')
                    {
                        self.at_token_start = true;
                        i += 1;
                        continue;
                    }
                    if b == b':'
                        && (i + 1 == bytes.len() || bytes[i + 1] == b' ' || bytes[i + 1] == b'\t')
                    {
                        seen_block_colon = true;
                        self.at_token_start = true;
                        i += 1;
                        continue;
                    }
                }

                if self.at_token_start {
                    match b {
                        b'\'' => {
                            self.in_single = true;
                            self.at_token_start = false;
                        }
                        b'"' => {
                            self.in_double = true;
                            self.at_token_start = false;
                        }
                        b'[' | b'{' => {
                            self.flow_depth += 1;
                            self.at_token_start = true;
                        }
                        _ => {
                            self.at_token_start = false;
                        }
                    }
                }
            } else {
                match b {
                    b'[' | b'{' => {
                        self.flow_depth += 1;
                        self.at_token_start = true;
                    }
                    b']' | b'}' => {
                        self.flow_depth = self.flow_depth.saturating_sub(1);
                        self.at_token_start = false;
                    }
                    b',' => {
                        self.at_token_start = true;
                    }
                    b':' if i + 1 == bytes.len()
                        || matches!(
                            bytes[i + 1],
                            b' ' | b'\t' | b',' | b']' | b'}' | b'\'' | b'"' | b'[' | b'{'
                        ) =>
                    {
                        self.at_token_start = true;
                    }
                    b'\'' if self.at_token_start => {
                        self.in_single = true;
                        self.at_token_start = false;
                    }
                    b'"' if self.at_token_start => {
                        self.in_double = true;
                        self.at_token_start = false;
                    }
                    _ => {
                        self.at_token_start = false;
                    }
                }
            }

            i += 1;
        }

        None
    }
}

/// Outcome of scanning a line's value portion for block scalars vs flow/quoted continuations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LineValueAdvance {
    BlockScalar(BlockScalarSpan),
    Flow(FlowScanState),
}

/// Split a YAML document into 1-indexed line metadata (stripping trailing `\r`/`\n` in `content`,
/// while keeping exact byte offsets `start..end` including the line ending).
/// A leading UTF-8 BOM (`\u{FEFF}`) is skipped from line 1's `start`/`content` so callers never
/// misparse line 1's key or comment while byte slices before `lines[0].start` preserve the BOM.
pub(crate) fn split_lines(src: &str) -> Vec<LineInfo<'_>> {
    let mut lines = Vec::new();
    let bytes = src.as_bytes();
    let mut pos = if src.starts_with('\u{FEFF}') {
        '\u{FEFF}'.len_utf8()
    } else {
        0
    };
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

/// Count leading spaces.
pub(crate) fn leading_indent(line: &str) -> usize {
    line.bytes().take_while(|b| *b == b' ').count()
}

/// Strip an unquoted YAML `#` comment from a full line, returning `(code_part, comment_start_byte_opt)`.
/// Comments only begin when `#` is at byte 0 or preceded by ASCII whitespace (` ` or `\t`) outside quotes.
pub(crate) fn strip_inline_comment(line: &str) -> (&str, Option<usize>) {
    let mut state = FlowScanState {
        at_token_start: true,
        ..Default::default()
    };
    match state.scan_slice(line, true) {
        Some(idx) => (&line[..idx], Some(idx)),
        None => (line, None),
    }
}

/// Strip an unquoted YAML `#` comment from a value slice (already past the mapping `:`).
pub(crate) fn strip_inline_comment_in_value(value_slice: &str) -> (&str, Option<usize>) {
    let mut state = FlowScanState {
        at_token_start: true,
        ..Default::default()
    };
    match state.scan_slice(value_slice, false) {
        Some(idx) => (&value_slice[..idx], Some(idx)),
        None => (value_slice, None),
    }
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

/// Returns true if the line is specifically a YAML document end marker (`...`) at column 0.
pub(crate) fn is_doc_end_marker(line: &str) -> bool {
    if leading_indent(line) != 0 {
        return false;
    }
    let (code, _) = strip_inline_comment(line);
    code.trim_end() == "..."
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
    let (code, _) = strip_inline_comment_in_value(value_after_colon);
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

/// Check whether `trimmed_line` starts a block sequence item (`- ` or `-` at end of code).
pub(crate) fn is_sequence_dash(trimmed_line: &str) -> bool {
    let (code, _) = strip_inline_comment(trimmed_line);
    let code = code.trim_end();
    code == "-" || code.starts_with("- ") || code.starts_with("-\t")
}

/// If `slice` (starting at `indent`) begins with a sequence dash `-`, return
/// `(content_col, trimmed_after_dash)`.
pub(crate) fn strip_sequence_dash(indent: usize, slice: &str) -> Option<(usize, &str)> {
    if !is_sequence_dash(slice) {
        return None;
    }
    let after_dash = slice.strip_prefix('-').unwrap_or("");
    let trimmed = after_dash.trim_start();
    let col = indent + 1 + (after_dash.len() - trimmed.len());
    Some((col, trimmed))
}

/// Advance past a block scalar starting after `header_line_idx` with parent indentation `parent_indent`.
pub(crate) fn consume_block_scalar(
    lines: &[LineInfo<'_>],
    header_line_idx: usize,
    parent_indent: usize,
    explicit_indent: Option<usize>,
) -> BlockScalarSpan {
    let mut idx = header_line_idx + 1;
    let mut last_content_line_idx = header_line_idx;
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
        last_content_line_idx = idx;
        idx += 1;
    }

    BlockScalarSpan {
        next_line_idx: idx,
        last_content_line_idx,
    }
}

/// Inspect a line (at `indent`, optionally starting with `- `) to advance past any block scalar or
/// initialize a `FlowScanState` for a multi-line flow collection or quoted scalar.
pub(crate) fn advance_line_value(
    lines: &[LineInfo<'_>],
    line_idx: usize,
    indent: usize,
    slice: &str,
) -> LineValueAdvance {
    let (effective_col, effective_slice, block_parent_col) =
        if let Some((col, trimmed)) = strip_sequence_dash(indent, slice) {
            (col, trimmed, indent)
        } else {
            (indent, slice, indent)
        };

    if let Some((_, _, val_rest)) = parse_mapping_key(effective_slice) {
        if let Some(exp) = block_scalar_header_indent(val_rest) {
            return LineValueAdvance::BlockScalar(consume_block_scalar(
                lines,
                line_idx,
                effective_col,
                exp,
            ));
        }
        return LineValueAdvance::Flow(FlowScanState::start_value(val_rest));
    }

    if let Some(exp) = block_scalar_header_indent(effective_slice) {
        return LineValueAdvance::BlockScalar(consume_block_scalar(
            lines,
            line_idx,
            block_parent_col,
            exp,
        ));
    }

    LineValueAdvance::Flow(FlowScanState::start_value(effective_slice))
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

        let (rest_code, _) = strip_inline_comment_in_value(rest);
        let rest_trimmed = rest_code.trim();

        // Check for flow sequence on the section line (e.g. `functions: [...]`)
        if rest_trimmed.starts_with('[') {
            let (spans, _end_idx, next_i) = parse_flow_sequence_item_spans(&lines, i, rest);
            result.insert(section_key, spans);
            i = next_i;
            continue;
        }

        // Check for block scalar at top level (not a sequence)
        if let Some(exp) = block_scalar_header_indent(rest) {
            let span = consume_block_scalar(&lines, i, indent, exp);
            i = span.next_line_idx;
            continue;
        }

        // Otherwise scan block sequence items belonging to this section
        let mut spans: Vec<SourceSpan> = Vec::new();
        let mut seq_indent: Option<usize> = None;
        let mut current_start: Option<usize> = None;
        let mut current_end: usize = 0;
        let mut flow_state = FlowScanState::start_value(rest);

        i += 1;
        while i < lines.len() {
            let cur_line = lines[i].content;

            // If we're inside a multi-line flow collection or quoted string, continue until closed
            if flow_state.is_open() {
                flow_state.scan_continuation(cur_line);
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

                    match advance_line_value(&lines, i, cur_indent, cur_slice) {
                        LineValueAdvance::BlockScalar(scalar_span) => {
                            current_end = lines[scalar_span.last_content_line_idx].line_num;
                            i = scalar_span.next_line_idx;
                            continue;
                        }
                        LineValueAdvance::Flow(next_state) => {
                            flow_state = next_state;
                        }
                    }

                    i += 1;
                    continue;
                }
            }

            // Regular line inside the current sequence item
            if current_start.is_some() {
                current_end = lines[i].line_num;
                match advance_line_value(&lines, i, cur_indent, cur_slice) {
                    LineValueAdvance::BlockScalar(scalar_span) => {
                        current_end = lines[scalar_span.last_content_line_idx].line_num;
                        i = scalar_span.next_line_idx;
                        continue;
                    }
                    LineValueAdvance::Flow(next_state) => {
                        flow_state = next_state;
                    }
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

/// Extract item spans and closing line index for a flow-style top-level sequence like
/// `functions: [{ id: a }, { id: b }]`.
/// Returns `(item_spans, closing_line_idx, next_line_idx)`.
pub(crate) fn parse_flow_sequence_item_spans(
    lines: &[LineInfo<'_>],
    start_idx: usize,
    first_rest: &str,
) -> (Vec<SourceSpan>, usize, usize) {
    let mut spans = Vec::new();
    let mut idx = start_idx;
    let mut closing_line_idx = start_idx;
    let mut depth = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut at_token_start = true;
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
                    at_token_start = false;
                }
                item_last_line = line_num;
            } else if in_double {
                if b == b'\\' {
                    j += 2;
                    continue;
                }
                if b == b'"' {
                    in_double = false;
                    at_token_start = false;
                }
                item_last_line = line_num;
            } else {
                match b {
                    b'#' if j == 0 || bytes[j - 1] == b' ' || bytes[j - 1] == b'\t' => break,
                    b' ' | b'\t' => {}
                    b'\'' if at_token_start => {
                        in_single = true;
                        at_token_start = false;
                        if depth >= 1 && item_start_line.is_none() {
                            item_start_line = Some(line_num);
                        }
                        item_last_line = line_num;
                    }
                    b'"' if at_token_start => {
                        in_double = true;
                        at_token_start = false;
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
                        at_token_start = true;
                        if depth > 1 {
                            item_last_line = line_num;
                        }
                    }
                    b']' | b'}' => {
                        if depth > 1 {
                            item_last_line = line_num;
                        }
                        depth = depth.saturating_sub(1);
                        at_token_start = false;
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
                    b',' => {
                        at_token_start = true;
                        match depth.cmp(&1) {
                            std::cmp::Ordering::Equal => {
                                if let Some(s) = item_start_line.take() {
                                    spans.push(SourceSpan {
                                        start_line: s,
                                        end_line: item_last_line,
                                    });
                                }
                            }
                            std::cmp::Ordering::Greater => {
                                item_last_line = line_num;
                            }
                            std::cmp::Ordering::Less => {}
                        }
                    }
                    b':' if depth >= 1
                        && (j + 1 == bytes.len()
                            || matches!(
                                bytes[j + 1],
                                b' ' | b'\t' | b',' | b']' | b'}' | b'\'' | b'"' | b'[' | b'{'
                            )) =>
                    {
                        at_token_start = true;
                        item_last_line = line_num;
                    }
                    _ => {
                        at_token_start = false;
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

        closing_line_idx = idx;
        idx += 1;
        if closed_outer {
            break;
        }
    }

    (spans, closing_line_idx, idx)
}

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

/// Parse direct child entries of a YAML block mapping spanning `start_idx..=end_idx` (0-based line indices).
pub(crate) fn parse_mapping_entries(
    lines: &[LineInfo<'_>],
    start_idx: usize,
    end_idx: usize,
) -> Vec<MappingEntry> {
    let mut entries: Vec<MappingEntry> = Vec::new();
    let mut map_col: Option<usize> = None;
    let mut i = start_idx;
    let mut flow_state = FlowScanState::default();

    while i <= end_idx && i < lines.len() {
        let line = lines[i].content;
        if flow_state.is_open() {
            flow_state.scan_continuation(line);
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
        let (is_dash, dash_col, key_col, key_slice) = if i == start_idx {
            if let Some((col, trimmed)) = strip_sequence_dash(indent, slice) {
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    // Bare `-` on its own line; mapping starts on the next line
                    i += 1;
                    continue;
                }
                (true, indent, col, trimmed)
            } else {
                (false, indent, indent, slice)
            }
        } else {
            (false, indent, indent, slice)
        };

        let expected_col = *map_col.get_or_insert(key_col);

        if key_col == expected_col {
            if let Some((key, rel_colon, rest)) = parse_mapping_key(key_slice) {
                let (code_rest, _) = strip_inline_comment_in_value(rest);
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
                    let span = consume_block_scalar(lines, i, key_col, exp);
                    if let Some(last) = entries.last_mut() {
                        last.end_line_idx = span.last_content_line_idx.min(end_idx);
                    }
                    i = span.next_line_idx;
                    continue;
                }

                flow_state = FlowScanState::start_value(rest);
                i += 1;
                continue;
            }
        }

        // Nested line inside the current entry
        if let Some(last) = entries.last_mut() {
            last.end_line_idx = i;
        }

        match advance_line_value(lines, i, indent, slice) {
            LineValueAdvance::BlockScalar(span) => {
                if let Some(last) = entries.last_mut() {
                    last.end_line_idx = span.last_content_line_idx.min(end_idx);
                }
                i = span.next_line_idx;
                continue;
            }
            LineValueAdvance::Flow(next_state) => {
                flow_state = next_state;
            }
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
    let mut flow_state = FlowScanState::default();

    while i <= end_idx && i < lines.len() {
        let line = lines[i].content;
        if flow_state.is_open() {
            flow_state.scan_continuation(line);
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

                match advance_line_value(lines, i, indent, slice) {
                    LineValueAdvance::BlockScalar(span) => {
                        if let Some(cur) = current.as_mut() {
                            cur.end_line_idx = span.last_content_line_idx.min(end_idx);
                        }
                        i = span.next_line_idx;
                        continue;
                    }
                    LineValueAdvance::Flow(next_state) => {
                        flow_state = next_state;
                    }
                }
                i += 1;
                continue;
            }
        }

        if let Some(cur) = current.as_mut() {
            cur.end_line_idx = i;
        }
        match advance_line_value(lines, i, indent, slice) {
            LineValueAdvance::BlockScalar(span) => {
                if let Some(cur) = current.as_mut() {
                    cur.end_line_idx = span.last_content_line_idx.min(end_idx);
                }
                i = span.next_line_idx;
                continue;
            }
            LineValueAdvance::Flow(next_state) => {
                flow_state = next_state;
            }
        }
        i += 1;
    }

    if let Some(prev) = current.take() {
        items.push(prev);
    }

    items
}

/// Index nested entries in document order before the bundle sorts its nodes.
pub(crate) fn nested_sequence_spans(
    src: &str,
    parents: &[SourceSpan],
    key: &str,
) -> Vec<Vec<SourceSpan>> {
    let lines = split_lines(src);
    parents
        .iter()
        .map(|parent| {
            let start = parent.start_line - 1;
            let entries = parse_mapping_entries(&lines, start, parent.end_line - 1);
            let Some(entry) = entries.iter().find(|e| e.key == key) else {
                return Vec::new();
            };
            let idx = entry.key_line_idx;
            if entry.is_flow_value {
                let rest = &lines[idx].content[entry.colon_byte_in_line + 1..];
                return parse_flow_sequence_item_spans(&lines, idx, rest).0;
            }
            parse_sequence_items(&lines, idx + 1, entry.end_line_idx)
                .into_iter()
                .map(|range| SourceSpan {
                    start_line: range.start_line_idx + 1,
                    end_line: range.end_line_idx + 1,
                })
                .collect()
        })
        .collect()
}
