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

fn allocate(used: &mut BTreeSet<String>, id: &str) -> String {
    let base = name(id);
    let mut candidate = base.clone();
    let mut suffix = 2;
    while !used.insert(candidate.clone()) {
        candidate = format!("{base}_{suffix}");
        suffix += 1;
    }
    candidate
}

impl Names {
    fn get(&mut self, id: &str) -> String {
        self.assigned
            .entry(id.to_owned())
            .or_insert_with(|| allocate(&mut self.used, id))
            .clone()
    }
}

fn escaped(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\n', '\r'], " ")
}

#[derive(PartialEq)]
enum SignalType {
    Signed,
    Unsigned,
    Opaque,
}

impl super::MappedSignalFields {
    fn signal_type(&self) -> Result<SignalType, MatrixExportError> {
        match self.data_type.as_str() {
            "int" => Ok(SignalType::Signed),
            "uint" | "bool" | "enum" => Ok(SignalType::Unsigned),
            "opaque" => Ok(SignalType::Opaque),
            other => Err(MatrixExportError::InvalidBus(format!(
                "{}: unsupported type {other}",
                self.element_or_interface_id
            ))),
        }
    }
    fn dbc_bounds(&self, len: u64, signed: bool) -> Result<(f64, f64), MatrixExportError> {
        let (min, max) = match (self.min, self.max) {
            (None, None) => return Ok((0., 0.)),
            (Some(min), Some(max)) => (min, max),
            (min, max) => {
                let limit = 2f64.powf(len as f64 - if signed { 1. } else { 0. });
                let physical = |raw: f64| raw * self.factor.unwrap_or(1.) + self.offset.unwrap_or(0.);
                let a = physical(if signed { -limit } else { 0. });
                let b = physical(limit - 1.);
                (min.unwrap_or(a.min(b)), max.unwrap_or(a.max(b)))
            }
        };
        if !min.is_finite() || !max.is_finite() || min > max {
            return Err(MatrixExportError::InvalidBus(format!(
                "{}: invalid DBC range [{min}|{max}]",
                self.element_or_interface_id
            )));
        }
        Ok((min, max))
    }

    fn big_endian(&self) -> Result<bool, MatrixExportError> {
        match self.byte_order.as_str() {
            "big_endian" => Ok(true),
            "little_endian" => Ok(false),
            other => Err(MatrixExportError::InvalidBus(format!(
                "{}: unknown byte order {other}",
                self.element_or_interface_id
            ))),
        }
    }
}

impl super::CanMatrixRow {
    fn fd(&self) -> Result<bool, MatrixExportError> {
        match self.bus_type.as_str() {
            "CAN-FD" => Ok(true),
            "CAN" => Ok(false),
            other => Err(MatrixExportError::InvalidBus(format!(
                "{}: unknown bus type {other}",
                self.frame_id
            ))),
        }
    }
    fn extended(&self) -> Result<bool, MatrixExportError> {
        match self.id_format.as_str() {
            "extended" => Ok(true),
            "standard" => Ok(false),
            other => Err(MatrixExportError::InvalidBus(format!(
                "{}: unknown CAN ID format {other}",
                self.frame_id
            ))),
        }
    }
}

