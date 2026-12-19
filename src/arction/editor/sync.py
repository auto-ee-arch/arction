"""Object-ID and field-level semantic three-way merging of project snapshots (ADR 0050)."""

from __future__ import annotations

import copy
import json
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from typing import Any

from ruamel.yaml.comments import CommentedMap, CommentedSeq

from arction.editor.documents import (
    LAYERS,
    Record,
    canonicalize_record,
    documents_equal,
    entities,
    identity,
    merge,
    parse,
    render,
    render_if_changed,
)
from arction.editor.persistence import Sources, differences
from arction.editor.references import REFERENCE_FIELDS

Edit = tuple[int, int, list[str]]

_SUBITEM_ID_KEYS: tuple[str, ...] = (
    "id",
    "name",
    "signal_ref",
    "pin",
    "target_ecu_ref",
    "from_state",
    "consumer_ecu_ref",
)

_KIND_TO_VIEW: dict[str, str] = {
    "project": "Overview",
    "requirements": "Requirements",
    "functions": "Functions",
    "logical_components": "Functions",
    "functional_chains": "Functions",
    "state_machines": "Behavior",
    "sequences": "Behavior",
    "timing_constraints": "Behavior",
    "signals": "Interfaces",
    "frames": "Interfaces",
    "pdus": "Interfaces",
    "services": "Interfaces",
    "dids": "Interfaces",
    "dtcs": "Interfaces",
    "diagnostic_services": "Diagnostics",
    "ecus": "Topology",
    "networks": "Topology",
    "ethernet_links": "Topology",
    "power_domains": "Power",
    "harnesses": "Topology",
    "nm_clusters": "Communication",
    "bom_catalog": "Resources",
    "software_allocations": "Deployment",
    "communication_bindings": "Deployment",
    "signal_routings": "Deployment",
    "pinout_mappings": "Deployment",
    "io_allocations": "Resources",
    "service_endpoints": "Communication",
    "service_instances": "Communication",
    "ethernet_flows": "Communication",
    "diagnostic_paths": "Diagnostics",
    "features": "Variants",
    "variants": "Variants",
    "constraints": "Variants",
    "fmea_ratings": "Safety",
    "item_definitions": "Safety",
    "operational_scenarios": "Safety",
    "hazards": "Safety",
    "hazardous_events": "Safety",
    "safety_goals": "Safety",
    "fsrs": "Safety",
    "tsrs": "Safety",
    "verification_evidences": "Safety",
    "asil_assignments": "Safety",
    "asil_decompositions": "Safety",
    "safety_mechanisms": "Safety",
    "common_cause_groups": "Safety",
    "dfa_reviews": "Safety",
    "fmeda_entries": "Safety",
    "fault_scenarios": "Safety",
    "fault_runs": "Safety",
    "security_zones": "Cybersecurity",
    "trust_boundaries": "Cybersecurity",
    "access_rules": "Cybersecurity",
    "cyber_assets": "Cybersecurity",
    "security_data_flows": "Cybersecurity",
    "threat_scenarios": "Cybersecurity",
    "cybersecurity_goals": "Cybersecurity",
    "security_controls": "Cybersecurity",
    "idps_pipelines": "Cybersecurity",
    "ota_campaigns": "Cybersecurity",
}


def _norm(value: Any) -> Any:
    return json.loads(json.dumps(value, ensure_ascii=False, sort_keys=True, default=str))


def _eq(left: Any, right: Any) -> bool:
    return bool(_norm(left) == _norm(right))


def _view_for_kind(kind: str, path: str = "") -> str:
    if kind in _KIND_TO_VIEW:
        return _KIND_TO_VIEW[kind]
    prefix = path.split("/", 1)[0]
    fallback = {
        "requirements": "Requirements",
        "functional": "Functions",
        "interfaces": "Interfaces",
        "topology": "Topology",
        "deployment": "Deployment",
        "variants": "Variants",
        "safety": "Safety",
        "security": "Cybersecurity",
    }
    return fallback.get(prefix, "Overview")


@dataclass(frozen=True)
class FieldConflict:
    """Conflicting concurrent edits to the same object field (COL01-AC2)."""

    conflict_key: str
    path: str
    entity_id: str
    kind: str
    field_path: str
    base_value: Any
    local_value: Any
    remote_value: Any

    def to_dict(self) -> Record:
        return {
            "conflict_key": self.conflict_key,
            "path": self.path,
            "entity_id": self.entity_id,
            "kind": self.kind,
            "field_path": self.field_path,
            "base_value": _norm(self.base_value),
            "local_value": _norm(self.local_value),
            "remote_value": _norm(self.remote_value),
        }


