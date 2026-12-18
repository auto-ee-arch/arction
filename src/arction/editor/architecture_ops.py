"""Arction 0.7 architecture RPC handlers (ADR 0042: ARC01, ARC02, ARC03).

Mutating handlers plan full-replacement ``project.batch`` rows and commit them in one call so
each operation is a single undo step. Every check runs before the batch is submitted; preview
handlers never change the session. Read-only analysis handlers never call ``project.batch``.
"""

from __future__ import annotations

import re
import weakref
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from pydantic import ValidationError

from arction.analysis.related_objects import related_objects
from arction.analysis.requirement_governance import (
    GOVERNED_FIELDS,
    analyze_requirement_governance,
    ancestors_cycle,
    changed_governed_fields,
    descendants,
    merge_suspect_reason,
    requirement_content_hash,
    unique_strings,
)
from arction.analysis.traceability import build_end_to_end_trace
from arction.editor.documents import Record
from arction.editor.port_wiring import (
    affected_ids,
    connect_ports_apply,
    connect_ports_preview,
    plain,
    preview_changes,
    project_schema,
    rows_of,
    supports_schema_1_4,
    validate_connection,
    validation_message,
)
from arction.schema.requirements import SCHEMA_1_4_REQUIREMENT_FIELDS, RequirementStub

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
    from arction.editor.session import ProjectSession

Handler = Callable[["ProjectSession", Record], Record]

_UPGRADE_HINT = "Use Upgrade schema to migrate this project to Schema 1.4."
_SLUG_RE = re.compile(r"[^a-z0-9]+")
_CHILD_SLUG_MAX = 40


# --------------------------------------------------------------------------------------
# Shared helpers
# --------------------------------------------------------------------------------------


def _str_list(value: object, label: str) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise ValueError(f"{label} must be a list of IDs.")
    return unique_strings(value)


def _parent_map(reqs: dict[str, Record]) -> dict[str, str | None]:
    out: dict[str, str | None] = {}
    for rid, row in reqs.items():
        parent = row["data"].get("parent_ref")
        out[rid] = parent if isinstance(parent, str) and parent else None
    return out


def _validate_requirement(data: Record, *, schema_1_4: bool) -> str | None:
    if not schema_1_4:
        present = [k for k in SCHEMA_1_4_REQUIREMENT_FIELDS if k in data]
        if present:
            return (
                f"Requirement field(s) {', '.join(present)} require Schema 1.4. {_UPGRADE_HINT}"
            )
    try:
        RequirementStub.model_validate(data)
    except ValidationError as exc:
        return f"Invalid requirement '{data.get('id')}': {validation_message(exc)}"
    return None


def _req_row(reqs: dict[str, Record], rid: str, data: Record) -> Record:
    row = reqs[rid]
    return {"id": rid, "kind": row["kind"], "file": row["file"], "data": data}


def _finish_preview(session: ProjectSession, rows: list[Record], report: Record) -> Record:
    diff, changes = preview_changes(session, rows) if report["valid"] else ("", [])
    return {**report, "changes": changes, "diff": diff, "affected_ids": affected_ids(rows)}


def _apply(session: ProjectSession, rows: list[Record], report: Record) -> Record:
    session._require_writable()
    if report["errors"]:
        raise ValueError(str(report["errors"][0]))
    if rows:
        state = session.call("project.batch", {"version": session.version, "rows": rows})
    else:
        state = session.state()
    return {**report, "affected_ids": affected_ids(rows), "applied": bool(rows), "state": state}


def _suspect_rows(
    reqs: dict[str, Record],
    targets: list[str],
    reason_for: Callable[[str], str],
    pending: dict[str, Record],
) -> list[Record]:
    """Mark targets suspect (merging reasons) and report each marked requirement."""
    marked: list[Record] = []
    for rid in targets:
        data = pending.get(rid) or plain(reqs[rid]["data"])
        reason = merge_suspect_reason(data.get("suspect_reason"), reason_for(rid))
        already = bool(data.get("suspect_review"))
        if already and data.get("suspect_reason") == reason:
            marked.append({"id": rid, "reason": reason, "already_suspect": True, "changed": False})
            continue
        data["suspect_review"] = True
        data["suspect_reason"] = reason
        pending[rid] = data
        marked.append({"id": rid, "reason": reason, "already_suspect": already, "changed": True})
    return marked


