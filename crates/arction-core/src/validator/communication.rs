use super::{LoadedProject, Problem, ProblemSite, Severity};
use crate::model::{InterfaceKind, LengthKind};

fn error(site: ProblemSite, id: &str, code: &str, message: impl Into<String>) -> Problem {
    Problem {
        code: code.into(),
        message: message.into(),
        severity: Severity::Error,
        file: Some(site.file.into()),
        line: site.line,
        entity_id: Some(id.into()),
    }
}

pub(super) fn validate(project: &LoadedProject, problems: &mut Vec<Problem>) {
    if !project.manifest.supports_v2_packing() {
        for s in &project.interfaces {
            if !s.item.data_elements.is_empty() {
                problems.push(error(
                    ProblemSite::from_sourced(s),
                    &s.item.id,
                    "requires_schema_v2",
                    "DataElements require schema_version: 2",
                ));
            }
        }
        return;
    }
    let signals = project.signal_index();
    let mut mapped = std::collections::BTreeSet::new();
    for p in &project.pdus {
        let pdu = &p.item;
        let problem = |code: &str, message: String| {
            error(
                ProblemSite::from_sourced(p),
                &pdu.id,
                code,
                format!("PDU '{}': {message}", pdu.id),
            )
        };
        let capacity = match (pdu.length_kind, pdu.length_bytes, pdu.max_length_bytes) {
            (LengthKind::Fixed, Some(n), None) | (LengthKind::Variable, None, Some(n)) if n > 0 => {
                Some(u128::from(n) * 8)
            }
            _ => {
                problems.push(problem(
                    "invalid_pdu_length",
                    "use only length_bytes for fixed or max_length_bytes for variable. Length must be positive.".into(),
                ));
                None
            }
        };
        let reserved: u128 = [&pdu.e2e, &pdu.secoc]
            .into_iter()
            .flatten()
            .map(|r| u128::from(r.reserved_bits))
            .sum();
        let usable = capacity.map(|cap| {
            if reserved > cap {
                problems.push(problem(
                    "invalid_pdu_length",
                    format!("{reserved} reserved bits exceed {cap} bits"),
                ));
            }
            cap.saturating_sub(reserved)
        });
        let mut ranges = Vec::new();
        for m in &pdu.mappings {
            let Some(target) = signals.resolve(m) else {
                problems.push(problem(
                    "invalid_signal_mapping",
                    format!(
                        "bit {} must reference exactly one DataElement or opaque Signal",
                        m.start_bit
                    ),
                ));
                continue;
            };
            let (id, width) = if let Some(element) = target.element {
                if !mapped.insert(element.id.as_str()) {
                    problems.push(problem(
                        "duplicate_element_mapping",
                        format!("DataElement '{}' is mapped more than once", element.id),
                    ));
                }
                (&element.id, Some(u128::from(element.length_bits)))
            } else {
                let signal = target.signal;
                (
                    &signal.id,
                    signal.payload_bytes.map(|n| u128::from(n) * 8).or(usable),
                )
            };
            let Some(width) = width else {
                continue;
            };
            let start = u128::from(m.start_bit);
            let end = start + width;
            if let Some(usable) = usable {
                if end > usable || width == 0 {
                    problems.push(problem(
                        "mapping_out_of_bounds",
                        format!("'{id}' at bits [{start}, {end}) does not fit {usable} available bits ({reserved} reserved)"),
                    ));
                }
            }
            ranges.push((start, end, id));
        }
        ranges.sort_unstable();
        let mut previous_end = 0;
        for (start, end, id) in ranges {
            if start < previous_end {
                problems.push(problem(
                    "mapping_overlap",
                    format!("'{id}' overlaps another mapping at bit {start}"),
                ));
            }
            previous_end = previous_end.max(end);
        }
    }

    for signal in &project.interfaces {
        let s = &signal.item;
        if s.data_elements.is_empty() {
            continue;
        }
        let site = ProblemSite::from_sourced(signal);
        if s.kind != InterfaceKind::Signal {
            problems.push(error(
                site,
                &s.id,
                "invalid_data_elements",
                "Only Signals can declare DataElements",
            ));
            continue;
        }
        let mut bits = 0u128;
        for e in &s.data_elements {
            bits += u128::from(e.length_bits);
            let site = ProblemSite::new(&signal.file, e.source_span.map(|sp| sp.start_line));
            if e.length_bits == 0 || e.name.trim().is_empty() || e.data_type.trim().is_empty() {
                problems.push(error(
                    site,
                    &e.id,
                    "invalid_data_elements",
                    "DataElement needs a name, type and positive length_bits",
                ));
            }
            for (field, value) in [
                ("factor", e.factor),
                ("offset", e.offset),
                ("min", e.min),
                ("max", e.max),
            ] {
                if value.is_some_and(|v| !v.is_finite()) {
                    problems.push(error(
                        site,
                        &e.id,
                        "invalid_data_elements",
                        format!("DataElement '{}' field '{field}' must be a finite number", e.id),
                    ));
                }
            }
            if let (Some(min), Some(max)) = (e.min, e.max) {
                if min.is_finite() && max.is_finite() && min > max {
                    problems.push(error(
                        site,
                        &e.id,
                        "invalid_data_elements",
                        format!("DataElement '{}' has min ({min}) greater than max ({max})", e.id),
                    ));
                }
            }
            if !mapped.contains(e.id.as_str()) {
                problems.push(error(
                    site,
                    &e.id,
                    "missing_element_mapping",
                    format!("DataElement '{}' is not mapped to any PDU", e.id),
                ));
            }
        }
        if let Some(bytes) = s.payload_bytes {
            if bits > u128::from(bytes) * 8 {
                problems.push(error(
                    site,
                    &s.id,
                    "signal_payload_exceeded",
                    format!(
                        "Signal '{}' needs {bits} bits in a {bytes}-byte payload",
                        s.id
                    ),
                ));
            }
        }
    }
}