@dataclass(frozen=True)
class ReferenceConflict:
    """Delete or rename breaking a reference held by the opposite branch (COL01-AC3)."""

    conflict_key: str
    deleted_entity_id: str
    deleted_by: str  # "local" | "disk"
    referencing_entity_id: str
    referencing_file: str
    reference_path: str
    message: str
    renamed_to: str | None = None

    def to_dict(self) -> Record:
        return {
            "conflict_key": self.conflict_key,
            "deleted_entity_id": self.deleted_entity_id,
            "deleted_by": self.deleted_by,
            "renamed_to": self.renamed_to,
            "referencing_entity_id": self.referencing_entity_id,
            "referencing_file": self.referencing_file,
            "reference_path": self.reference_path,
            "message": self.message,
        }


@dataclass(frozen=True)
class AutoMergedObject:
    """Summary of an entity automatically merged without conflict (COL01-AC1)."""

    path: str
    entity_id: str
    kind: str
    action: str  # "merged" | "added_local" | "added_disk" | "deleted_local" | "deleted_disk"
    fields_from_local: tuple[str, ...] = ()
    fields_from_disk: tuple[str, ...] = ()

    def to_dict(self) -> Record:
        return {
            "path": self.path,
            "entity_id": self.entity_id,
            "kind": self.kind,
            "action": self.action,
            "fields_from_local": list(self.fields_from_local),
            "fields_from_disk": list(self.fields_from_disk),
        }


@dataclass
class SemanticMergeResult:
    """Full object-level three-way merge result for Studio review and apply."""

    merged: Sources
    file_conflicts: list[str] = field(default_factory=list)
    field_conflicts: list[FieldConflict] = field(default_factory=list)
    reference_conflicts: list[ReferenceConflict] = field(default_factory=list)
    auto_merged: list[AutoMergedObject] = field(default_factory=list)
    affected_views: list[str] = field(default_factory=list)

    @property
    def conflict_files(self) -> list[str]:
        files = set(self.file_conflicts)
        files.update(fc.path for fc in self.field_conflicts)
        files.update(rc.referencing_file for rc in self.reference_conflicts)
        return sorted(files)

    @property
    def has_conflicts(self) -> bool:
        return bool(self.file_conflicts or self.field_conflicts or self.reference_conflicts)


def _edits(base: list[str], other: list[str]) -> list[Edit]:
    return [
        (start, end, other[first:last])
        for kind, start, end, first, last in SequenceMatcher(
            None, base, other, autojunk=False
        ).get_opcodes()
        if kind != "equal"
    ]


def _overlap(a: Edit, b: Edit) -> bool:
    i, j, _ = a
    k, m, _ = b
    if i == j:
        return k <= i <= m
    if k == m:
        return i <= k <= j
    return max(i, k) < min(j, m)


def _merge_file_lines(base: str, local: str, disk: str) -> str | None:
    lines = base.splitlines(keepends=True)
    left = _edits(lines, local.splitlines(keepends=True))
    right = _edits(lines, disk.splitlines(keepends=True))
    if any(a != b and _overlap(a, b) for a in left for b in right):
        return None
    edits = left + [edit for edit in right if edit not in left]
    for start, end, replacement in sorted(edits, key=lambda e: e[:2], reverse=True):
        lines[start:end] = replacement
    return "".join(lines)


def _subitem_key(items: list[Any]) -> str | None:
    if not items or not all(isinstance(x, dict) for x in items):
        return None
    for candidate in _SUBITEM_ID_KEYS:
        vals = [x.get(candidate) for x in items]
        if all(isinstance(v, str) and v for v in vals) and len(set(vals)) == len(vals):
            return candidate
    return None


def _resolve_field_choice(
    conflict_key: str,
    local_val: Any,
    disk_val: Any,
    field_resolutions: dict[str, Any],
) -> tuple[bool, Any]:
    if conflict_key not in field_resolutions:
        return False, None
    choice = field_resolutions[conflict_key]
    if isinstance(choice, dict) and "value" in choice:
        return True, copy.deepcopy(choice["value"])
    if isinstance(choice, str) and choice in {"local", "studio"}:
        return True, copy.deepcopy(local_val)
    if isinstance(choice, str) and choice in {"disk", "remote"}:
        return True, copy.deepcopy(disk_val)
    raise ValueError(f"Invalid field resolution for '{conflict_key}': {choice!r}")


_MISSING = object()