# --------------------------------------------------------------------------------------
# ARC01: batch child creation with function pairing
# --------------------------------------------------------------------------------------


def child_requirement_id(parent_id: str, title: str, used: set[str]) -> str:
    """Deterministic, collision-free child ID following the parent's ID style.

    ``REQ-ABC`` style parents get numbered children ``REQ-ABC-1``, ``REQ-ABC-2`` ...;
    ``req:abc`` style parents get dotted title slugs ``req:abc.session_control`` (slug
    truncated to 40 characters, numbered when the title has no ASCII letters or digits),
    with ``_2``, ``_3`` ... suffixes on collision.
    """
    if parent_id.startswith("REQ-"):
        n = 1
        while f"{parent_id}-{n}" in used:
            n += 1
        candidate = f"{parent_id}-{n}"
    else:
        stem = _SLUG_RE.sub("_", title.lower()).strip("_")[:_CHILD_SLUG_MAX].rstrip("_")
        if not stem:
            n = 1
            while f"{parent_id}.{n}" in used:
                n += 1
            stem = str(n)
        base = f"{parent_id}.{stem}"
        candidate, n = base, 2
        while candidate in used:
            candidate = f"{base}_{n}"
            n += 1
    used.add(candidate)
    return candidate


def _plan_batch_children(
    session: ProjectSession, params: Record
) -> tuple[list[Record], Record]:
    errors: list[str] = []
    warnings: list[str] = []
    schema_1_4 = supports_schema_1_4(session)
    reqs = rows_of(session, "requirements")
    fns = rows_of(session, "functions")
    parent_id = params.get("parent_id")
    children = params.get("children")
    report: Record = {
        "valid": False, "errors": errors, "warnings": warnings, "parent_id": parent_id,
        "children": [], "function_updates": [],
    }
    if not isinstance(parent_id, str) or parent_id not in reqs:
        errors.append(f"Select an existing parent requirement in place of '{parent_id}'.")
        return [], report
    if not isinstance(children, list) or not children:
        errors.append("Add at least one child requirement.")
        return [], report
    parent_of = _parent_map(reqs)
    cycle = ancestors_cycle(parent_of, parent_id)
    if cycle is not None:
        errors.append(
            f"Parent requirement {parent_id} is on a circular hierarchy: "
            + " -> ".join(cycle) + ". Break the cycle first."
        )
        return [], report
    parent = plain(reqs[parent_id]["data"])
    used = set(session.reserved_ids())
    explicit = [c.get("id") for c in children if isinstance(c, dict) and c.get("id")]
    for cid in explicit:
        if isinstance(cid, str):
            if cid in used:
                errors.append(f"ID {cid} is already in use.")
            if explicit.count(cid) > 1:
                errors.append(f"ID {cid} is listed more than once.")
    used.update(c for c in explicit if isinstance(c, str))
    if errors:
        return [], report

    rows: list[Record] = []
    pairing: dict[str, list[str]] = {}
    planned: list[Record] = []
    for index, child in enumerate(children, start=1):
        if not isinstance(child, dict):
            errors.append(f"Child #{index} must be an object.")
            continue
        title = child.get("title")
        if not isinstance(title, str) or not title.strip():
            errors.append(f"Child #{index}: enter a title.")
            continue
        title = title.strip()
        try:
            fn_refs = _str_list(child.get("function_refs"), f"Child #{index} function_refs")
        except ValueError as exc:
            errors.append(str(exc))
            continue
        unknown = [f for f in fn_refs if f not in fns]
        if unknown:
            errors.append(
                f"Child '{title}': select existing functions in place of {', '.join(unknown)}."
            )
            continue
        cid = child.get("id")
        generated = not (isinstance(cid, str) and cid)
        if generated:
            cid = child_requirement_id(parent_id, title, used)
        assert isinstance(cid, str)
        data: Record = {"id": cid, "title": title}
        if isinstance(parent.get("kind"), str):
            data["kind"] = parent["kind"]
        data["parent_ref"] = parent_id
        if child.get("description"):
            data["description"] = child["description"]
        data["asil"] = child.get("asil") or parent.get("asil") or "QM"
        data["status"] = child.get("status") or "draft"
        if child.get("acceptance_criteria") is not None:
            data["acceptance_criteria"] = child["acceptance_criteria"]
        if schema_1_4:
            data["content_hash"] = requirement_content_hash(data)
        problem = _validate_requirement(data, schema_1_4=schema_1_4)
        if problem:
            errors.append(problem)
            continue
        for fid in fn_refs:
            pairing.setdefault(fid, []).append(cid)
        planned.append({
            "id": cid, "title": title, "generated_id": generated, "function_refs": fn_refs,
            "asil": data["asil"],
        })
        rows.append({
            "create": True, "kind": "requirements", "file": reqs[parent_id]["file"], "data": data,
        })
    if not schema_1_4:
        warnings.append(f"Content hashes are not recorded before Schema 1.4. {_UPGRADE_HINT}")
    updates: list[Record] = []
    for fid in sorted(pairing):
        row = fns[fid]
        data = plain(row["data"])
        existing = data.get("req_refs") if isinstance(data.get("req_refs"), list) else []
        added = [c for c in pairing[fid] if c not in existing]
        if not added:
            continue
        data["req_refs"] = [*existing, *added]
        updates.append({"id": fid, "added_req_refs": added})
        rows.append({"id": fid, "kind": row["kind"], "file": row["file"], "data": data})
    report["children"] = planned
    report["function_updates"] = updates
    report["valid"] = not errors
    return ([] if errors else rows), report


