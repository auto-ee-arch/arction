use super::{union_keys, ChangeKind, EntityDiff, EntityKind, FieldChange};
use crate::model::{LoadedProject, Sourced};
use crate::ownership::{OwnedEntity, OwnedEntityRef, OwnerResolver};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

struct SnapshotEntry {
    name: Option<String>,
    file: String,
    owner: Option<String>,
    value: Value,
}

pub(super) fn diff_entities(base: &LoadedProject, head: &LoadedProject) -> Vec<EntityDiff> {
    let base_resolver = OwnerResolver::from_project(base);
    let head_resolver = OwnerResolver::from_project(head);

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
        snapshot_owned(&base.functions, &base_resolver, |f| Some(f.name.clone())),
        snapshot_owned(&head.functions, &head_resolver, |f| Some(f.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Interface,
        snapshot_owned(&base.interfaces, &base_resolver, |i| Some(i.name.clone())),
        snapshot_owned(&head.interfaces, &head_resolver, |i| Some(i.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Node,
        snapshot_owned(&base.nodes, &base_resolver, |n| Some(n.name.clone())),
        snapshot_owned(&head.nodes, &head_resolver, |n| Some(n.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Network,
        snapshot_owned(&base.networks, &base_resolver, |n| Some(n.name.clone())),
        snapshot_owned(&head.networks, &head_resolver, |n| Some(n.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::Link,
        snapshot_owned(&base.links, &base_resolver, |l| Some(l.name.clone())),
        snapshot_owned(&head.links, &head_resolver, |l| Some(l.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::PowerRail,
        snapshot_owned(&base.power_rails, &base_resolver, |r| Some(r.name.clone())),
        snapshot_owned(&head.power_rails, &head_resolver, |r| Some(r.name.clone())),
        &mut diffs,
    );
    diff_slice(
        EntityKind::PowerChannel,
        snapshot_owned(&base.power_channels, &base_resolver, |c| {
            Some(c.name.clone())
        }),
        snapshot_owned(&head.power_channels, &head_resolver, |c| {
            Some(c.name.clone())
        }),
        &mut diffs,
    );
    diff_slice(
        EntityKind::FunctionAllocation,
        snapshot_owned(&base.function_allocations, &base_resolver, |_| None),
        snapshot_owned(&head.function_allocations, &head_resolver, |_| None),
        &mut diffs,
    );
    diff_slice(
        EntityKind::InterfaceRoute,
        snapshot_owned(&base.interface_routes, &base_resolver, |_| None),
        snapshot_owned(&head.interface_routes, &head_resolver, |_| None),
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

fn snapshot_owned<T, F>(
    items: &[Sourced<T>],
    resolver: &OwnerResolver<'_>,
    name_fn: F,
) -> BTreeMap<String, SnapshotEntry>
where
    T: OwnedEntity + Serialize,
    F: Fn(&T) -> Option<String>,
{
    let mut map = BTreeMap::new();
    for s in items {
        let id = s.item.id();
        let owner = resolver
            .resolve(OwnedEntityRef {
                id,
                file: s.file.as_str(),
                owner: s.item.owner(),
                domain: s.item.domain(),
            })
            .ok()
            .map(str::to_string);
        map.entry(id.to_string()).or_insert_with(|| SnapshotEntry {
            name: name_fn(&s.item),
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
        (Value::Array(b_arr), Value::Array(a_arr)) => {
            if let (Some(b_by_id), Some(a_by_id)) = (index_by_id(b_arr), index_by_id(a_arr)) {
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

fn index_by_id(items: &[Value]) -> Option<BTreeMap<String, &Value>> {
    if items.is_empty() {
        return Some(BTreeMap::new());
    }
    let mut map = BTreeMap::new();
    for item in items {
        let id = item
            .as_object()
            .and_then(|obj| obj.get("id"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())?;
        if map.insert(id.to_string(), item).is_some() {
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