def _merge_mapping_fields(
    *,
    path: str,
    entity_id: str,
    kind: str,
    prefix: str,
    base_map: dict[str, Any],
    local_map: dict[str, Any],
    disk_map: dict[str, Any],
    field_resolutions: dict[str, Any],
    field_conflicts: list[FieldConflict],
    fields_from_local: list[str],
    fields_from_disk: list[str],
) -> dict[str, Any]:
    """Three-way field-level merge of two dictionaries against a common base."""
    # Start from disk_map copy to preserve untouched disk ordering/formatting
    result: dict[str, Any] = copy.deepcopy(disk_map)
    all_keys = list(dict.fromkeys([*disk_map.keys(), *base_map.keys(), *local_map.keys()]))

    for key in all_keys:
        b_val = base_map.get(key, _MISSING)
        l_val = local_map.get(key, _MISSING)
        d_val = disk_map.get(key, _MISSING)
        field_path = f"{prefix}.{key}" if prefix else str(key)

        if _same_sentinel(l_val, d_val):
            continue
        if _same_sentinel(l_val, b_val):
            # Only disk changed -> already in result
            fields_from_disk.append(field_path)
            continue
        if _same_sentinel(d_val, b_val):
            # Only local changed -> apply local change
            fields_from_local.append(field_path)
            if l_val is _MISSING:
                result.pop(key, None)
            else:
                result[key] = copy.deepcopy(l_val)
            continue

        # Both local and disk changed this field to different values.
        # Recurse on nested dicts.
        if (
            isinstance(b_val, dict)
            and isinstance(l_val, dict)
            and isinstance(d_val, dict)
        ):
            result[key] = _merge_mapping_fields(
                path=path,
                entity_id=entity_id,
                kind=kind,
                prefix=field_path,
                base_map=b_val,
                local_map=l_val,
                disk_map=d_val,
                field_resolutions=field_resolutions,
                field_conflicts=field_conflicts,
                fields_from_local=fields_from_local,
                fields_from_disk=fields_from_disk,
            )
            continue

        # Merge lists of uniquely-keyed dicts by sub-item key (e.g. bus_interfaces, channels).
        if (
            isinstance(b_val, list)
            and isinstance(l_val, list)
            and isinstance(d_val, list)
        ):
            sub_key = _subitem_key([*b_val, *l_val, *d_val])
            if sub_key is not None:
                merged_sub, ok = _merge_keyed_sublist(
                    path=path,
                    entity_id=entity_id,
                    kind=kind,
                    prefix=field_path,
                    sub_key=sub_key,
                    base_list=b_val,
                    local_list=l_val,
                    disk_list=d_val,
                    field_resolutions=field_resolutions,
                    field_conflicts=field_conflicts,
                    fields_from_local=fields_from_local,
                    fields_from_disk=fields_from_disk,
                )
                if ok:
                    result[key] = merged_sub
                    continue

        conflict_key = f"{path}::{entity_id}::{field_path}"
        resolved, chosen = _resolve_field_choice(
            conflict_key,
            None if l_val is _MISSING else l_val,
            None if d_val is _MISSING else d_val,
            field_resolutions,
        )
        if resolved:
            if chosen is None and (l_val is _MISSING or d_val is _MISSING):
                result.pop(key, None)
            else:
                result[key] = chosen
        else:
            field_conflicts.append(
                FieldConflict(
                    conflict_key=conflict_key,
                    path=path,
                    entity_id=entity_id,
                    kind=kind,
                    field_path=field_path,
                    base_value=None if b_val is _MISSING else b_val,
                    local_value=None if l_val is _MISSING else l_val,
                    remote_value=None if d_val is _MISSING else d_val,
                )
            )
    return result


def _same_sentinel(a: Any, b: Any) -> bool:
    if a is _MISSING and b is _MISSING:
        return True
    if a is _MISSING or b is _MISSING:
        return False
    return _eq(a, b)


