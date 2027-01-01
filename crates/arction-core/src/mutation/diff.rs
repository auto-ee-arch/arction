use crate::mutation::MutationError;
use crate::yaml_edit::{
    apply_entity_field_edit, apply_nested_seq_item_field_edit, try_append_nested_seq_item,
    try_delete_nested_seq_item,
};
use serde_yaml_ng::Value;
use std::collections::BTreeSet;

pub(super) enum DiffOp {
    TopLevel {
        path: Vec<String>,
        value: Option<Value>,
    },
    NestedSeqIncremental {
        seq_path: Vec<String>,
        delete_indices_desc: Vec<usize>,
        item_field_edits: Vec<(usize, DiffOp)>,
        append_items: Vec<Value>,
        fallback_value: Value,
    },
}

/// IPC object order is unreliable. Keep each existing port's own order. For a new
/// port prefer an id-first example with the most fields in common, breaking ties
/// in document order so previously appended, alphabetized entries do not take over.
pub(super) fn order_port_fields(
    src: &str,
    node_index: usize,
    ports: &[Value],
) -> Result<Value, MutationError> {
    let doc: Value = serde_yaml_ng::from_str(src).map_err(|err| MutationError::InvalidPatch {
        message: format!("failed to read port field order: {err}"),
    })?;
    let existing = doc["nodes"][node_index]["ports"]
        .as_sequence()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut result = ports.to_vec();
    for port in &mut result {
        let Some(fields) = port.as_mapping_mut() else {
            continue;
        };
        let template = existing
            .iter()
            .rev()
            .filter_map(Value::as_mapping)
            .max_by_key(|old| {
                (
                    old.get("id") == fields.get("id"),
                    old.keys().next().and_then(Value::as_str) == Some("id"),
                    old.keys().filter(|key| fields.contains_key(*key)).count(),
                )
            });
        // Fields absent from the template keep their CommunicationPort positions.
        let mut order = [
            "id",
            "name",
            "technology",
            "phy",
            "max_bandwidth_mbps",
            "can_fd",
            "ethernet",
            "description",
        ];
        if let Some(template) = template {
            let mut keys = template.keys().filter_map(Value::as_str);
            for slot in &mut order {
                if template.contains_key(*slot) {
                    *slot = keys.next().unwrap_or(*slot);
                }
            }
        }
        let mut ordered = serde_yaml_ng::Mapping::new();
        for key in order {
            if let Some(value) = fields.remove(key) {
                ordered.insert(Value::from(key), value);
            }
        }
        // Keep unknown fields for normal validation and preserve numeric scalar types.
        ordered.extend(std::mem::take(fields));
        *fields = ordered;
    }
    Ok(Value::Sequence(result))
}

pub(super) fn apply_minimal_mapping_diff(
    src: &mut String,
    section_key: &str,
    item_index: usize,
    old_val: &Value,
    new_val: &Value,
) -> Result<(), MutationError> {
    let (Value::Mapping(old_map), Value::Mapping(new_map)) = (old_val, new_val) else {
        return Err(MutationError::InvalidPatch {
            message: "expected YAML mappings for entity diff".to_string(),
        });
    };

    let mut ops: Vec<DiffOp> = Vec::new();
    collect_mapping_diff_ops(old_map, new_map, Vec::new(), &mut ops);

    apply_diff_ops(src, section_key, item_index, ops)
}