fn enum_key(
    s: &super::MappedSignalFields,
    key: &str,
    len: u64,
    signed: bool,
) -> Result<i128, MatrixExportError> {
    let bits = len.min(64);
    let range = if signed && bits > 0 {
        let half = 1_i128 << (bits - 1);
        -half..half
    } else {
        0..(1_i128 << bits)
    };
    key.parse::<i128>()
        .ok()
        .filter(|v| range.contains(v))
        .ok_or_else(|| {
            MatrixExportError::InvalidBus(format!(
                "{}: invalid enum key {key:?} for {len} bits",
                s.element_or_interface_id
            ))
        })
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
    let fd = rows
        .iter()
        .try_fold(false, |any, r| r.fd().map(|fd| any || fd))?;
    let mut attrs = String::new();
    let mut values = String::new();
    if fd {
        attrs.push_str(include_str!("fd_attributes.dbc"));
    }
    for frame in rows.chunk_by(|a, b| a.frame_id == b.frame_id) {
        let r = frame[0];
        let extended = r.extended()?;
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
            let format = if r.fd()? { 14 } else { 0 } + u8::from(extended);
            writeln!(attrs, "BA_ \"VFrameFormat\" BO_ {id} {format};").unwrap();
            writeln!(attrs, "BA_ \"CANFD_BRS\" BO_ {id} {};", u8::from(r.brs)).unwrap();
        }
        let mut frame_signals = BTreeSet::new();
        for row in frame {
            let s = &row.signal;
            let (Some(start), Some(len)) = (s.start_bit, s.length_bits) else {
                continue;
            };
            let signal = allocate(&mut frame_signals, &names.get(&s.element_or_interface_id));
            let receivers = if row.bus_receivers.is_empty() {
                "Vector__XXX".to_owned()
            } else {
                row.bus_receivers
                    .iter()
                    .map(|n| names.get(n))
                    .collect::<Vec<_>>()
                    .join(",")
            };
            let end = start.checked_add(len)
                .filter(|end| len > 0 && *end <= r.length_bytes.saturating_mul(8))
                .ok_or_else(|| MatrixExportError::InvalidBus(format!(
                    "{}: bits {start} + {len} do not fit the DBC frame", s.element_or_interface_id
                )))?;
            // Arction counts bits linearly. DBC uses sawtooth MSB numbering for Motorola.
            let (start, order) = if s.big_endian()? {
                let error = || {
                    MatrixExportError::InvalidBus(format!(
                        "{}: cannot represent bits {start} + {len} in Motorola order",
                        s.element_or_interface_id
                    ))
                };
                let msb = (start | 7).min(end - 1);
                // Sawtooth indices advance linearly after reflecting each byte.
                for offset in 0..len {
                    let bit = (msb ^ 7).checked_add(offset).ok_or_else(error)? ^ 7;
                    if !(start..end).contains(&bit) {
                        return Err(error());
                    }
                }
                (msb, 0)
            } else {
                (start, 1)
            };
            let sign = if s.signal_type()? == SignalType::Signed {
                '-'
            } else {
                '+'
            };
            let (min, max) = s.dbc_bounds(len, sign == '-')?;
            writeln!(
                output,
                " SG_ {signal} : {start}|{len}@{order}{sign} ({},{}) [{}|{}] \"{}\" {receivers}",
                s.factor.unwrap_or(1.),
                s.offset.unwrap_or(0.),
                min,
                max,
                escaped(&s.unit)
            )
            .unwrap();
            if !s.values.is_empty() {
                write!(values, "VAL_ {id} {signal}").unwrap();
                for (raw, label) in &s.values {
                    let raw = enum_key(s, raw, len, sign == '-')?;
                    write!(values, " {raw} \"{}\"", escaped(label)).unwrap();
                }
                values.push_str(";\n");
            }
        }
    }
    Ok(format!("{output}\n{attrs}{values}"))
}