def _merge_keyed_sublist(
    *,
    path: str,
    entity_id: str,
    kind: str,
    prefix: str,
    sub_key: str,
    base_list: list[dict[str, Any]],
    local_list: list[dict[str, Any]],
    disk_list: list[dict[str, Any]],
    field_resolutions: dict[str, Any],
    field_conflicts: list[FieldConflict],
    fields_from_local: list[str],
    fields_from_disk: list[str],
) -> tuple[list[dict[str, Any]], bool]:
    b_map = {str(item[sub_key]): item for item in base_list}
    l_map = {str(item[sub_key]): item for item in local_list}
    d_map = {str(item[sub_key]): item for item in disk_list}
    order = list(dict.fromkeys([*d_map.keys(), *l_map.keys()]))
    out: list[dict[str, Any]] = []
    for k in order:
        b_item = b_map.get(k)
        l_item = l_map.get(k)
        d_item = d_map.get(k)
        sub_path = f"{prefix}.{k}"
        if b_item is None:
            if l_item is not None and d_item is None:
                fields_from_local.append(sub_path)
                out.append(copy.deepcopy(l_item))
            elif d_item is not None and l_item is None:
                fields_from_disk.append(sub_path)
                out.append(copy.deepcopy(d_item))
            elif l_item is not None and d_item is not None:
                if _eq(l_item, d_item):
                    out.append(copy.deepcopy(d_item))
                else:
                    out.append(
                        _merge_mapping_fields(
                            path=path,
                            entity_id=entity_id,
                            kind=kind,
                            prefix=sub_path,
                            base_map={},
                            local_map=l_item,
                            disk_map=d_item,
                            field_resolutions=field_resolutions,
                            field_conflicts=field_conflicts,
                            fields_from_local=fields_from_local,
                            fields_from_disk=fields_from_disk,
                        )
                    )
        else:
            if l_item is None and d_item is None:
                continue
            if l_item is None and d_item is not None:
                if _eq(b_item, d_item):
                    fields_from_local.append(sub_path)
                    continue
                conflict_key = f"{path}::{entity_id}::{sub_path}"
                resolved, chosen = _resolve_field_choice(
                    conflict_key, None, d_item, field_resolutions
                )
                if resolved:
                    if isinstance(chosen, dict):
                        out.append(chosen)
                else:
                    field_conflicts.append(
                        FieldConflict(
                            conflict_key=conflict_key,
                            path=path,
                            entity_id=entity_id,
                            kind=kind,
                            field_path=sub_path,
                            base_value=b_item,
                            local_value=None,
                            remote_value=d_item,
                        )
                    )
                    out.append(copy.deepcopy(d_item))
            elif d_item is None and l_item is not None:
                if _eq(b_item, l_item):
                    fields_from_disk.append(sub_path)
                    continue
                conflict_key = f"{path}::{entity_id}::{sub_path}"
                resolved, chosen = _resolve_field_choice(
                    conflict_key, l_item, None, field_resolutions
                )
                if resolved:
                    if isinstance(chosen, dict):
                        out.append(chosen)
                else:
                    field_conflicts.append(
                        FieldConflict(
                            conflict_key=conflict_key,
                            path=path,
                            entity_id=entity_id,
                            kind=kind,
                            field_path=sub_path,
                            base_value=b_item,
                            local_value=l_item,
                            remote_value=None,
                        )
                    )
                    out.append(copy.deepcopy(l_item))
            elif l_item is not None and d_item is not None:
                if _eq(l_item, d_item):
                    out.append(copy.deepcopy(d_item))
                elif _eq(l_item, b_item):
                    fields_from_disk.append(sub_path)
                    out.append(copy.deepcopy(d_item))
                elif _eq(d_item, b_item):
                    fields_from_local.append(sub_path)
                    out.append(copy.deepcopy(l_item))
                else:
                    out.append(
                        _merge_mapping_fields(
                            path=path,
                            entity_id=entity_id,
                            kind=kind,
                            prefix=sub_path,
                            base_map=b_item,
                            local_map=l_item,
                            disk_map=d_item,
                            field_resolutions=field_resolutions,
                            field_conflicts=field_conflicts,
                            fields_from_local=fields_from_local,
                            fields_from_disk=fields_from_disk,
                        )
                    )
    return out, True


