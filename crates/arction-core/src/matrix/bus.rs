use super::{CommunicationMatrix, MatrixExportError};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

fn name(id: &str) -> String {
    let mut result = String::new();
    if id.starts_with(|c: char| c.is_ascii_digit()) {
        result.push('_');
    }
    for c in id.chars() {
        result.push(if c.is_ascii_alphanumeric() { c } else { '_' });
    }
    result
}

// Slugs may contain both '-' and '_', which normalize to the same identifier.
#[derive(Default)]
struct Names {
    assigned: BTreeMap<String, String>,
    used: BTreeSet<String>,
}

impl Names {
    fn get(&mut self, id: &str) -> String {
        self.assigned
            .entry(id.to_owned())
            .or_insert_with(|| {
                let base = name(id);
                let mut candidate = base.clone();
                let mut suffix = 2;
                while !self.used.insert(candidate.clone()) {
                    candidate = format!("{base}_{suffix}");
                    suffix += 1;
                }
                candidate
            })
            .clone()
    }
}

fn escaped(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\n', '\r'], " ")
}

pub(super) fn dbc(
    matrix: &CommunicationMatrix,
    network: &str,
) -> Result<String, MatrixExportError> {
    let rows = matrix
        .can_rows
        .iter()
        .filter(|r| r.network == network)
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return Err(MatrixExportError::InvalidBus(format!(
            "expected a CAN Network with frames: {network}"
        )));
    }
    let mut names = Names::default();
    let nodes = rows
        .iter()
        .flat_map(|r| std::iter::once(&r.transmitter).chain(&r.bus_receivers))
        .map(|n| names.get(n))
        .collect::<BTreeSet<_>>();
    let mut output = format!(
        "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_: {}\n",
        nodes.into_iter().collect::<Vec<_>>().join(" ")
    );
    let fd = rows.iter().any(|r| r.bus_type == "CAN-FD");
    let mut attrs = String::new();
    let mut values = String::new();
    if fd {
        attrs.push_str(include_str!("fd_attributes.dbc"));
    }
    for frame in rows.chunk_by(|a, b| a.frame_id == b.frame_id) {
        let r = frame[0];
        let extended = r.id_format == "extended";
        let id = r.can_id | if extended { 1 << 31 } else { 0 };
        writeln!(
            output,
            "\nBO_ {id} {}: {} {}",
            names.get(&r.frame_id),
            r.length_bytes,
            names.get(&r.transmitter)
        )
        .unwrap();
        if fd {
            let format = if r.bus_type == "CAN-FD" { 14 } else { 0 } + u8::from(extended);
            writeln!(attrs, "BA_ \"VFrameFormat\" BO_ {id} {format};").unwrap();
            writeln!(attrs, "BA_ \"CANFD_BRS\" BO_ {id} {};", u8::from(r.brs)).unwrap();
        }
        for row in frame {
            let s = &row.signal;
            let (Some(start), Some(len)) = (s.start_bit, s.length_bits) else {
                continue;
            };
            let signal = names.get(&s.element_or_interface_id);
            let receivers = if row.bus_receivers.is_empty() {
                "Vector__XXX".to_owned()
            } else {
                row.bus_receivers
                    .iter()
                    .map(|n| names.get(n))
                    .collect::<Vec<_>>()
                    .join(",")
            };
            // Arction counts bits linearly. DBC uses sawtooth MSB numbering for Motorola.
            let (start, order) = if s.byte_order == "big_endian" {
                (start ^ 7, 0)
            } else {
                (start, 1)
            };
            let sign = if s.data_type == "int" { '-' } else { '+' };
            writeln!(
                output,
                " SG_ {signal} : {start}|{len}@{order}{sign} ({},{}) [{}|{}] \"{}\" {receivers}",
                s.factor.unwrap_or(1.),
                s.offset.unwrap_or(0.),
                s.min.unwrap_or(0.),
                s.max.unwrap_or(0.),
                escaped(&s.unit)
            )
            .unwrap();
            if !s.values.is_empty() {
                write!(values, "VAL_ {id} {signal}").unwrap();
                for (raw, label) in &s.values {
                    write!(values, " {raw} \"{}\"", escaped(label)).unwrap();
                }
                values.push_str(";\n");
            }
        }
    }
    Ok(format!("{output}\n{attrs}{values}"))
}