pub(super) fn apply_diff_ops(
    src: &mut String,
    section_key: &str,
    item_index: usize,
    ops: impl IntoIterator<Item = DiffOp>,
) -> Result<(), MutationError> {
    for op in ops {
        match op {
            DiffOp::TopLevel { path, value } => {
                *src = apply_entity_field_edit(src, section_key, item_index, &path, value.as_ref())
                    .map_err(|message| MutationError::InvalidPatch { message })?;
            }
            DiffOp::NestedSeqIncremental {
                seq_path,
                delete_indices_desc,
                item_field_edits,
                append_items,
                fallback_value,
            } => {
                let mut candidate = src.clone();
                let mut ok = true;

                for idx in delete_indices_desc {
                    match try_delete_nested_seq_item(
                        &candidate,
                        section_key,
                        item_index,
                        &seq_path,
                        idx,
                    ) {
                        Ok(Some(updated)) => candidate = updated,
                        _ => {
                            ok = false;
                            break;
                        }
                    }
                }

                if ok {
                    for (nested_index, edit) in item_field_edits {
                        if matches!(edit, DiffOp::NestedSeqIncremental { .. }) {
                            if let (Some(section), Some(range)) = (
                                seq_path.last(),
                                crate::yaml_edit::nested_sequence_range(
                                    &candidate,
                                    section_key,
                                    item_index,
                                    &seq_path,
                                ),
                            ) {
                                let mut block = candidate[range.clone()].to_owned();
                                apply_diff_ops(&mut block, section, nested_index, [edit])?;
                                candidate.replace_range(range, &block);
                                continue;
                            }
                        }
                        let (path, value) = match edit {
                            DiffOp::TopLevel { path, value } => (path, value),
                            DiffOp::NestedSeqIncremental {
                                seq_path,
                                fallback_value,
                                ..
                            } => (seq_path, Some(fallback_value)),
                        };
                        match apply_nested_seq_item_field_edit(
                            &candidate,
                            section_key,
                            item_index,
                            &seq_path,
                            nested_index,
                            &path,
                            value.as_ref(),
                        ) {
                            Ok(updated) => candidate = updated,
                            Err(_) => {
                                ok = false;
                                break;
                            }
                        }
                    }
                }

                if ok {
                    for item in append_items {
                        match try_append_nested_seq_item(
                            &candidate,
                            section_key,
                            item_index,
                            &seq_path,
                            &item,
                        ) {
                            Ok(Some(updated)) => candidate = updated,
                            _ => {
                                ok = false;
                                break;
                            }
                        }
                    }
                }

                if ok {
                    *src = candidate;
                } else {
                    *src = apply_entity_field_edit(
                        src,
                        section_key,
                        item_index,
                        &seq_path,
                        Some(&fallback_value),
                    )
                    .map_err(|message| MutationError::InvalidPatch { message })?;
                }
            }
        }
    }

    Ok(())
}

/// Fields whose explicit empty YAML sequence `[]` has distinct semantics from omitting the key
/// (e.g. `Link.ethernet.allowed_vlans: []` denies all VLANs, while omitting it is unrestricted).
fn preserves_empty_sequence(key: &str) -> bool {
    key == "allowed_vlans"
}

fn is_empty_container(val: &Value) -> bool {
    match val {
        Value::Sequence(s) => s.is_empty(),
        Value::Mapping(m) => m.is_empty(),
        Value::Null => true,
        _ => false,
    }
}