def batch_create_children_preview(session: ProjectSession, params: Record) -> Record:
    rows, report = _plan_batch_children(session, params)
    return _finish_preview(session, rows, report)


def batch_create_children(session: ProjectSession, params: Record) -> Record:
    rows, report = _plan_batch_children(session, params)
    return _apply(session, rows, report)


# --------------------------------------------------------------------------------------
# ARC01: governed update with downstream suspect marking
# --------------------------------------------------------------------------------------


def _plan_update(session: ProjectSession, params: Record) -> tuple[list[Record], Record]:
    errors: list[str] = []
    warnings: list[str] = []
    reqs = rows_of(session, "requirements")
    rid = params.get("id")
    data = params.get("data")
    propagate = params.get("propagate", "descendants")
    report: Record = {
        "valid": False, "errors": errors, "warnings": warnings, "id": rid,
        "changed_fields": [], "content_hash": None, "suspects": [],
    }
    if not isinstance(rid, str) or rid not in reqs:
        errors.append(f"Select an existing requirement in place of '{rid}'.")
        return [], report
    if not isinstance(data, dict):
        errors.append("Expected the complete requirement properties in 'data'.")
        return [], report
    if propagate not in ("children", "descendants"):
        errors.append("propagate must be 'children' or 'descendants'.")
        return [], report
    schema_1_4 = supports_schema_1_4(session)
    before = plain(reqs[rid]["data"])
    after = plain(data)
    after.setdefault("id", rid)
    if after["id"] != rid:
        errors.append("Use Rename to change an ID.")
        return [], report
    new_parent = after.get("parent_ref")
    if isinstance(new_parent, str) and new_parent:
        parent_of = {**_parent_map(reqs), rid: new_parent}
        if new_parent not in reqs:
            errors.append(f"Select an existing parent requirement in place of '{new_parent}'.")
        elif ancestors_cycle(parent_of, rid) is not None:
            cycle = ancestors_cycle(parent_of, rid) or []
            errors.append("Circular requirement hierarchy: " + " -> ".join(cycle))
    changed = changed_governed_fields(before, after)
    report["changed_fields"] = changed
    pending: dict[str, Record] = {}
    if schema_1_4 and changed:
        new_hash = requirement_content_hash(after)
        report["content_hash"] = {"before": before.get("content_hash"), "after": new_hash}
        after["content_hash"] = new_hash
    problem = _validate_requirement(after, schema_1_4=schema_1_4)
    if problem:
        errors.append(problem)
    if errors:
        return [], report
    rows: list[Record] = []
    if after != before:
        rows.append(_req_row(reqs, rid, after))
    if changed:
        parent_of = _parent_map(reqs)
        if propagate == "children":
            targets = sorted(c for c, p in parent_of.items() if p == rid and c != rid)
        else:
            targets = descendants(parent_of, rid)
        if not schema_1_4:
            if targets:
                warnings.append(
                    f"{len(targets)} downstream requirement(s) were not marked for review: "
                    f"suspect tracking requires Schema 1.4. {_UPGRADE_HINT}"
                )
        else:
            fields = ", ".join(changed)

            def reason(target: str) -> str:
                via = parent_of.get(target)
                suffix = "" if via == rid else f" (via {via})"
                return f"Upstream requirement {rid} changed: {fields}{suffix}"

            report["suspects"] = _suspect_rows(reqs, targets, reason, pending)
    rows.extend(_req_row(reqs, t, pending[t]) for t in sorted(pending))
    report["valid"] = True
    return rows, report