pub(super) fn ldf(
    matrix: &CommunicationMatrix,
    network: &str,
) -> Result<String, MatrixExportError> {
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
    if slots.is_empty() {
        return Err(MatrixExportError::InvalidBus(
            "LDF requires a ScheduleTable".into(),
        ));
    }
    let mut base_us = 0_u64;
    for slot in &slots {
        if !rows.iter().any(|r| r.frame_id == slot.frame_id) {
            return Err(MatrixExportError::InvalidBus(format!(
                "ScheduleTable {} references unavailable frame {}",
                slot.schedule_id, slot.frame_id
            )));
        }
        let mut us = (slot.delay_ms * 1000.).round() as u64;
        if us == 0 || us as f64 / 1000. != slot.delay_ms {
            return Err(MatrixExportError::InvalidBus(format!(
                "{} delay must be positive whole microseconds",
                slot.schedule_id
            )));
        }
        // Euclid's algorithm finds a common tick across all tables.
        while us != 0 {
            (base_us, us) = (us, base_us % us);
        }
    }
    let base_ms = if base_us.is_multiple_of(1000) {
        1.
    } else {
        base_us as f64 / 1000.
    };
    // The schema has no explicit LIN master. Prefer the publisher opening the schedule.
    let master = rows
        .iter()
        .find(|r| r.frame_id == slots[0].frame_id)
        .expect("validated schedule frame");
    let mut names = Names::default();
    let slaves = rows
        .iter()
        .flat_map(|r| std::iter::once(&r.publisher).chain(&r.bus_receivers))
        .filter(|n| **n != master.publisher)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(|n| names.get(n))
        .collect::<Vec<_>>();
    if !(1..=125).contains(&slaves.len()) {
        return Err(MatrixExportError::InvalidBus(
            "LDF requires 1..125 slaves".into(),
        ));
    }
    let mut attributes = String::from(
        "    // Assumed static LIN 1.3 slaves (classic checksum). NADs are export-only.\n",
    );
    for (i, slave) in slaves.iter().enumerate() {
        writeln!(
            attributes,
            "    {slave} {{\n        LIN_protocol = \"1.3\";\n        configured_NAD = {};\n    }}",
            i + 1
        )
        .unwrap();
    }
    let mut output = format!(
        "LIN_description_file;\nLIN_protocol_version = \"2.2\";\nLIN_language_version = \"2.2\";\nLIN_speed = {} kbps;\n\nNodes {{\n    Master: {}, {base_ms} ms, 0 ms;\n    Slaves: {};\n}}\n",
        master.speed_kbps.unwrap_or(19.2),
        names.get(&master.publisher),
        slaves.join(", ")
    );
    let mut signals = String::new();
    let mut frames = String::new();
    let mut schedules = String::new();
    let mut encodings = String::new();
    let mut representations = String::new();
    let mut used = BTreeSet::new();
    for frame in rows.chunk_by(|a, b| a.frame_id == b.frame_id) {
        let first = frame[0];
        if !(0..=59).contains(&first.lin_id) {
            return Err(MatrixExportError::InvalidBus(format!(
                "frame {} has reserved LIN ID {}",
                first.frame_id, first.lin_id
            )));
        }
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
            if row.bus_receivers.is_empty() {
                return Err(MatrixExportError::InvalidBus(format!(
                    "{} has no LIN receiver",
                    s.element_or_interface_id
                )));
            }
            let kind = s.signal_type()?;
            let array = len > 16
                && len <= 64
                && len % 8 == 0
                && start % 8 == 0
                && kind == SignalType::Opaque
                && s.values.is_empty();
            if (!(1..=16).contains(&len) && !array)
                || (s.big_endian()? && len > 8 - start % 8)
                || start.saturating_add(len) > first.length_bytes.saturating_mul(8)
            {
                return Err(MatrixExportError::InvalidBus(format!(
                    "unsupported LIN mapping {} ({len} bits, {})",
                    s.element_or_interface_id, s.byte_order
                )));
            }
            // Each LIN mapping has its own declaration, even across repeated PDUs.
            let signal = allocate(&mut used, &s.element_or_interface_id);
            let receivers = row
                .bus_receivers
                .iter()
                .map(|n| names.get(n))
                .collect::<Vec<_>>()
                .join(", ");
            let initial = if array {
                format!("{{{}}}", vec!["0"; (len / 8) as usize].join(", "))
            } else {
                "0".to_string()
            };
            writeln!(
                signals,
                "    {signal}: {len}, {initial}, {publisher}, {receivers};"
            )
            .unwrap();
            writeln!(frames, "        {signal}, {start};").unwrap();
            if array {
                continue;
            }
            writeln!(encodings, "    enc_{signal} {{").unwrap();
            if s.values.is_empty() {
                let scale = s.factor.unwrap_or(1.);
                let offset = s.offset.unwrap_or(0.);
                if !scale.is_finite() || scale == 0.0 || !offset.is_finite() {
                    return Err(MatrixExportError::InvalidBus(format!(
                        "{}: invalid LIN scaling (factor={scale}, offset={offset})",
                        s.element_or_interface_id
                    )));
                }
                let unit = escaped(&s.unit);
                if kind == SignalType::Signed {
                    let signed_min = -(1_i64 << (len - 1));
                    let signed_max = (1_i64 << (len - 1)) - 1;
                    let modulus = 1_i64 << len;
                    let to_raw = |v: f64| -> Result<i64, MatrixExportError> {
                        let r = ((v - offset) / scale).round();
                        if !r.is_finite() || r < signed_min as f64 || r > signed_max as f64 {
                            return Err(MatrixExportError::InvalidBus(format!(
                                "{}: physical bound {v} maps to raw {r}, outside {len}-bit signed range [{signed_min}, {signed_max}]",
                                s.element_or_interface_id
                            )));
                        }
                        Ok(r as i64)
                    };
                    let (raw_lo, raw_hi) = match (s.min, s.max) {
                        (Some(lo), Some(hi)) => {
                            let a = to_raw(lo)?;
                            let b = to_raw(hi)?;
                            (a.min(b), a.max(b))
                        }
                        (Some(lo), None) if scale > 0.0 => (to_raw(lo)?, signed_max),
                        (Some(lo), None) => (signed_min, to_raw(lo)?),
                        (None, Some(hi)) if scale > 0.0 => (signed_min, to_raw(hi)?),
                        (None, Some(hi)) => (to_raw(hi)?, signed_max),
                        (None, None) => (signed_min, signed_max),
                    };
                    if raw_hi >= 0 {
                        let lo = raw_lo.max(0) as u64;
                        let hi = raw_hi as u64;
                        writeln!(
                            encodings,
                            "        physical_value, {lo}, {hi}, {scale}, {offset}, \"{unit}\";"
                        )
                        .unwrap();
                    }
                    if raw_lo < 0 {
                        let lo = (raw_lo + modulus) as u64;
                        let hi = (raw_hi.min(-1) + modulus) as u64;
                        let neg_offset = offset - (modulus as f64) * scale;
                        writeln!(
                            encodings,
                            "        physical_value, {lo}, {hi}, {scale}, {neg_offset}, \"{unit}\";"
                        )
                        .unwrap();
                    }
                } else {
                    let raw_max = (1_u64 << len) - 1;
                    let to_raw = |v: f64| -> Result<u64, MatrixExportError> {
                        let r = ((v - offset) / scale).round();
                        if !r.is_finite() || r < 0.0 || r > raw_max as f64 {
                            return Err(MatrixExportError::InvalidBus(format!(
                                "{}: physical bound {v} maps to raw {r}, outside {len}-bit unsigned range [0, {raw_max}]",
                                s.element_or_interface_id
                            )));
                        }
                        Ok(r as u64)
                    };
                    let (low, high) = match (s.min, s.max) {
                        (Some(lo), Some(hi)) => {
                            let a = to_raw(lo)?;
                            let b = to_raw(hi)?;
                            (a.min(b), a.max(b))
                        }
                        (Some(lo), None) if scale > 0.0 => (to_raw(lo)?, raw_max),
                        (Some(lo), None) => (0, to_raw(lo)?),
                        (None, Some(hi)) if scale > 0.0 => (0, to_raw(hi)?),
                        (None, Some(hi)) => (to_raw(hi)?, raw_max),
                        (None, None) => (0, raw_max),
                    };
                    writeln!(
                        encodings,
                        "        physical_value, {low}, {high}, {scale}, {offset}, \"{unit}\";"
                    )
                    .unwrap();
                }
            } else {
                let signed = kind == SignalType::Signed;
                let modulus = 1_i128 << len;
                for (value, label) in &s.values {
                    let value = enum_key(s, value, len, signed)?;
                    let wire = if value < 0 {
                        (value + modulus) as u64
                    } else {
                        value as u64
                    };
                    writeln!(
                        encodings,
                        "        logical_value, {wire}, \"{}\";",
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
        ("Node_attributes", attributes),
        ("Schedule_tables", schedules),
        ("Signal_encoding_types", encodings),
        ("Signal_representation", representations),
    ] {
        if body.is_empty() {
            continue;
        }
        writeln!(output, "\n{heading} {{\n{body}}}").unwrap();
    }
    Ok(output)
}