def _merge_yaml_document(
    *,
    path: str,
    base_text: str,
    local_text: str,
    disk_text: str,
    field_resolutions: dict[str, Any],
    field_conflicts: list[FieldConflict],
    auto_merged: list[AutoMergedObject],
    affected_views: set[str],
) -> str | None:
    """Semantically three-way merge a single YAML document by stable entity ID and field."""
    try:
        base_doc = parse(base_text)
        local_doc = parse(local_text)
        disk_doc = parse(disk_text)
    except Exception:
        return None

    if path == "arction.yaml":
        from_local: list[str] = []
        from_disk: list[str] = []
        merged_cfg = _merge_mapping_fields(
            path=path,
            entity_id="@project",
            kind="project",
            prefix="",
            base_map=dict(base_doc),
            local_map=dict(local_doc),
            disk_map=dict(disk_doc),
            field_resolutions=field_resolutions,
            field_conflicts=field_conflicts,
            fields_from_local=from_local,
            fields_from_disk=from_disk,
        )
        if from_local or from_disk:
            affected_views.add("Overview")
            auto_merged.append(
                AutoMergedObject(
                    path=path,
                    entity_id="@project",
                    kind="project",
                    action="merged",
                    fields_from_local=tuple(sorted(set(from_local))),
                    fields_from_disk=tuple(sorted(set(from_disk))),
                )
            )
        out_doc = merge(copy.deepcopy(disk_doc), merged_cfg)
        return render_if_changed(out_doc, disk_text)

    # Layer file: merge each collection by entity identity.
    all_collections = list(
        dict.fromkeys([*disk_doc.keys(), *base_doc.keys(), *local_doc.keys()])
    )
    merged_doc = copy.deepcopy(disk_doc)

    for col_key in all_collections:
        b_col = base_doc.get(col_key)
        l_col = local_doc.get(col_key)
        d_col = disk_doc.get(col_key)
        if col_key not in LAYERS:
            if _eq(l_col, d_col):
                continue
            if _eq(l_col, b_col):
                continue
            if _eq(d_col, b_col):
                if col_key in local_doc:
                    merged_doc[col_key] = copy.deepcopy(l_col)
                else:
                    merged_doc.pop(col_key, None)
                continue
            return None

        b_items = b_col if isinstance(b_col, list) else []
        l_items = l_col if isinstance(l_col, list) else []
        d_items = d_col if isinstance(d_col, list) else []

        # Require every dict item in the collection to have a unique stable identity.
        def _index_items(items: list[Any]) -> dict[str, Record] | None:
            indexed: dict[str, Record] = {}
            for item in items:
                if not isinstance(item, dict):
                    return None
                eid = identity(item)
                if not eid or eid in indexed:
                    return None
                indexed[eid] = item
            return indexed

        b_map = _index_items(b_items)
        l_map = _index_items(l_items)
        d_map = _index_items(d_items)
        if b_map is None or l_map is None or d_map is None:
            return None

        order = list(dict.fromkeys([*d_map.keys(), *l_map.keys()]))
        merged_list: list[Any] = []
        disk_seq_copy = merged_doc.get(col_key)
        disk_nodes_by_id = {
            identity(item): item
            for item in (disk_seq_copy if isinstance(disk_seq_copy, list) else [])
            if isinstance(item, dict) and identity(item)
        }

        for eid in order:
            b_obj = b_map.get(eid)
            l_obj = l_map.get(eid)
            d_obj = d_map.get(eid)

            if b_obj is None:
                # Newly added entity
                if l_obj is not None and d_obj is None:
                    affected_views.add(_view_for_kind(col_key, path))
                    auto_merged.append(
                        AutoMergedObject(
                            path=path,
                            entity_id=eid,
                            kind=col_key,
                            action="added_local",
                        )
                    )
                    merged_list.append(canonicalize_record(copy.deepcopy(l_obj)))
                elif d_obj is not None and l_obj is None:
                    affected_views.add(_view_for_kind(col_key, path))
                    auto_merged.append(
                        AutoMergedObject(
                            path=path,
                            entity_id=eid,
                            kind=col_key,
                            action="added_disk",
                        )
                    )
                    merged_list.append(disk_nodes_by_id.get(eid, copy.deepcopy(d_obj)))
                elif l_obj is not None and d_obj is not None:
                    if _eq(l_obj, d_obj):
                        merged_list.append(disk_nodes_by_id.get(eid, copy.deepcopy(d_obj)))
                    else:
                        fl: list[str] = []
                        fd: list[str] = []
                        merged_item = _merge_mapping_fields(
                            path=path,
                            entity_id=eid,
                            kind=col_key,
                            prefix="",
                            base_map={},
                            local_map=dict(l_obj),
                            disk_map=dict(d_obj),
                            field_resolutions=field_resolutions,
                            field_conflicts=field_conflicts,
                            fields_from_local=fl,
                            fields_from_disk=fd,
                        )
                        affected_views.add(_view_for_kind(col_key, path))
                        auto_merged.append(
                            AutoMergedObject(
                                path=path,
                                entity_id=eid,
                                kind=col_key,
                                action="merged",
                                fields_from_local=tuple(sorted(set(fl))),
                                fields_from_disk=tuple(sorted(set(fd))),
                            )
                        )
                        merged_list.append(merge(disk_nodes_by_id.get(eid), merged_item))
            else:
                if l_obj is None and d_obj is None:
                    continue
                if l_obj is None and d_obj is not None:
                    if _eq(b_obj, d_obj):
                        affected_views.add(_view_for_kind(col_key, path))
                        auto_merged.append(
                            AutoMergedObject(
                                path=path,
                                entity_id=eid,
                                kind=col_key,
                                action="deleted_local",
                            )
                        )
                        continue
                    conflict_key = f"{path}::{eid}::__entity__"
                    resolved, chosen = _resolve_field_choice(
                        conflict_key, None, d_obj, field_resolutions
                    )
                    if resolved:
                        if isinstance(chosen, dict):
                            merged_list.append(merge(disk_nodes_by_id.get(eid), chosen))
                    else:
                        field_conflicts.append(
                            FieldConflict(
                                conflict_key=conflict_key,
                                path=path,
                                entity_id=eid,
                                kind=col_key,
                                field_path="__entity__",
                                base_value=b_obj,
                                local_value=None,
                                remote_value=d_obj,
                            )
                        )
                        merged_list.append(disk_nodes_by_id.get(eid, copy.deepcopy(d_obj)))
                elif d_obj is None and l_obj is not None:
                    if _eq(b_obj, l_obj):
                        affected_views.add(_view_for_kind(col_key, path))
                        auto_merged.append(
                            AutoMergedObject(
                                path=path,
                                entity_id=eid,
                                kind=col_key,
                                action="deleted_disk",
                            )
                        )
                        continue
                    conflict_key = f"{path}::{eid}::__entity__"
                    resolved, chosen = _resolve_field_choice(
                        conflict_key, l_obj, None, field_resolutions
                    )
                    if resolved:
                        if isinstance(chosen, dict):
                            merged_list.append(canonicalize_record(chosen))
                    else:
                        field_conflicts.append(
                            FieldConflict(
                                conflict_key=conflict_key,
                                path=path,
                                entity_id=eid,
                                kind=col_key,
                                field_path="__entity__",
                                base_value=b_obj,
                                local_value=l_obj,
                                remote_value=None,
                            )
                        )
                        merged_list.append(canonicalize_record(copy.deepcopy(l_obj)))
                elif l_obj is not None and d_obj is not None:
                    if _eq(l_obj, d_obj):
                        merged_list.append(disk_nodes_by_id.get(eid, copy.deepcopy(d_obj)))
                    elif _eq(l_obj, b_obj):
                        affected_views.add(_view_for_kind(col_key, path))
                        merged_list.append(disk_nodes_by_id.get(eid, copy.deepcopy(d_obj)))
                    elif _eq(d_obj, b_obj):
                        affected_views.add(_view_for_kind(col_key, path))
                        fl_only = sorted(
                            k
                            for k in (set(l_obj) | set(b_obj))
                            if not _eq(l_obj.get(k), b_obj.get(k))
                        )
                        auto_merged.append(
                            AutoMergedObject(
                                path=path,
                                entity_id=eid,
                                kind=col_key,
                                action="merged",
                                fields_from_local=tuple(fl_only),
                                fields_from_disk=(),
                            )
                        )
                        merged_list.append(merge(disk_nodes_by_id.get(eid), dict(l_obj)))
                    else:
                        fl = []
                        fd = []
                        merged_item = _merge_mapping_fields(
                            path=path,
                            entity_id=eid,
                            kind=col_key,
                            prefix="",
                            base_map=dict(b_obj),
                            local_map=dict(l_obj),
                            disk_map=dict(d_obj),
                            field_resolutions=field_resolutions,
                            field_conflicts=field_conflicts,
                            fields_from_local=fl,
                            fields_from_disk=fd,
                        )
                        affected_views.add(_view_for_kind(col_key, path))
                        if fl or fd:
                            auto_merged.append(
                                AutoMergedObject(
                                    path=path,
                                    entity_id=eid,
                                    kind=col_key,
                                    action="merged",
                                    fields_from_local=tuple(sorted(set(fl))),
                                    fields_from_disk=tuple(sorted(set(fd))),
                                )
                            )
                        merged_list.append(merge(disk_nodes_by_id.get(eid), merged_item))

        if merged_list or col_key in disk_doc or col_key in local_doc:
            seq = CommentedSeq()
            for item in merged_list:
                seq.append(item)
            merged_doc[col_key] = seq

    if documents_equal(disk_doc, merged_doc):
        return disk_text
    if documents_equal(local_doc, merged_doc):
        return local_text
    return render(merged_doc, disk_text or local_text or base_text)