def update_requirement_preview(session: ProjectSession, params: Record) -> Record:
    rows, report = _plan_update(session, params)
    return _finish_preview(session, rows, report)


def update_requirement(session: ProjectSession, params: Record) -> Record:
    rows, report = _plan_update(session, params)
    return _apply(session, rows, report)


def _plan_clear(session: ProjectSession, params: Record) -> tuple[list[Record], Record]:
    reqs = rows_of(session, "requirements")
    errors: list[str] = []
    try:
        ids = _str_list(params.get("ids"), "ids")
    except ValueError as exc:
        ids, errors = [], [str(exc)]
    unknown = [i for i in ids if i not in reqs]
    if unknown:
        errors.append(f"Select existing requirements in place of {', '.join(unknown)}.")
    if not ids and not errors:
        errors.append("Select at least one requirement.")
    rows: list[Record] = []
    cleared: list[str] = []
    if not errors:
        for rid in sorted(ids):
            data = plain(reqs[rid]["data"])
            if "suspect_review" not in data and "suspect_reason" not in data:
                continue
            data.pop("suspect_review", None)
            data.pop("suspect_reason", None)
            rows.append(_req_row(reqs, rid, data))
            cleared.append(rid)
    return rows, {"valid": not errors, "errors": errors, "warnings": [], "cleared": cleared}


def clear_suspect(session: ProjectSession, params: Record) -> Record:
    rows, report = _plan_clear(session, params)
    return _apply(session, rows, report)


def _plan_drift(session: ProjectSession, params: Record) -> tuple[list[Record], Record]:
    """Turn content-hash drift (edits made outside the RPC) into explicit suspects."""
    reqs = rows_of(session, "requirements")
    errors: list[str] = []
    report: Record = {"valid": False, "errors": errors, "warnings": [], "drifted": [],
                      "suspects": []}
    if not supports_schema_1_4(session):
        errors.append(f"Content hashes require Schema 1.4. {_UPGRADE_HINT}")
        return [], report
    try:
        requested = _str_list(params.get("ids"), "ids") if "ids" in params else None
    except ValueError as exc:
        errors.append(str(exc))
        return [], report
    mark = params.get("mark_downstream", True) is not False
    drifted: list[str] = []
    for rid in sorted(reqs):
        data = plain(reqs[rid]["data"])
        stored = data.get("content_hash")
        if isinstance(stored, str) and stored != requirement_content_hash(data):
            drifted.append(rid)
    if requested is not None:
        unknown = [r for r in requested if r not in reqs]
        if unknown:
            errors.append(f"Select existing requirements in place of {', '.join(unknown)}.")
            return [], report
        drifted = [r for r in drifted if r in requested]
    parent_of = _parent_map(reqs)
    pending: dict[str, Record] = {}
    suspects: list[Record] = []
    for rid in drifted:
        data = pending.get(rid) or plain(reqs[rid]["data"])
        data["content_hash"] = requirement_content_hash(data)
        pending[rid] = data
        if mark:
            message = (
                f"Upstream requirement {rid} changed outside a governed edit "
                "(content hash mismatch)"
            )

            def reason(_target: str, text: str = message) -> str:
                return text

            suspects.extend(_suspect_rows(reqs, descendants(parent_of, rid), reason, pending))
    report.update(valid=True, drifted=drifted, suspects=suspects)
    return [_req_row(reqs, r, pending[r]) for r in sorted(pending)], report