pub(super) fn collect_mapping_diff_ops(
    old_map: &serde_yaml_ng::Mapping,
    new_map: &serde_yaml_ng::Mapping,
    prefix: Vec<String>,
    ops: &mut Vec<DiffOp>,
) {
    for (k, _old_v) in old_map {
        if !new_map.contains_key(k) {
            if let Value::String(ks) = k {
                let mut path = prefix.clone();
                path.push(ks.clone());
                ops.push(DiffOp::TopLevel { path, value: None });
            }
        }
    }

    for (k, new_v) in new_map {
        let Value::String(ks) = k else {
            continue;
        };
        let mut path = prefix.clone();
        path.push(ks.clone());

        match old_map.get(k) {
            None => {
                let cleaned = prune_empty_defaults(new_v.clone());
                let keep_empty = matches!(new_v, Value::Mapping(_))
                    || (matches!(new_v, Value::Sequence(s) if s.is_empty())
                        && preserves_empty_sequence(ks));
                if !is_empty_container(&cleaned) || keep_empty {
                    let value_to_write = if is_empty_container(&cleaned) {
                        new_v.clone()
                    } else {
                        cleaned
                    };
                    ops.push(DiffOp::TopLevel {
                        path,
                        value: Some(value_to_write),
                    });
                }
            }
            Some(old_v) => {
                if yaml_values_equal(old_v, new_v) {
                    continue;
                }
                match (old_v, new_v) {
                    (Value::Mapping(om), Value::Mapping(nm)) => {
                        if om.is_empty() && nm.is_empty() {
                            continue;
                        }
                        if !om.is_empty() && nm.is_empty() {
                            ops.push(DiffOp::TopLevel { path, value: None });
                            continue;
                        }
                        if om.is_empty() && !nm.is_empty() {
                            let cleaned = prune_empty_defaults(new_v.clone());
                            if !is_empty_container(&cleaned) {
                                ops.push(DiffOp::TopLevel {
                                    path,
                                    value: Some(cleaned),
                                });
                            }
                            continue;
                        }
                        collect_mapping_diff_ops(om, nm, path, ops);
                    }
                    (Value::Sequence(os), Value::Sequence(ns)) => {
                        if os.is_empty() && ns.is_empty() {
                            continue;
                        }
                        if !os.is_empty() && ns.is_empty() {
                            let value = if preserves_empty_sequence(ks) {
                                Some(Value::Sequence(Vec::new()))
                            } else {
                                None
                            };
                            ops.push(DiffOp::TopLevel { path, value });
                            continue;
                        }
                        if !os.is_empty() {
                            if let Some(inc_op) = plan_incremental_sequence_diff(&path, os, ns, None)
                            {
                                ops.push(inc_op);
                                continue;
                            }
                        }
                        ops.push(DiffOp::TopLevel {
                            path,
                            value: Some(prune_empty_defaults(new_v.clone())),
                        });
                    }
                    _ => {
                        ops.push(DiffOp::TopLevel {
                            path,
                            value: Some(prune_empty_defaults(new_v.clone())),
                        });
                    }
                }
            }
        }
    }
}