def _extract_entities_by_id(sources: Sources) -> dict[str, Record]:
    docs: dict[str, Record] = {}
    for name, text in sources.items():
        try:
            docs[name] = parse(text)
        except Exception:
            continue
    if "arction.yaml" not in docs:
        docs["arction.yaml"] = CommentedMap()
    rows = entities(docs)
    result: dict[str, Record] = {}
    for row in rows:
        eid = row.get("id")
        if isinstance(eid, str) and eid and not eid.startswith("@"):
            result[eid] = row
        # Include nested fuse channels / connectors / wires so references to them are tracked
        data = row.get("data")
        if isinstance(data, dict):
            for nested_key in ("channels", "connectors", "wires", "splices", "inline_connectors"):
                nested_list = data.get(nested_key)
                if isinstance(nested_list, list):
                    for child in nested_list:
                        if isinstance(child, dict):
                            cid = identity(child)
                            if cid:
                                result[cid] = {
                                    "id": cid,
                                    "kind": nested_key,
                                    "file": row["file"],
                                    "data": child,
                                }
    return result


def _collect_references_in_entity(row: Record) -> list[tuple[str, str]]:
    """Return `(field_path, referenced_entity_id)` pairs inside a single entity record."""
    refs: list[tuple[str, str]] = []

    def _extract_id(key: str, val: str) -> str | None:
        if key in {"from", "to", "from_port", "to_port"} and ".in." in val:
            return val.split(".in.", 1)[0]
        if key in {"from", "to", "from_port", "to_port"} and ".out." in val:
            return val.split(".out.", 1)[0]
        if key in {"in_state", "transition_from", "transition_to"} and "::" in val:
            return val.split("::", 1)[0]
        if key.endswith(("_ref", "_refs")) or key in REFERENCE_FIELDS or key == "paths":
            if ".in." in val:
                return val.split(".in.", 1)[0]
            if ".out." in val:
                return val.split(".out.", 1)[0]
            if "::" in val:
                return val.split("::", 1)[0]
            return val
        return None

    def _walk(node: Any, path: str, field_name: str) -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                ks = str(k)
                sub_path = f"{path}.{ks}" if path else ks
                if field_name == "controller_names" and isinstance(ks, str):
                    refs.append((sub_path, ks))
                _walk(v, sub_path, ks)
        elif isinstance(node, list):
            for idx, item in enumerate(node):
                _walk(item, f"{path}[{idx}]", field_name)
        elif isinstance(node, str) and node:
            target = _extract_id(field_name, node)
            if target:
                refs.append((path, target))

    _walk(row.get("data", {}), "", "")
    return refs


