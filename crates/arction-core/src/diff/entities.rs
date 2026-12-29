use super::{union_keys, ChangeKind, CheckedProject, EntityDiff, EntityKind, FieldChange};
use crate::model::Sourced;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

struct SnapshotEntry {
    name: Option<String>,
    file: String,
    owner: Option<String>,
    value: Value,
}

pub(super) fn diff_entities(base: CheckedProject<'_>, head: CheckedProject<'_>) -> Vec<EntityDiff> {
    let base_owners = &base.check.resolved_owners;
    let head_owners = &head.check.resolved_owners;
    let base = base.project;
    let head = head.project;

    let mut diffs = Vec::new();

    diff_slice(
        EntityKind::Team,
        snapshot_unowned(&base.teams, |t| (&t.id, Some(t.name.clone()), Some(t.id.clone()))),
        snapshot_unowned(&head.teams, |t| (&t.id, Some(t.name.clone()), Some(t.id.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Domain,
        snapshot_unowned(&base.domains, |d| {
            (&d.id, Some(d.name.clone()), d.default_owner.clone())
        }),
        snapshot_unowned(&head.domains, |d| {
            (&d.id, Some(d.name.clone()), d.default_owner.clone())
        }),
        &mut diffs,
    );
    diff_slice(
        EntityKind::LogicalFunction,
        snapshot_resolved(&base.functions, base_owners, |f| (&f.id, Some(f.name.clone()))),
        snapshot_resolved(&head.functions, head_owners, |f| (&f.id, Some(f.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Interface,
        snapshot_resolved(&base.interfaces, base_owners, |i| (&i.id, Some(i.name.clone()))),
        snapshot_resolved(&head.interfaces, head_owners, |i| (&i.id, Some(i.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Pdu,
        snapshot_resolved(&base.pdus, base_owners, |p| (&p.id, Some(p.name.clone()))),
        snapshot_resolved(&head.pdus, head_owners, |p| (&p.id, Some(p.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Frame,
        snapshot_resolved(&base.frames, base_owners, |f| (&f.id, Some(f.name.clone()))),
        snapshot_resolved(&head.frames, head_owners, |f| (&f.id, Some(f.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::ScheduleTable,
        snapshot_resolved(&base.schedule_tables, base_owners, |t| (&t.id, Some(t.name.clone()))),
        snapshot_resolved(&head.schedule_tables, head_owners, |t| (&t.id, Some(t.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::SocketConnection,
        snapshot_resolved(&base.socket_connections, base_owners, |s| (&s.id, Some(s.name.clone()))),
        snapshot_resolved(&head.socket_connections, head_owners, |s| (&s.id, Some(s.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::ServiceBinding,
        snapshot_resolved(&base.service_bindings, base_owners, |s| (&s.id, Some(s.name.clone()))),
        snapshot_resolved(&head.service_bindings, head_owners, |s| (&s.id, Some(s.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Node,
        snapshot_resolved(&base.nodes, base_owners, |n| (&n.id, Some(n.name.clone()))),
        snapshot_resolved(&head.nodes, head_owners, |n| (&n.id, Some(n.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Network,
        snapshot_resolved(&base.networks, base_owners, |n| (&n.id, Some(n.name.clone()))),
        snapshot_resolved(&head.networks, head_owners, |n| (&n.id, Some(n.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Link,
        snapshot_resolved(&base.links, base_owners, |l| (&l.id, Some(l.name.clone()))),
        snapshot_resolved(&head.links, head_owners, |l| (&l.id, Some(l.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::PowerRail,
        snapshot_resolved(&base.power_rails, base_owners, |r| (&r.id, Some(r.name.clone()))),
        snapshot_resolved(&head.power_rails, head_owners, |r| (&r.id, Some(r.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::PowerChannel,
        snapshot_resolved(&base.power_channels, base_owners, |c| (&c.id, Some(c.name.clone()))),
        snapshot_resolved(&head.power_channels, head_owners, |c| (&c.id, Some(c.name.clone()))),
        &mut diffs,
    );
    diff_slice(
        EntityKind::FunctionAllocation,
        snapshot_resolved(&base.function_allocations, base_owners, |a| (&a.id, None)),
        snapshot_resolved(&head.function_allocations, head_owners, |a| (&a.id, None)),
        &mut diffs,
    );
    diff_slice(
        EntityKind::InterfaceRoute,
        snapshot_resolved(&base.interface_routes, base_owners, |r| (&r.id, None)),
        snapshot_resolved(&head.interface_routes, head_owners, |r| (&r.id, None)),
        &mut diffs,
    );

    diffs.sort_by(|a, b| {
        (a.layer, a.kind, a.id.as_str(), a.change).cmp(&(b.layer, b.kind, b.id.as_str(), b.change))
    });
    diffs
}

fn snapshot_unowned<T, F>(items: &[Sourced<T>], meta: F) -> BTreeMap<String, SnapshotEntry>
where
    T: Serialize,
    F: Fn(&T) -> (&str, Option<String>, Option<String>),
{
    let mut map = BTreeMap::new();
    for s in items {
        let (id, name, owner) = meta(&s.item);
        map.entry(id.to_string()).or_insert_with(|| SnapshotEntry {
            name,
            file: s.file.clone(),
            owner,
            value: serde_json::to_value(&s.item).unwrap_or(Value::Null),
        });
    }
    map
}

fn snapshot_resolved<T, F>(
    items: &[Sourced<T>],
    resolved_owners: &BTreeMap<String, String>,
    meta: F,
) -> BTreeMap<String, SnapshotEntry>
where
    T: Serialize,
    F: Fn(&T) -> (&str, Option<String>),
{
    let mut map = BTreeMap::new();
    for s in items {
        let (id, name) = meta(&s.item);
        let owner = resolved_owners.get(id).cloned();
        map.entry(id.to_string()).or_insert_with(|| SnapshotEntry {
            name,
            file: s.file.clone(),
            owner,
            value: serde_json::to_value(&s.item).unwrap_or(Value::Null),
        });
    }
    map
}

fn diff_slice(
    kind: EntityKind,
    base: BTreeMap<String, SnapshotEntry>,
    head: BTreeMap<String, SnapshotEntry>,
    out: &mut Vec<EntityDiff>,
) {
    for id in union_keys(Some(&base), Some(&head)) {
        match (base.get(id), head.get(id)) {
            (None, Some(h)) => {
                out.push(EntityDiff {
                    layer: kind.layer(),
                    kind,
                    id: id.to_string(),
                    name: h.name.clone(),
                    change: ChangeKind::Added,
                    base_file: None,
                    head_file: Some(h.file.clone()),
                    base_owner: None,
                    head_owner: h.owner.clone(),
                    field_changes: Vec::new(),
                });
            }
            (Some(b), None) => {
                out.push(EntityDiff {
                    layer: kind.layer(),
                    kind,
                    id: id.to_string(),
                    name: b.name.clone(),
                    change: ChangeKind::Removed,
                    base_file: Some(b.file.clone()),
                    head_file: None,
                    base_owner: b.owner.clone(),
                    head_owner: None,
                    field_changes: Vec::new(),
                });
            }
            (Some(b), Some(h)) => {
                let field_changes = diff_json_values(&b.value, &h.value);
                if !field_changes.is_empty() {
                    out.push(EntityDiff {
                        layer: kind.layer(),
                        kind,
                        id: id.to_string(),
                        name: h.name.clone().or_else(|| b.name.clone()),
                        change: ChangeKind::Modified,
                        base_file: Some(b.file.clone()),
                        head_file: Some(h.file.clone()),
                        base_owner: b.owner.clone(),
                        head_owner: h.owner.clone(),
                        field_changes,
                    });
                }
            }
            (None, None) => {}
        }
    }
}

fn diff_json_values(before: &Value, after: &Value) -> Vec<FieldChange> {
    let mut changes = Vec::new();
    diff_json_recursive("", before, after, &mut changes);
    changes
}

fn diff_json_recursive(prefix: &str, before: &Value, after: &Value, out: &mut Vec<FieldChange>) {
    if before == after {
        return;
    }

    match (before, after) {
        (Value::Object(b_map), Value::Object(a_map)) => {
            diff_json_maps(prefix, Some(b_map), Some(a_map), out);
        }
        (Value::Object(b_map), Value::Null) => {
            let start = out.len();
            diff_json_maps(prefix, Some(b_map), None, out);
            if out.len() == start {
                out.push(FieldChange {
                    field: field_path(prefix),
                    before: prune_nulls(before),
                    after: Value::Null,
                });
            }
        }
        (Value::Null, Value::Object(a_map)) => {
            let start = out.len();
            diff_json_maps(prefix, None, Some(a_map), out);
            if out.len() == start {
                out.push(FieldChange {
                    field: field_path(prefix),
                    before: Value::Null,
                    after: prune_nulls(after),
                });
            }
        }
        (Value::Null, Value::Array(a_arr)) => {
            if let Some(a_by_key) = (!a_arr.is_empty())
                .then(|| index_by_key(prefix, a_arr))
                .flatten()
            {
                for (key, av) in a_by_key {
                    let elem_path = if prefix.is_empty() {
                        format!("[{key}]")
                    } else {
                        format!("{prefix}[{key}]")
                    };
                    out.push(FieldChange {
                        field: elem_path,
                        before: Value::Null,
                        after: prune_nulls(av),
                    });
                }
            } else {
                out.push(FieldChange {
                    field: field_path(prefix),
                    before: Value::Null,
                    after: prune_nulls(after),
                });
            }
        }
        (Value::Array(b_arr), Value::Null) => {
            if let Some(b_by_key) = (!b_arr.is_empty())
                .then(|| index_by_key(prefix, b_arr))
                .flatten()
            {
                for (key, bv) in b_by_key {
                    let elem_path = if prefix.is_empty() {
                        format!("[{key}]")
                    } else {
                        format!("{prefix}[{key}]")
                    };
                    out.push(FieldChange {
                        field: elem_path,
                        before: prune_nulls(bv),
                        after: Value::Null,
                    });
                }
            } else {
                out.push(FieldChange {
                    field: field_path(prefix),
                    before: prune_nulls(before),
                    after: Value::Null,
                });
            }
        }
        (Value::Array(b_arr), Value::Array(a_arr)) => {
            if let (Some(b_by_id), Some(a_by_id)) =
                (index_by_key(prefix, b_arr), index_by_key(prefix, a_arr))
            {
                for id in union_keys(Some(&b_by_id), Some(&a_by_id)) {
                    let elem_path = if prefix.is_empty() {
                        format!("[{id}]")
                    } else {
                        format!("{prefix}[{id}]")
                    };
                    match (b_by_id.get(id), a_by_id.get(id)) {
                        (Some(bv), Some(av)) => diff_json_recursive(&elem_path, bv, av, out),
                        (Some(bv), None) => out.push(FieldChange {
                            field: elem_path,
                            before: prune_nulls(bv),
                            after: Value::Null,
                        }),
                        (None, Some(av)) => out.push(FieldChange {
                            field: elem_path,
                            before: Value::Null,
                            after: prune_nulls(av),
                        }),
                        (None, None) => {}
                    }
                }
            } else {
                out.push(FieldChange {
                    field: field_path(prefix),
                    before: prune_nulls(before),
                    after: prune_nulls(after),
                });
            }
        }
        _ => {
            out.push(FieldChange {
                field: field_path(prefix),
                before: prune_nulls(before),
                after: prune_nulls(after),
            });
        }
    }
}

fn diff_json_maps(
    prefix: &str,
    b_map: Option<&Map<String, Value>>,
    a_map: Option<&Map<String, Value>>,
    out: &mut Vec<FieldChange>,
) {
    let mut keys: BTreeSet<&str> = BTreeSet::new();
    if let Some(m) = b_map {
        keys.extend(m.keys().map(String::as_str));
    }
    if let Some(m) = a_map {
        keys.extend(m.keys().map(String::as_str));
    }

    for key in keys {
        let bv = b_map.and_then(|m| m.get(key)).unwrap_or(&Value::Null);
        let av = a_map.and_then(|m| m.get(key)).unwrap_or(&Value::Null);
        if bv == av {
            continue;
        }
        let next_path = if prefix.is_empty() {
            key.to_string()
        } else {
            format!("{prefix}.{key}")
        };
        diff_json_recursive(&next_path, bv, av, out);
    }
}

fn array_item_key(prefix: &str, item: &Value) -> Option<String> {
    let obj = item.as_object()?;
    if let Some(id) = obj.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        return Some(id.to_string());
    }
    match prefix {
        "mappings" => obj
            .get("element")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                obj.get("interface")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string),
        "consumers" => obj
            .get("node")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        "dds.topics" | "someip.fields" => obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        "someip.methods" | "someip.events" | "someip.eventgroups" => obj
            .get("id")
            .and_then(Value::as_u64)
            .map(|id| format!("0x{id:04X}")),
        _ if prefix.ends_with(".readers") => obj
            .get("node")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

fn index_by_key<'a>(prefix: &str, items: &'a [Value]) -> Option<BTreeMap<String, &'a Value>> {
    if items.is_empty() {
        return Some(BTreeMap::new());
    }
    let mut map = BTreeMap::new();
    for item in items {
        let key = array_item_key(prefix, item)?;
        if map.insert(key, item).is_some() {
            return None;
        }
    }
    Some(map)
}

fn prune_nulls(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut clean = Map::new();
            for (k, val) in map {
                if !val.is_null() {
                    clean.insert(k.clone(), prune_nulls(val));
                }
            }
            Value::Object(clean)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(prune_nulls).collect()),
        _ => v.clone(),
    }
}

fn field_path(prefix: &str) -> String {
    if prefix.is_empty() {
        "<value>".to_string()
    } else {
        prefix.to_string()
    }
}