def mark_drift_preview(session: ProjectSession, params: Record) -> Record:
    rows, report = _plan_drift(session, params)
    return _finish_preview(session, rows, report)


def mark_drift(session: ProjectSession, params: Record) -> Record:
    rows, report = _plan_drift(session, params)
    return _apply(session, rows, report)


# --------------------------------------------------------------------------------------
# Read-only analysis
# --------------------------------------------------------------------------------------

_FULL_GRAPHS: weakref.WeakKeyDictionary[Any, tuple[int, ArchitectureGraph, int]] = (
    weakref.WeakKeyDictionary()
)


def session_graph(session: ProjectSession, variant: str | None) -> tuple[ArchitectureGraph, int]:
    """Analyzed graph for ``variant`` (or the 150% model) and its graph error count."""
    key = variant or ""
    with session._lock:
        graph = session.report.graphs.get(key)
        known = set(session.report.graphs) | set(session.report.previews)
    if graph is not None:
        return graph, 0
    if key:
        if key not in known:
            session.call("validation.forceFull", {"version": session.version})
        with session._lock:
            graph = session.report.graphs.get(key)
        if graph is None:
            raise ValueError(f"Variant '{key}' has no analyzed graph; resolve its errors first.")
        return graph, 0
    cached = _FULL_GRAPHS.get(session)
    if cached is not None and cached[0] == session.version:
        return cached[1], cached[2]
    from arction.core.graph import build_graph
    from arction.core.loader import load_project

    loaded = load_project(session.root, sources=session.sources)
    if loaded.errors:
        raise ValueError(f"Project cannot be loaded: {loaded.errors[0].message}")
    full, errors = build_graph(loaded, enforce_slot_uniqueness=not loaded.variants)
    _FULL_GRAPHS[session] = (session.version, full, len(errors))
    return full, len(errors)


def _variant_param(params: Record) -> str | None:
    variant = params.get("variant")
    if variant is not None and not isinstance(variant, str):
        raise ValueError("variant must be a string.")
    return variant or None


def related_objects_rpc(session: ProjectSession, params: Record) -> Record:
    entity_id = params.get("entity_id")
    if not isinstance(entity_id, str) or not entity_id:
        raise ValueError("entity_id is required.")
    variant = _variant_param(params)
    graph, graph_errors = session_graph(session, variant)
    with session._lock:
        others = {v: g for v, g in session.report.graphs.items() if v and v != (variant or "")}
    result = related_objects(graph, entity_id, variant=variant, variant_graphs=others)
    return {**result, "graph_errors": graph_errors}


def requirement_governance_rpc(session: ProjectSession, params: Record) -> Record:
    graph, graph_errors = session_graph(session, _variant_param(params))
    report = analyze_requirement_governance(graph).model_dump(mode="json")
    return {**report, "graph_errors": graph_errors}


def trace_coverage_rpc(session: ProjectSession, params: Record) -> Record:
    variant = _variant_param(params)
    graph, graph_errors = session_graph(session, variant)
    report = build_end_to_end_trace(graph).model_dump(mode="json")
    return {**report, "variant": variant, "graph_errors": graph_errors}


def _schema_info(session: ProjectSession, _params: Record) -> Record:
    return {
        "schema_version": project_schema(session),
        "requirement_governance": supports_schema_1_4(session),
        "governed_fields": list(GOVERNED_FIELDS),
    }


# Method name -> handler. Read-only handlers must not call project.batch.
METHODS: dict[str, Handler] = {
    "requirements.batchCreateChildrenPreview": batch_create_children_preview,
    "requirements.batchCreateChildren": batch_create_children,
    "requirements.updatePreview": update_requirement_preview,
    "requirements.update": update_requirement,
    "requirements.clearSuspect": clear_suspect,
    "requirements.markDriftSuspectsPreview": mark_drift_preview,
    "requirements.markDriftSuspects": mark_drift,
    "requirements.governanceInfo": _schema_info,
    "functional.validateConnection": validate_connection,
    "functional.connectPortsPreview": connect_ports_preview,
    "functional.connectPortsApply": connect_ports_apply,
    "analysis.relatedObjects": related_objects_rpc,
    "analysis.requirementGovernance": requirement_governance_rpc,
    "analysis.traceCoverage": trace_coverage_rpc,
}