def _detect_rename(
    deleted_id: str,
    deleted_row: Record,
    side_added: dict[str, Record],
) -> str | None:
    """Heuristically detect when a deleted ID was renamed to a new ID in the same kind."""
    del_data = {
        k: v
        for k, v in dict(deleted_row.get("data", {})).items()
        if k not in {"id", "failure_mode_id"}
    }
    for added_id, added_row in sorted(side_added.items()):
        if added_row.get("kind") != deleted_row.get("kind"):
            continue
        add_data = {
            k: v
            for k, v in dict(added_row.get("data", {})).items()
            if k not in {"id", "failure_mode_id"}
        }
        if del_data and _eq(del_data, add_data):
            return added_id
        if (
            del_data.get("name")
            and del_data.get("name") == add_data.get("name")
            and added_row.get("file") == deleted_row.get("file")
        ):
            return added_id
    return None


def _restore_entity_into_sources(sources: Sources, entity_row: Record) -> Sources:
    """Restore a deleted entity record back into its original file/collection."""
    out = dict(sources)
    file_name = str(entity_row["file"])
    kind = str(entity_row["kind"])
    data = canonicalize_record(copy.deepcopy(entity_row["data"]))
    raw_text = out.get(file_name, "")
    doc = parse(raw_text) if raw_text else CommentedMap()
    seq = doc.get(kind)
    if not isinstance(seq, list):
        seq = CommentedSeq()
        doc[kind] = seq
    eid = identity(data)
    if not any(isinstance(item, dict) and identity(item) == eid for item in seq):
        seq.append(data)
    out[file_name] = render(doc, raw_text)
    return out


def _repoint_reference_in_sources(sources: Sources, old_id: str, new_id: str) -> Sources:
    """Repoint references from `old_id` to `new_id` across merged sources."""
    from arction.editor.references import references as rewrite_refs

    out = dict(sources)
    docs = {name: parse(text) for name, text in out.items()}
    rows = entities(docs)
    changed_entries = rewrite_refs(rows, old_id, new_id)
    changed_files = {str(entry["file"]) for entry in changed_entries}
    for fname in changed_files:
        out[fname] = render_if_changed(docs[fname], out[fname])
    return out