/// Plan an incremental (delete-removed / patch-modified / append-new) edit for a sequence field
/// (e.g., `partitions`, `ports`, `consumers`, `targets`, `path`, `ethernet.vlans`) so untouched
/// sibling items keep their comments and formatting.
pub(super) fn plan_incremental_sequence_diff(
    seq_path: &[String],
    old_seq: &[Value],
    new_seq: &[Value],
    mapping_rows: Option<&[Option<usize>]>,
) -> Option<DiffOp> {
    let seq_field = seq_path.last().map(String::as_str).unwrap_or("");
    let fallback_value = prune_empty_defaults(Value::Sequence(new_seq.to_vec()));

    let key_field = sequence_row_key_field(seq_field);
    // A rename or retarget edits a row in place. Insertions and deletions
    // instead follow the surviving IDs so sibling comments stay with them.
    let row_keys = |items: &[Value]| {
        if matches!(seq_field, "data_elements" | "mappings" | "slots")
            && old_seq.len() == new_seq.len()
            && items.iter().all(Value::is_mapping)
        {
            Some((0..items.len()).map(|i| i.to_string()).collect())
        } else {
            extract_unique_mapping_keys(items, key_field)
        }
    };
    let keys = if matches!(seq_field, "mappings" | "slots")
        && (old_seq.len() != new_seq.len() || mapping_rows.is_some())
    {
        Some(mapping_row_keys(old_seq, new_seq, mapping_rows))
    } else {
        row_keys(old_seq).zip(row_keys(new_seq))
    };
    if let Some((old_ids, new_ids)) = keys {
        let new_id_set: BTreeSet<&str> = new_ids.iter().map(String::as_str).collect();
        let old_id_set: BTreeSet<&str> = old_ids.iter().map(String::as_str).collect();

        let surviving_old: Vec<(usize, &str)> = old_ids
            .iter()
            .enumerate()
            .filter(|(_, id)| new_id_set.contains(id.as_str()))
            .map(|(i, id)| (i, id.as_str()))
            .collect();

        if surviving_old.is_empty() {
            return None;
        }

        let surviving_new_prefix_matches = new_ids.len() >= surviving_old.len()
            && new_ids
                .iter()
                .zip(surviving_old.iter())
                .all(|(nid, (_, oid))| nid.as_str() == *oid)
            && new_ids[surviving_old.len()..]
                .iter()
                .all(|nid| !old_id_set.contains(nid.as_str()));

        if !surviving_new_prefix_matches {
            return None;
        }

        let mut delete_indices_desc: Vec<usize> = old_ids
            .iter()
            .enumerate()
            .filter(|(_, id)| !new_id_set.contains(id.as_str()))
            .map(|(i, _)| i)
            .collect();
        delete_indices_desc.sort_unstable_by(|a, b| b.cmp(a));

        let mut item_field_edits = Vec::new();
        for (post_delete_idx, (old_idx, _)) in surviving_old.iter().enumerate() {
            let oi = &old_seq[*old_idx];
            let ni = &new_seq[post_delete_idx];
            if yaml_values_equal(oi, ni) {
                continue;
            }
            if let (Value::Mapping(oim), Value::Mapping(nim)) = (oi, ni) {
                let mut nested_ops = Vec::new();
                collect_mapping_diff_ops(oim, nim, Vec::new(), &mut nested_ops);
                item_field_edits.extend(nested_ops.into_iter().map(|op| (post_delete_idx, op)));
            }
        }

        let append_items: Vec<Value> = new_seq[surviving_old.len()..]
            .iter()
            .cloned()
            .map(prune_empty_defaults)
            .collect();

        return Some(DiffOp::NestedSeqIncremental {
            seq_path: seq_path.to_vec(),
            delete_indices_desc,
            item_field_edits,
            append_items,
            fallback_value,
        });
    }

    // Case 2: Scalar sequence (e.g., `consumers`, `targets`, `path`)
    let all_scalar = |seq: &[Value]| {
        seq.iter()
            .all(|v| matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_)))
    };
    if all_scalar(old_seq) && all_scalar(new_seq) {
        let mut matched_old_indices = Vec::new();
        let mut old_cursor = 0usize;
        let mut new_cursor = 0usize;
        while new_cursor < new_seq.len() && old_cursor < old_seq.len() {
            if let Some(rel_pos) = old_seq[old_cursor..]
                .iter()
                .position(|ov| yaml_values_equal(ov, &new_seq[new_cursor]))
            {
                let abs_pos = old_cursor + rel_pos;
                matched_old_indices.push(abs_pos);
                old_cursor = abs_pos + 1;
                new_cursor += 1;
            } else {
                break;
            }
        }

        if matched_old_indices.is_empty() {
            return None;
        }
        let matched_set: BTreeSet<usize> = matched_old_indices.iter().copied().collect();
        let mut delete_indices_desc: Vec<usize> = (0..old_seq.len())
            .filter(|i| !matched_set.contains(i))
            .collect();
        delete_indices_desc.sort_unstable_by(|a, b| b.cmp(a));
        let append_items: Vec<Value> = new_seq[new_cursor..].to_vec();

        return Some(DiffOp::NestedSeqIncremental {
            seq_path: seq_path.to_vec(),
            delete_indices_desc,
            item_field_edits: Vec::new(),
            append_items,
            fallback_value,
        });
    }

    None
}