pub(super) fn ldf(matrix: &CommunicationMatrix, network: &str) -> String {
    let rows = matrix
        .lin_rows
        .iter()
        .filter(|r| r.network == network)
        .collect::<Vec<_>>();
    let slots = matrix
        .lin_schedule_rows
        .iter()
        .filter(|r| r.network == network)
        .collect::<Vec<_>>();
    // The schema has no explicit LIN master. Prefer the publisher opening the schedule.
    let master = slots
        .first()
        .and_then(|slot| rows.iter().find(|r| r.frame_id == slot.frame_id))
        .copied()
        .unwrap_or(rows[0]);
    let mut names = Names::default();
    let slaves = rows
        .iter()
        .flat_map(|r| std::iter::once(&r.publisher).chain(&r.bus_receivers))
        .filter(|n| **n != master.publisher)
        .map(|n| names.get(n))
        .collect::<BTreeSet<_>>();
    let mut output = format!(
        "LIN_description_file;\nLIN_protocol_version = \"2.2\";\nLIN_language_version = \"2.2\";\nLIN_speed = {} kbps;\n\nNodes {{\n    Master: {}, 1 ms, 0 ms;\n    Slaves: {};\n}}\n",
        master.speed_kbps.unwrap_or(19.2),
        names.get(&master.publisher),
        slaves.into_iter().collect::<Vec<_>>().join(", ")
    );
    let mut signals = String::new();
    let mut frames = String::new();
    let mut schedules = String::new();
    let mut encodings = String::new();
    let mut representations = String::new();
    let mut used = BTreeSet::new();
    for frame in rows.chunk_by(|a, b| a.frame_id == b.frame_id) {
        let first = frame[0];
        let publisher = names.get(&first.publisher);
        writeln!(
            frames,
            "    {}: {}, {publisher}, {} {{",
            names.get(&first.frame_id),
            first.lin_id,
            first.length_bytes
        )
        .unwrap();
        for row in frame {
            let s = &row.signal;
            let (Some(start), Some(len)) = (s.start_bit, s.length_bits) else {
                continue;
            };
            let mut signal = name(&s.element_or_interface_id);
            while !used.insert(signal.clone()) {
                signal.push('_');
            }
            let receivers = row
                .bus_receivers
                .iter()
                .map(|n| names.get(n))
                .collect::<Vec<_>>()
                .join(", ");
            writeln!(signals, "    {signal}: {len}, 0, {publisher}, {receivers};").unwrap();
            writeln!(frames, "        {signal}, {start};").unwrap();
            writeln!(encodings, "    enc_{signal} {{").unwrap();
            if s.values.is_empty() {
                let scale = s.factor.unwrap_or(1.);
                let offset = s.offset.unwrap_or(0.);
                let raw_max = u64::MAX
                    .checked_shr(64_u32.saturating_sub(len as u32))
                    .unwrap_or(0);
                let raw = |v: f64| ((v - offset) / scale).round() as u64;
                let low = s.min.map(raw).unwrap_or(0);
                let high = s.max.map(raw).unwrap_or(raw_max);
                writeln!(
                    encodings,
                    "        physical_value, {}, {}, {scale}, {offset}, \"{}\";",
                    low.min(high),
                    low.max(high),
                    escaped(&s.unit)
                )
                .unwrap();
            } else {
                for (value, label) in &s.values {
                    writeln!(
                        encodings,
                        "        logical_value, {value}, \"{}\";",
                        escaped(label)
                    )
                    .unwrap();
                }
            }
            encodings.push_str("    }\n");
            writeln!(representations, "    enc_{signal}: {signal};").unwrap();
        }
        frames.push_str("    }\n");
    }
    for table in slots.chunk_by(|a, b| a.schedule_id == b.schedule_id) {
        writeln!(schedules, "    {} {{", names.get(&table[0].schedule_id)).unwrap();
        for slot in table {
            writeln!(
                schedules,
                "        {} delay {} ms;",
                names.get(&slot.frame_id),
                slot.delay_ms
            )
            .unwrap();
        }
        schedules.push_str("    }\n");
    }
    for (heading, body) in [
        ("Signals", signals),
        ("Frames", frames),
        ("Schedule_tables", schedules),
        ("Signal_encoding_types", encodings),
        ("Signal_representation", representations),
    ] {
        writeln!(output, "\n{heading} {{\n{body}}}").unwrap();
    }
    output
}