def semantic_merge_sources(
    base: Sources,
    local: Sources,
    disk: Sources,
    *,
    field_resolutions: dict[str, Any] | None = None,
    file_resolutions: dict[str, Any] | None = None,
    reference_resolutions: dict[str, Any] | None = None,
) -> SemanticMergeResult:
    """Perform object-ID and field-level three-way merge with reference checks (ADR 0050)."""
    f_res = dict(field_resolutions or {})
    file_res = dict(file_resolutions or {})
    ref_res = dict(reference_resolutions or {})

    merged = dict(disk)
    file_conflicts: list[str] = []
    field_conflicts: list[FieldConflict] = []
    auto_merged: list[AutoMergedObject] = []
    affected_views: set[str] = set()

    changed_paths = sorted(set(differences(base, local)) | set(differences(base, disk)))
    for path in changed_paths:
        original, studio, external = base.get(path), local.get(path), disk.get(path)
        if external == studio:
            continue
        if original == external:
            # Only local changed this file.
            if studio is None:
                merged.pop(path, None)
            else:
                merged[path] = studio
            affected_views.add(_view_for_kind("", path))
            continue
        if original == studio:
            # Only disk changed this file -> already in merged.
            affected_views.add(_view_for_kind("", path))
            continue

        # Both sides modified/added/deleted this file differently.
        if path in file_res:
            choice = file_res[path]
            if choice in {"studio", "local"}:
                if studio is None:
                    merged.pop(path, None)
                else:
                    merged[path] = studio
            elif choice in {"disk", "remote"}:
                if external is None:
                    merged.pop(path, None)
                else:
                    merged[path] = external
            elif isinstance(choice, dict) and isinstance(choice.get("text"), str):
                merged[path] = choice["text"]
            else:
                raise ValueError(f"Invalid conflict resolution for {path}")
            affected_views.add(_view_for_kind("", path))
            continue

        if original is not None and studio is not None and external is not None:
            sem_text = _merge_yaml_document(
                path=path,
                base_text=original,
                local_text=studio,
                disk_text=external,
                field_resolutions=f_res,
                field_conflicts=field_conflicts,
                auto_merged=auto_merged,
                affected_views=affected_views,
            )
            if sem_text is not None:
                merged[path] = sem_text
                continue
            line_text = _merge_file_lines(original, studio, external)
            if line_text is not None:
                merged[path] = line_text
                affected_views.add(_view_for_kind("", path))
                continue
            file_conflicts.append(path)
        elif original is None and studio is not None and external is not None:
            sem_text = _merge_yaml_document(
                path=path,
                base_text="",
                local_text=studio,
                disk_text=external,
                field_resolutions=f_res,
                field_conflicts=field_conflicts,
                auto_merged=auto_merged,
                affected_views=affected_views,
            )
            if sem_text is not None:
                merged[path] = sem_text
            else:
                file_conflicts.append(path)
        else:
            file_conflicts.append(path)

    # Cross-file delete / rename reference integrity check (COL01-AC3).
    base_entities = _extract_entities_by_id(base)
    local_entities = _extract_entities_by_id(local)
    disk_entities = _extract_entities_by_id(disk)
    merged_entities = _extract_entities_by_id(merged)

    deleted_by_local = {
        eid: base_entities[eid]
        for eid in base_entities
        if eid not in local_entities and eid not in merged_entities
    }
    deleted_by_disk = {
        eid: base_entities[eid]
        for eid in base_entities
        if eid not in disk_entities and eid not in merged_entities
    }
    added_by_local = {
        eid: local_entities[eid] for eid in local_entities if eid not in base_entities
    }
    added_by_disk = {eid: disk_entities[eid] for eid in disk_entities if eid not in base_entities}

    deleted_all: dict[str, tuple[str, Record, str | None]] = {}
    for eid, row in deleted_by_local.items():
        deleted_all[eid] = ("local", row, _detect_rename(eid, row, added_by_local))
    for eid, row in deleted_by_disk.items():
        if eid not in deleted_all:
            deleted_all[eid] = ("disk", row, _detect_rename(eid, row, added_by_disk))

    reference_conflicts: list[ReferenceConflict] = []
    if deleted_all:
        seen_ref_keys: set[str] = set()
        for owner_id, owner_row in sorted(merged_entities.items()):
            for ref_path, target_id in _collect_references_in_entity(owner_row):
                if target_id not in deleted_all:
                    continue
                deleted_by, deleted_row, renamed_to = deleted_all[target_id]
                conflict_key = f"ref::{target_id}::{owner_id}"
                if conflict_key in seen_ref_keys:
                    continue
                seen_ref_keys.add(conflict_key)
                if conflict_key in ref_res:
                    action = ref_res[conflict_key]
                    if action == "restore_entity":
                        if deleted_row.get("kind") in LAYERS:
                            merged = _restore_entity_into_sources(merged, deleted_row)
                            merged_entities = _extract_entities_by_id(merged)
                    elif action == "repoint" and renamed_to:
                        merged = _repoint_reference_in_sources(merged, target_id, renamed_to)
                        merged_entities = _extract_entities_by_id(merged)
                    elif action == "keep_deletion":
                        pass
                    else:
                        raise ValueError(
                            f"Invalid reference conflict resolution for '{conflict_key}': "
                            f"{action!r}"
                        )
                    continue
                rename_note = f" (possibly renamed to '{renamed_to}')" if renamed_to else ""
                reference_conflicts.append(
                    ReferenceConflict(
                        conflict_key=conflict_key,
                        deleted_entity_id=target_id,
                        deleted_by=deleted_by,
                        renamed_to=renamed_to,
                        referencing_entity_id=owner_id,
                        referencing_file=str(owner_row["file"]),
                        reference_path=ref_path,
                        message=(
                            f"'{target_id}' was deleted/renamed on {deleted_by}{rename_note} "
                            f"but is still referenced by '{owner_id}' at {ref_path}."
                        ),
                    )
                )
                affected_views.add(
                    _view_for_kind(str(owner_row.get("kind", "")), str(owner_row["file"]))
                )

    return SemanticMergeResult(
        merged=merged,
        file_conflicts=sorted(set(file_conflicts)),
        field_conflicts=field_conflicts,
        reference_conflicts=reference_conflicts,
        auto_merged=auto_merged,
        affected_views=sorted(affected_views),
    )


def merge_sources(base: Sources, local: Sources, disk: Sources) -> tuple[Sources, list[str]]:
    """Backward-compatible wrapper returning `(merged_sources, conflicting_file_paths)`."""
    result = semantic_merge_sources(base, local, disk)
    return result.merged, result.conflict_files