// An opaque Signal can occur more than once. Match unchanged occurrences
// before matching edited rows by target, keeping comments with surviving rows.
fn mapping_row_keys(
    old: &[Value],
    new: &[Value],
    mapping_rows: Option<&[Option<usize>]>,
) -> (Vec<String>, Vec<String>) {
    let old_keys: Vec<_> = (0..old.len()).map(|i| i.to_string()).collect();
    let inferred;
    let rows = match mapping_rows {
        Some(rows) if rows.len() == new.len() => rows,
        _ => {
            inferred = match_mapping_rows(old, new);
            &inferred
        }
    };
    let new_keys = rows
        .iter()
        .enumerate()
        .map(|(i, index)| index.unwrap_or(old.len() + i).to_string())
        .collect();
    (old_keys, new_keys)
}

fn match_mapping_rows(old: &[Value], new: &[Value]) -> Vec<Option<usize>> {
    let mut used = vec![false; old.len()];
    let mut matches = vec![None; new.len()];
    for exact in [true, false] {
        for (row, slot) in new.iter().zip(&mut matches) {
            if slot.is_some() {
                continue;
            }
            if let Some(index) = old.iter().enumerate().position(|(i, previous)| {
                !used[i]
                    && if exact {
                        yaml_values_equal(previous, row)
                    } else {
                        previous.get("interface") == row.get("interface")
                            && previous.get("element") == row.get("element")
                            && previous.get("frame") == row.get("frame")
                    }
            }) {
                used[index] = true;
                *slot = Some(index);
            }
        }
    }
    matches
}

fn sequence_row_key_field(seq_field: &str) -> &'static str {
    match seq_field {
        "consumers" | "readers" => "node",
        "topics" | "fields" => "name",
        _ => "id",
    }
}

fn extract_unique_mapping_keys(seq: &[Value], key_field: &str) -> Option<Vec<String>> {
    if seq.is_empty() {
        return None;
    }
    let mut ids = Vec::with_capacity(seq.len());
    let mut seen = BTreeSet::new();
    for item in seq {
        let Value::Mapping(map) = item else {
            return None;
        };
        let id = match map.get(key_field) {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => return None,
        };
        if !seen.insert(id.clone()) {
            return None;
        }
        ids.push(id);
    }
    Some(ids)
}

fn yaml_values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => {
            if let (Some(fa), Some(fb)) = (na.as_f64(), nb.as_f64()) {
                fa == fb
            } else {
                na == nb
            }
        }
        (Value::Sequence(sa), Value::Sequence(sb)) => {
            sa.len() == sb.len() && sa.iter().zip(sb.iter()).all(|(x, y)| yaml_values_equal(x, y))
        }
        (Value::Mapping(ma), Value::Mapping(mb)) => {
            ma.len() == mb.len()
                && ma
                    .iter()
                    .all(|(k, va)| mb.get(k).is_some_and(|vb| yaml_values_equal(va, vb)))
        }
        _ => a == b,
    }
}

pub(super) fn prune_null_values(val: Value) -> Value {
    match val {
        Value::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                let pruned = prune_null_values(v);
                if !matches!(pruned, Value::Null) {
                    out.insert(k, pruned);
                }
            }
            Value::Mapping(out)
        }
        Value::Sequence(seq) => Value::Sequence(seq.into_iter().map(prune_null_values).collect()),
        other => other,
    }
}

pub(crate) fn prune_empty_defaults(val: Value) -> Value {
    match val {
        Value::Mapping(map) => {
            let mut out = serde_yaml_ng::Mapping::new();
            for (k, v) in map {
                let keep_empty_seq = k.as_str().is_some_and(preserves_empty_sequence);
                let pruned = prune_empty_defaults(v);
                let is_empty = match &pruned {
                    Value::Null => true,
                    Value::Sequence(s) => s.is_empty() && !keep_empty_seq,
                    Value::Mapping(m) => m.is_empty(),
                    _ => false,
                };
                if !is_empty {
                    out.insert(k, pruned);
                }
            }
            Value::Mapping(out)
        }
        Value::Sequence(seq) => {
            Value::Sequence(seq.into_iter().map(prune_empty_defaults).collect())
        }
        other => other,
    }
}
