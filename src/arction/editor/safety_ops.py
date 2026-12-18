"""Arction 0.7 safety RPC handlers: native HARA, ASIL propagation, mechanisms (ADR 0040).

Conventions (shared with the e2e wizard and quick fixes):

* ``*Preview`` methods never mutate the session; they return the planned ``changes`` and a
  unified ``diff`` built by simulating the batch in memory.
* Apply methods re-plan from the current state and commit through a single
  ``project.batch`` call, so one ``history.undo`` restores everything they changed.
* Writes need Schema 1.4; 1.2/1.3 projects receive an explicit upgrade message.
* Nothing here writes ``approved_asil`` without an explicit human decision, lowers an ASIL
  downstream, touches ``manual_lock`` assignments or certifies independence.
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar

from pydantic import BaseModel, TypeAdapter, ValidationError

from arction.analysis.asil_propagation import analyze_asil_propagation, coerce_asil
from arction.analysis.hara import (
    UNDETERMINED,
    HaraIndex,
    export_hara_payload,
    filter_mechanisms,
    find_stale_approvals,
    mechanism_status_counts,
    parse_hara_draft,
    slug,
    suggest_asil,
    suggest_for_event,
    valid_evidence_refs,
)
from arction.editor.documents import Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.importers.safety_mechanisms import (
    SOURCES as MECHANISM_SOURCES,
)
from arction.importers.safety_mechanisms import (
    MechanismRecord,
    parse_csv,
    parse_json,
    parse_markdown,
    plan_mechanism_import,
    scan_descriptions,
)
from arction.safety_catalog import (
    BUILTIN_CATALOG_ID,
    BUILTIN_CATALOG_VERSION,
    MechanismTemplate,
    get_builtin_template,
    list_builtin_templates,
    load_template_pack,
)
from arction.schema.project import schema_at_least
from arction.schema.safety import (
    Hazard,
    HazardousEvent,
    IsoDateTime,
    OperationalScenario,
    SafetyGoal,
    SafetyMechanism,
    VerificationEvidence,
)

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
    from arction.editor.session import ProjectSession

Handler = Callable[["ProjectSession", Record], Record]
M = TypeVar("M", bound=BaseModel)

HARA_FILE = "safety/hara.yaml"
MECHANISMS_FILE = "safety/mechanisms.yaml"
MAX_IMPORT_BYTES = 5 * 1024 * 1024
_SAFETY_FILE_RE = re.compile(r"^safety/[A-Za-z0-9_.-]+\.ya?ml$")
_TIMESTAMP = TypeAdapter(IsoDateTime)
_INSTANCE_FIELDS = frozenset(
    {
        "code",
        "name",
        "mechanism_type",
        "protected_element_refs",
        "failure_mode_ids",
        "diagnostic_test_interval_ms",
        "fault_reaction_time_ms",
        "safe_state",
        "diagnostic_coverage_pct",
        "owner",
        "variants",
        "description",
        "original_text",
        "status",
    }
)

# --------------------------------------------------------------------------------------
# Shared helpers
# --------------------------------------------------------------------------------------


def _require_schema_1_4(session: ProjectSession, action: str) -> None:
    version = session.rows[0]["data"].get("schema_version")
    if not schema_at_least(version, "1.4"):
        raise ValueError(
            f"{action} requires Schema 1.4 (this project uses Schema {version or '1.0'}). "
            "Upgrade the project to Schema 1.4 first (Upgrade schema)."
        )


def _require_write(session: ProjectSession, action: str) -> None:
    session._require_writable()
    _require_schema_1_4(session, action)


def _plain(value: Any) -> Any:
    return json.loads(json.dumps(value, ensure_ascii=False, default=str))


def _timestamp(p: Record) -> str:
    raw = p.get("timestamp")
    if raw is None:
        return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    try:
        return str(_TIMESTAMP.validate_python(raw))
    except ValidationError as exc:
        raise ValueError(f"Invalid timestamp '{raw}'; use ISO-8601.") from exc


def _str_param(p: Record, key: str, *, required: bool = False) -> str:
    value = p.get(key)
    if value is None or value == "":
        if required:
            raise ValueError(f"{key} is required.")
        return ""
    if not isinstance(value, str):
        raise ValueError(f"{key} must be a string.")
    return value.strip()


def _safety_file(p: Record, default: str) -> str:
    name = _str_param(p, "file") or default
    if not _SAFETY_FILE_RE.match(name):
        raise ValueError("file must be a YAML file directly under safety/, e.g. safety/hara.yaml.")
    return name


def _rows_of(session: ProjectSession, kind: str) -> list[Record]:
    return [
        r
        for r in session.rows
        if r["kind"] == kind and isinstance(r.get("id"), str) and not r["id"].startswith("@")
    ]


def _row(session: ProjectSession, entity_id: str, kinds: tuple[str, ...]) -> Record:
    for row in session.rows:
        if row.get("id") == entity_id and row["kind"] in kinds:
            return row
    raise ValueError(f"Unknown {' / '.join(kinds)} entry '{entity_id}'.")


def _model(model: type[M], data: Any, label: str) -> M:
    try:
        return model.model_validate(_plain(data))
    except ValidationError as exc:
        first = exc.errors()[0]
        loc = ".".join(str(x) for x in first["loc"])
        raise ValueError(f"Invalid {label}: {loc}: {first['msg']}") from exc


def _models(session: ProjectSession, kind: str, model: type[M]) -> dict[str, M]:
    out: dict[str, M] = {}
    for row in _rows_of(session, kind):
        try:
            out[row["id"]] = model.model_validate(_plain(row["data"]))
        except ValidationError:
            continue  # reported by validation; never guessed here
    return out


def _hara_index(session: ProjectSession) -> HaraIndex:
    return HaraIndex(
        scenarios=_models(session, "operational_scenarios", OperationalScenario),
        hazards=_models(session, "hazards", Hazard),
        events=_models(session, "hazardous_events", HazardousEvent),
        goals=_models(session, "safety_goals", SafetyGoal),
    )


def _update(row: Record, data: dict[str, Any]) -> Record:
    return {"id": row["id"], "kind": row["kind"], "file": row["file"], "data": data}


def _create(kind: str, file: str, data: dict[str, Any]) -> Record:
    return {"create": True, "kind": kind, "file": file, "data": data}


def _preview(session: ProjectSession, batch: list[Record]) -> dict[str, Any]:
    if not batch:
        return {"diff": "", "changes": []}
    diff, changes = _simulate_batch_diff(session, copy.deepcopy(batch))
    return {"diff": diff, "changes": _plain(changes)}


def _commit(session: ProjectSession, batch: list[Record]) -> Record:
    return session.call("project.batch", {"version": session.version, "rows": batch})


def _named_graph(
    session: ProjectSession, variant: object = None
) -> tuple[str, ArchitectureGraph]:
    if session.validation_status != "fresh" or session.analyzed_revision != session.version:
        session.call("validation.forceFull", {"version": session.version})
    graphs = session.report.graphs
    if isinstance(variant, str) and variant:
        if variant not in graphs:
            raise ValueError(f"Unknown or uncompiled variant '{variant}'.")
        return variant, graphs[variant]
    default = session.rows[0]["data"].get("default_variant")
    if isinstance(default, str) and default in graphs:
        return default, graphs[default]
    if graphs:
        name = sorted(graphs)[0]
        return name, graphs[name]
    raise ValueError("Project graph is unavailable; resolve schema errors first.")


def _graph(session: ProjectSession, variant: object = None) -> ArchitectureGraph:
    return _named_graph(session, variant)[1]


def _audit(
    at: str,
    action: str,
    actor: str,
    *,
    field: str | None = None,
    from_value: str | None = None,
    to_value: str | None = None,
    reason: str = "",
) -> dict[str, Any]:
    entry: dict[str, Any] = {"at": at, "action": action}
    if actor:
        entry["actor"] = actor
    if field is not None:
        entry["field"] = field
    if from_value is not None:
        entry["from_value"] = from_value
    if to_value is not None:
        entry["to_value"] = to_value
    if reason:
        entry["reason"] = reason
    return entry


def _invalidate(data: dict[str, Any], at: str, actor: str, reason: str) -> dict[str, Any]:
    out = dict(data)
    out["approval_status"] = "invalidated"
    log = list(out.get("audit_log") or [])
    log.append(
        _audit(
            at,
            "approval_invalidated",
            actor,
            field="approval_status",
            from_value="approved",
            to_value="invalidated",
            reason=reason,
        )
    )
    out["audit_log"] = log
    return out


def _resolve_path(session: ProjectSession, raw: str) -> Path:
    path = Path(raw)
    if not path.is_absolute():
        path = session.root / path
    return path


# --------------------------------------------------------------------------------------
# SAF01: ASIL suggestion and approval
# --------------------------------------------------------------------------------------


def suggest_asil_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.suggestAsil {event_id} | {severity, exposure, controllability, matrix_version?}"""
    event_id = _str_param(p, "event_id")
    if event_id:
        _require_schema_1_4(session, "HARA")
        row = _row(session, event_id, ("hazardous_events",))
        event = _model(HazardousEvent, row["data"], f"hazardous event '{event_id}'")
        result = suggest_for_event(event).to_dict()
        index = _hara_index(session)
        stale = {s.entity_id: s for s in find_stale_approvals(index)}.get(event_id)
        return {
            **result,
            "event_id": event_id,
            "approved_asil": event.approved_asil.value if event.approved_asil else None,
            "approval_status": event.approval_status,
            "stale": stale is not None,
            "stale_reason": stale.reason if stale else None,
            "current_inputs_hash": index.event_hash(event),
        }
    matrix = _str_param(p, "matrix_version") or HazardousEvent.model_fields[
        "matrix_version"
    ].default
    return suggest_asil(
        p.get("severity") or None,
        p.get("exposure") or None,
        p.get("controllability") or None,
        matrix,
    ).to_dict()


def approve_hazardous_event(session: ProjectSession, p: Record) -> Record:
    """safety.approveHazardousEvent {id, approved_asil, approver, rationale?, timestamp?}"""
    _require_write(session, "HARA approval")
    event_id = _str_param(p, "id", required=True)
    approver = _str_param(p, "approver", required=True)
    chosen = coerce_asil(p.get("approved_asil"))
    rationale = _str_param(p, "rationale")
    row = _row(session, event_id, ("hazardous_events",))
    event = _model(HazardousEvent, row["data"], f"hazardous event '{event_id}'")
    suggestion = suggest_for_event(event)
    if suggestion.suggested_asil == UNDETERMINED:
        raise ValueError(
            f"Rate {', '.join(suggestion.missing)} of '{event_id}' before approval; the "
            "suggested ASIL is undetermined."
        )
    if chosen != suggestion.suggested_asil and not rationale:
        raise ValueError(
            f"Approved {chosen.value} differs from the matrix candidate "
            f"{suggestion.suggested_asil}; enter a rationale for the deviation."
        )
    index = _hara_index(session)
    at = _timestamp(p)
    data = _plain(row["data"])
    previous = data.get("approved_asil")
    data["approved_asil"] = chosen.value
    data["approval_status"] = "approved"
    data["approver"] = approver
    data["approved_at"] = at
    data["reviewed_inputs_hash"] = index.event_hash(event)
    reason = f"Matrix {event.matrix_version} candidate {suggestion.suggested_asil}"
    if rationale:
        reason += f"; rationale: {rationale}"
    data["audit_log"] = [
        *(data.get("audit_log") or []),
        _audit(
            at,
            "approved",
            approver,
            field="approved_asil",
            from_value=previous,
            to_value=chosen.value,
            reason=reason,
        ),
    ]
    state = _commit(session, [_update(row, data)])
    return {
        "applied": True,
        "id": event_id,
        "approved_asil": chosen.value,
        "suggested_asil": str(suggestion.suggested_asil),
        "reviewed_inputs_hash": data["reviewed_inputs_hash"],
        "state": state,
    }


def approve_safety_goal(session: ProjectSession, p: Record) -> Record:
    """safety.approveSafetyGoal {id, approver, timestamp?}"""
    _require_write(session, "Safety goal approval")
    goal_id = _str_param(p, "id", required=True)
    approver = _str_param(p, "approver", required=True)
    row = _row(session, goal_id, ("safety_goals",))
    goal = _model(SafetyGoal, row["data"], f"safety goal '{goal_id}'")
    index = _hara_index(session)
    stale_events = {
        s.entity_id for s in find_stale_approvals(index) if s.kind == "hazardous_events"
    }
    blocking = sorted(
        ref
        for ref in set(goal.hazardous_event_refs)
        if ref not in index.events
        or index.events[ref].approval_status != "approved"
        or ref in stale_events
    )
    if blocking:
        raise ValueError(
            f"Approve the linked hazardous event(s) first: {', '.join(blocking)}."
        )
    approved = [
        index.events[r].approved_asil
        for r in goal.hazardous_event_refs
        if index.events[r].approved_asil is not None
    ]
    if approved:
        highest = max((a for a in approved if a is not None), key=lambda a: a.rank)
        if goal.asil < highest:
            raise ValueError(
                f"Safety goal ASIL {goal.asil.value} is below the highest approved hazardous "
                f"event ASIL {highest.value}."
            )
    at = _timestamp(p)
    data = _plain(row["data"])
    data["approval_status"] = "approved"
    data["approver"] = approver
    data["approved_at"] = at
    data["reviewed_inputs_hash"] = index.goal_hash(goal)
    data["audit_log"] = [
        *(data.get("audit_log") or []),
        _audit(at, "approved", approver, field="asil", to_value=goal.asil.value),
    ]
    state = _commit(session, [_update(row, data)])
    return {
        "applied": True,
        "id": goal_id,
        "reviewed_inputs_hash": data["reviewed_inputs_hash"],
        "state": state,
    }


# --------------------------------------------------------------------------------------
# SAF01-AC4: edit scenario/hazard with approval invalidation, reconcile external edits
# --------------------------------------------------------------------------------------


def _plan_source_edit(session: ProjectSession, p: Record) -> tuple[list[Record], Record]:
    _require_write(session, "HARA editing")
    source_id = _str_param(p, "id", required=True)
    new_data = p.get("data")
    if not isinstance(new_data, dict):
        raise ValueError("data must be the complete object properties.")
    row = _row(session, source_id, ("operational_scenarios", "hazards"))
    model: type[OperationalScenario] | type[Hazard] = (
        OperationalScenario if row["kind"] == "operational_scenarios" else Hazard
    )
    new_data = _plain(new_data)
    if new_data.get("id") != source_id:
        raise ValueError("Use Rename to change an ID.")
    new_model = _model(model, new_data, source_id)
    old_data = _plain(row["data"])
    changed = sorted(
        k for k in set(old_data) | set(new_data) if old_data.get(k) != new_data.get(k)
    )
    if not changed:
        raise ValueError(f"No changes to {source_id}.")
    actor = _str_param(p, "actor")
    note = _str_param(p, "reason")
    at = _timestamp(p)
    noun = "Operational scenario" if row["kind"] == "operational_scenarios" else "Hazard"
    reason = f"{noun} '{source_id}' changed: {', '.join(changed)}"
    if note:
        reason += f" ({note})"

    before = _hara_index(session)
    index = _hara_index(session)
    if isinstance(new_model, OperationalScenario):
        index.scenarios[source_id] = new_model
        ref_field = "scenario_ref"
    else:
        index.hazards[source_id] = new_model
        ref_field = "hazard_ref"
    batch: list[Record] = [_update(row, new_data)]
    linked: list[str] = []
    invalidated: list[dict[str, str]] = []
    invalid_events: set[str] = set()
    for event_id in sorted(index.events):
        event = index.events[event_id]
        if getattr(event, ref_field) != source_id:
            continue
        linked.append(event_id)
        if event.approval_status != "approved":
            continue
        if before.event_hash(event) == index.event_hash(event):
            continue  # e.g. a variants-only edit does not touch the reviewed inputs
        ev_row = _row(session, event_id, ("hazardous_events",))
        batch.append(_update(ev_row, _invalidate(_plain(ev_row["data"]), at, actor, reason)))
        invalid_events.add(event_id)
        invalidated.append({"id": event_id, "kind": "hazardous_events", "reason": reason})
    for goal_id in sorted(index.goals):
        goal = index.goals[goal_id]
        hit = sorted(set(goal.hazardous_event_refs) & invalid_events)
        if goal.approval_status != "approved" or not hit:
            continue
        goal_reason = f"Hazardous event approval invalidated ({', '.join(hit)}): {reason}"
        g_row = _row(session, goal_id, ("safety_goals",))
        batch.append(_update(g_row, _invalidate(_plain(g_row["data"]), at, actor, goal_reason)))
        invalidated.append({"id": goal_id, "kind": "safety_goals", "reason": goal_reason})
    report = {
        "source_id": source_id,
        "changed_fields": changed,
        "linked_events": linked,
        "invalidated": invalidated,
    }
    return batch, report


def edit_hara_source_preview(session: ProjectSession, p: Record) -> Record:
    """safety.editHaraSourcePreview {id, data, actor?, reason?, timestamp?}"""
    batch, report = _plan_source_edit(session, p)
    return {**report, **_preview(session, batch)}


def edit_hara_source(session: ProjectSession, p: Record) -> Record:
    """safety.editHaraSource: same params; one batch (source edit + invalidations)."""
    batch, report = _plan_source_edit(session, p)
    return {**report, "applied": True, "state": _commit(session, batch)}


def _plan_reconcile(session: ProjectSession, p: Record) -> tuple[list[Record], Record]:
    _require_write(session, "Approval reconciliation")
    actor = _str_param(p, "actor")
    at = _timestamp(p)
    stale = find_stale_approvals(_hara_index(session))
    batch: list[Record] = []
    for entry in stale:
        row = _row(session, entry.entity_id, (entry.kind,))
        reason = f"Stale approval ({entry.reason}): {entry.detail}"
        batch.append(_update(row, _invalidate(_plain(row["data"]), at, actor, reason)))
    return batch, {"stale": [s.to_dict() for s in stale], "count": len(stale)}


def reconcile_approvals_preview(session: ProjectSession, p: Record) -> Record:
    """safety.reconcileApprovalsPreview {actor?, timestamp?}"""
    batch, report = _plan_reconcile(session, p)
    return {**report, **_preview(session, batch)}


def reconcile_approvals(session: ProjectSession, p: Record) -> Record:
    """safety.reconcileApprovals: invalidate every stale approval in one batch."""
    batch, report = _plan_reconcile(session, p)
    if not batch:
        return {**report, "applied": False, "state": session.state()}
    return {**report, "applied": True, "state": _commit(session, batch)}


# --------------------------------------------------------------------------------------
# SAF01-AC1: legacy draft migration
# --------------------------------------------------------------------------------------


def _unique_id(base: str, taken: set[str]) -> str:
    candidate, n = base, 2
    while candidate in taken:
        candidate, n = f"{base}_{n}", n + 1
    taken.add(candidate)
    return candidate


def _plan_hara_migration(session: ProjectSession, p: Record) -> tuple[list[Record], Record]:
    _require_write(session, "HARA draft migration")
    file = _safety_file(p, HARA_FILE)
    taken = {str(r["id"]) for r in session.rows if r.get("id")}
    migrated_reqs = {
        str(r["data"].get("source_req_ref"))
        for r in session.rows
        if r["kind"] in {"hazardous_events", "safety_goals"} and r["data"].get("source_req_ref")
    }
    scenario_by_name: dict[str, str] = {
        str(r["data"].get("name", "")).casefold(): r["id"]
        for r in _rows_of(session, "operational_scenarios")
    }
    drafts: list[tuple[Record, Any]] = []
    for row in _rows_of(session, "requirements"):
        draft = parse_hara_draft(str(row["data"].get("description") or ""))
        if draft is not None:
            drafts.append((row, draft))
    drafts.sort(key=lambda item: (int(item[1].code[2:]), item[0]["id"]))

    scenarios: list[Record] = []
    hazards: list[Record] = []
    events: list[Record] = []
    goals: list[Record] = []
    found: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []
    warnings: list[str] = []
    for req_row, draft in drafts:
        req = req_row["data"]
        req_id = req_row["id"]
        req_asil = str(req.get("asil") or "QM")
        suggestion = suggest_asil(draft.severity, draft.exposure, draft.controllability)
        suggested = str(suggestion.suggested_asil)
        info = {
            "code": draft.code,
            "requirement_id": req_id,
            "severity": draft.severity,
            "exposure": draft.exposure,
            "controllability": draft.controllability,
            "suggested_asil": suggested,
            "requirement_asil": req_asil,
            "original_text": draft.original_text,
        }
        found.append(info)
        if req_id in migrated_reqs:
            skipped.append({"code": draft.code, "requirement_id": req_id, "reason": "migrated"})
            continue
        if suggestion.missing:
            warnings.append(
                f"{draft.code} ({req_id}): missing {', '.join(suggestion.missing)}; "
                "migrated as draft with undetermined ASIL."
            )
        elif suggested != req_asil:
            warnings.append(
                f"{draft.code} ({req_id}): requirement ASIL {req_asil} differs from matrix "
                f"candidate {suggested}; the requirement ASIL is kept for review."
            )
        variants = req.get("variants")
        extra = {"variants": _plain(variants)} if variants not in (None, "all", ["all"]) else {}
        key = draft.scenario_name.casefold()
        scen_id = scenario_by_name.get(key)
        if scen_id is None:
            scen_id = _unique_id("scen:" + slug(draft.scenario_name, "scenario"), taken)
            scenario_by_name[key] = scen_id
            scenarios.append(
                _create(
                    "operational_scenarios", file, {"id": scen_id, "name": draft.scenario_name}
                )
            )
        code = slug(draft.code, "sg")
        haz_id = _unique_id(f"haz:{code}", taken)
        he_id = _unique_id(f"he:{code}", taken)
        sg_id = _unique_id(f"sg:{code}", taken)
        hazards.append(
            _create(
                "hazards",
                file,
                {"id": haz_id, "name": draft.hazard_name, "description": draft.situation, **extra},
            )
        )
        event: dict[str, Any] = {
            "id": he_id,
            "name": f"{draft.code}: {draft.hazard_name}",
            "scenario_ref": scen_id,
            "hazard_ref": haz_id,
        }
        for key_name in ("severity", "exposure", "controllability"):
            value = getattr(draft, key_name)
            if value is not None:
                event[key_name] = value
        event.update(
            {
                "rationale": draft.header,
                "matrix_version": suggestion.matrix_version,
                "approval_status": "draft" if suggestion.missing else "pending_review",
                "source_req_ref": req_id,
                "original_text": draft.original_text,
                **extra,
            }
        )
        events.append(_create("hazardous_events", file, event))
        goals.append(
            _create(
                "safety_goals",
                file,
                {
                    "id": sg_id,
                    "code": draft.code,
                    "title": draft.goal_text or draft.code,
                    "hazardous_event_refs": [he_id],
                    "asil": req_asil,
                    "approval_status": "pending_review",
                    "source_req_ref": req_id,
                    "original_text": draft.original_text,
                    "req_refs": [req_id],
                    **extra,
                },
            )
        )
    batch = [*scenarios, *hazards, *events, *goals]
    report = {
        "file": file,
        "drafts_found": len(found),
        "drafts": found,
        "codes": [d["code"] for d in found],
        "created": {
            "operational_scenarios": len(scenarios),
            "hazards": len(hazards),
            "hazardous_events": len(events),
            "safety_goals": len(goals),
        },
        "skipped": skipped,
        "warnings": warnings,
    }
    return batch, report


def migrate_hara_drafts_preview(session: ProjectSession, p: Record) -> Record:
    """safety.migrateHaraDraftsPreview {file?}"""
    batch, report = _plan_hara_migration(session, p)
    return {**report, **_preview(session, batch)}


def migrate_hara_drafts(session: ProjectSession, p: Record) -> Record:
    """safety.migrateHaraDrafts {file?, confirmed: true} - opt-in, one batch, idempotent."""
    if p.get("confirmed") is not True:
        raise ValueError("Review the migration preview and confirm (confirmed: true) to apply.")
    batch, report = _plan_hara_migration(session, p)
    if not batch:
        return {**report, "applied": False, "state": session.state()}
    return {**report, "applied": True, "state": _commit(session, batch)}


# --------------------------------------------------------------------------------------
# SAF02: ASIL propagation
# --------------------------------------------------------------------------------------


def analyze_asil_propagation_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.analyzeAsilPropagation {target_id, proposed_asil, variant?} (read-only)."""
    target_id = _str_param(p, "target_id", required=True)
    variant, graph = _named_graph(session, p.get("variant"))
    result = analyze_asil_propagation(graph, target_id, p.get("proposed_asil"))
    return {**result, "variant": variant}


def _plan_asil_apply(session: ProjectSession, p: Record) -> tuple[list[Record], Record]:
    _require_write(session, "ASIL propagation")
    target_id = _str_param(p, "target_id", required=True)
    accepted = p.get("accepted_changes")
    if not isinstance(accepted, list) or not accepted:
        raise ValueError("Select at least one proposed change (accepted_changes).")
    accepted_ids = [str(a) for a in accepted]
    graph = _graph(session, p.get("variant"))
    result = analyze_asil_propagation(graph, target_id, p.get("proposed_asil"))
    by_id: dict[str, list[dict[str, Any]]] = {}
    for change in result["changes"]:
        by_id.setdefault(change["change_id"], []).append(change)
    unknown = sorted(set(accepted_ids) - set(by_id))
    if unknown:
        raise ValueError(
            "Not proposed by the current analysis: " + ", ".join(unknown)
            + ". Re-run the ASIL impact analysis."
        )
    actor = _str_param(p, "actor")
    at = _timestamp(p)
    batch: list[Record] = []
    applied: list[dict[str, Any]] = []
    for change_id in sorted(set(accepted_ids)):
        for change in by_id[change_id]:
            row = _row(session, change["entity_id"], (change["kind"],))
            data = _plain(row["data"])
            data[change["field"]] = change["to"]
            reason = (
                f"ASIL propagation from {target_id}: {change['field']} "
                f"{change['from']} -> {change['to']}"
            )
            if row["kind"] in {"safety_goals", "hazardous_events"}:
                data["audit_log"] = [
                    *(data.get("audit_log") or []),
                    _audit(
                        at,
                        "asil_changed",
                        actor,
                        field=change["field"],
                        from_value=change["from"],
                        to_value=change["to"],
                        reason=reason,
                    ),
                ]
                if data.get("approval_status") == "approved":
                    data = _invalidate(data, at, actor, reason)
            elif data.get("approval_status") == "approved":
                data["approval_status"] = "invalidated"
            batch.append(_update(row, data))
            applied.append(change)
    report = {
        "target": result["target"],
        "applied_changes": applied,
        "skipped_changes": [c for c in result["changes"] if c["change_id"] not in accepted_ids],
        "capability_gaps": result["capability_gaps"],
        "decompositions": result["decompositions"],
        "warnings": result["warnings"],
    }
    return batch, report


def apply_asil_propagation(session: ProjectSession, p: Record) -> Record:
    """safety.applyAsilPropagation {target_id, proposed_asil, accepted_changes, variant?}"""
    batch, report = _plan_asil_apply(session, p)
    if p.get("preview"):
        return {**report, **_preview(session, batch)}
    return {**report, "applied": True, "state": _commit(session, batch)}


# --------------------------------------------------------------------------------------
# SAF03: templates, instances and status
# --------------------------------------------------------------------------------------


def _template(session: ProjectSession, p: Record) -> MechanismTemplate:
    template_id = _str_param(p, "template_id", required=True)
    pack_path = _str_param(p, "pack_path")
    if pack_path:
        pack = load_template_pack(_resolve_path(session, pack_path))
        template = pack.templates.get(template_id)
        if template is None:
            raise ValueError(f"Template '{template_id}' is not in pack '{pack.pack_id}'.")
    else:
        template = get_builtin_template(template_id)
    version = _str_param(p, "template_version")
    if version and version != template.version:
        raise ValueError(
            f"Template '{template_id}' is version {template.version}, not {version}."
        )
    return template


def list_mechanism_templates(session: ProjectSession, p: Record) -> Record:
    """safety.listMechanismTemplates {pack_path?}"""
    result: Record = {
        "catalog": {"id": BUILTIN_CATALOG_ID, "version": BUILTIN_CATALOG_VERSION},
        "templates": list_builtin_templates(),
        "read_only": True,
    }
    pack_path = _str_param(p, "pack_path")
    if pack_path:
        result["pack"] = load_template_pack(_resolve_path(session, pack_path)).to_dict()
    return result


def load_template_pack_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.loadTemplatePack {path}: validate and return; nothing is persisted."""
    path = _str_param(p, "path", required=True)
    return {**load_template_pack(_resolve_path(session, path)).to_dict(), "persisted": False}


def _entity_exists(session: ProjectSession) -> Callable[[str], bool]:
    try:
        graph = _graph(session)
    except ValueError:
        ids = {str(r["id"]) for r in session.rows if r.get("id")}
        return ids.__contains__
    return lambda ref: bool(graph.nx_graph.has_node(ref))


def _plan_instance(session: ProjectSession, p: Record) -> tuple[list[Record], Record]:
    _require_write(session, "Safety mechanism instances")
    template = _template(session, p)
    file = _safety_file(p, MECHANISMS_FILE)
    taken = {str(r["id"]) for r in session.rows if r.get("id")}
    requested = _str_param(p, "id")
    if requested:
        if requested in taken:
            raise ValueError(f"ID '{requested}' already exists.")
        mech_id = requested
    else:
        mech_id = _unique_id("smech:" + slug(template.template_id.split(".")[-1]), taken)
    data = copy.deepcopy(template.instance_data(mech_id))
    raw_overrides = p.get("overrides") or {}
    if not isinstance(raw_overrides, dict):
        raise ValueError("overrides must be an object.")
    overrides = dict(raw_overrides)
    for key in ("code", "name", "protected_element_refs", "failure_mode_ids"):
        if key in p and key not in overrides:
            overrides[key] = p[key]
    unknown = sorted(set(overrides) - _INSTANCE_FIELDS)
    if unknown:
        raise ValueError(f"Fields cannot be overridden on instantiation: {', '.join(unknown)}.")
    if overrides.get("status") == "verified":
        raise ValueError("New instances cannot start as 'verified'; link evidence first.")
    data.update(_plain(overrides))
    mech = _model(SafetyMechanism, data, f"mechanism '{mech_id}'")
    exists = _entity_exists(session)
    missing = [ref for ref in mech.protected_element_refs if not exists(ref)]
    if missing:
        raise ValueError(f"Unknown protected element(s): {', '.join(missing)}.")
    report = {
        "id": mech_id,
        "template": template.to_dict(),
        "instance": data,
        "file": file,
    }
    return [_create("safety_mechanisms", file, data)], report


def instantiate_mechanism_preview(session: ProjectSession, p: Record) -> Record:
    """safety.instantiateMechanismPreview {template_id, pack_path?, id?, overrides?, file?}"""
    batch, report = _plan_instance(session, p)
    return {**report, **_preview(session, batch)}


def instantiate_mechanism(session: ProjectSession, p: Record) -> Record:
    """safety.instantiateMechanism: deep-copies the template into the project's YAML."""
    batch, report = _plan_instance(session, p)
    return {**report, "applied": True, "state": _commit(session, batch)}


def set_mechanism_status(session: ProjectSession, p: Record) -> Record:
    """safety.setMechanismStatus {id, status, evidence_refs?, actor?}"""
    _require_write(session, "Safety mechanism status")
    mech_id = _str_param(p, "id", required=True)
    status = _str_param(p, "status", required=True)
    if status not in {"planned", "implemented", "verified"}:
        raise ValueError("status must be planned, implemented or verified.")
    row = _row(session, mech_id, ("safety_mechanisms",))
    data = _plain(row["data"])
    if "evidence_refs" in p:
        refs = p["evidence_refs"]
        if not isinstance(refs, list) or not all(isinstance(r, str) for r in refs):
            raise ValueError("evidence_refs must be a list of evidence IDs.")
        data["evidence_refs"] = list(dict.fromkeys(refs))
    evidences = _models(session, "verification_evidences", VerificationEvidence)
    refs_now = list(data.get("evidence_refs") or [])
    unknown = [r for r in refs_now if r not in evidences]
    if unknown:
        raise ValueError(f"Unknown verification evidence: {', '.join(unknown)}.")
    valid, states = valid_evidence_refs(refs_now, evidences)
    if status == "verified" and not valid:
        detail = (
            ", ".join(f"{r} is {states[r]}" for r in sorted(states)) if states else "none linked"
        )
        raise ValueError(
            f"Cannot set '{mech_id}' to verified without at least one valid, non-expired "
            f"verification evidence ({detail})."
        )
    data["status"] = status
    _model(SafetyMechanism, data, f"mechanism '{mech_id}'")
    state = _commit(session, [_update(row, data)])
    return {
        "applied": True,
        "id": mech_id,
        "status": status,
        "valid_evidence_refs": valid,
        "state": state,
    }


def list_mechanisms(session: ProjectSession, p: Record) -> Record:
    """safety.listMechanisms {status?, evidence_state?, element_ref?, failure_mode_id?, text?}"""

    def as_list(key: str) -> list[str] | None:
        value = p.get(key)
        if value is None or value == "":
            return None
        return [str(v) for v in value] if isinstance(value, list) else [str(value)]

    mechanisms = _models(session, "safety_mechanisms", SafetyMechanism)
    evidences = _models(session, "verification_evidences", VerificationEvidence)
    rows = filter_mechanisms(
        mechanisms.values(),
        evidences,
        status=as_list("status"),
        evidence_state=as_list("evidence_state"),
        element_ref=_str_param(p, "element_ref") or None,
        failure_mode_id=_str_param(p, "failure_mode_id") or None,
        text=_str_param(p, "text") or None,
    )
    return {
        "rows": rows,
        "total": len(mechanisms),
        "matched": len(rows),
        "status_counts": mechanism_status_counts(mechanisms.values()),
    }


# --------------------------------------------------------------------------------------
# SAF03-AC1: mechanism import
# --------------------------------------------------------------------------------------


def _walk_descriptions(value: Any, owner: str, out: list[tuple[str, str]]) -> None:
    if isinstance(value, dict):
        raw_id = value.get("id")
        own = raw_id if isinstance(raw_id, str) else owner
        desc = value.get("description")
        if isinstance(desc, str) and desc:
            out.append((own, desc))
        for key, child in value.items():
            if key != "description" and isinstance(child, (dict, list)):
                _walk_descriptions(child, own, out)
    elif isinstance(value, list):
        for child in value:
            _walk_descriptions(child, owner, out)


def _import_text(session: ProjectSession, p: Record) -> str:
    content = p.get("content")
    if isinstance(content, str) and content:
        if len(content.encode("utf-8")) > MAX_IMPORT_BYTES:
            raise ValueError("Import content exceeds 5 MiB.")
        return content
    raw = _str_param(p, "path")
    if not raw:
        raise ValueError("Provide 'path' or 'content' for this import source.")
    path = _resolve_path(session, raw)
    if not path.is_file():
        raise ValueError(f"Import file not found: {path}")
    if path.stat().st_size > MAX_IMPORT_BYTES:
        raise ValueError("Import file exceeds 5 MiB.")
    return path.read_text(encoding="utf-8-sig")


def _plan_mechanism_import(session: ProjectSession, p: Record) -> tuple[list[Record], Record]:
    _require_write(session, "Safety mechanism import")
    source = _str_param(p, "source") or "project"
    if source not in MECHANISM_SOURCES:
        raise ValueError(f"source must be one of {', '.join(MECHANISM_SOURCES)}.")
    file = _safety_file(p, MECHANISMS_FILE)
    records: list[MechanismRecord]
    if source == "project":
        entries: list[tuple[str, str]] = []
        for row in session.rows:
            if row["kind"] in {"project", "safety_mechanisms"}:
                continue
            _walk_descriptions(row["data"], str(row["id"]), entries)
        records = scan_descriptions(entries)
    else:
        text = _import_text(session, p)
        parser = {"markdown": parse_markdown, "csv": parse_csv, "json": parse_json}[source]
        records = parser(text)
    existing = {
        r["id"]: str(r["data"].get("code") or "") for r in _rows_of(session, "safety_mechanisms")
    }
    plan = plan_mechanism_import(
        records,
        existing=existing,
        entity_exists=_entity_exists(session),
        expected=p.get("expected_codes"),
    )
    for data in plan.rows:
        _model(SafetyMechanism, data, f"mechanism '{data['id']}'")
    batch = [_create("safety_mechanisms", file, data) for data in plan.rows]
    return batch, {"source": source, "file": file, "report": plan.report}


def import_mechanisms_preview(session: ProjectSession, p: Record) -> Record:
    """safety.importMechanismsPreview {source, path?|content?, expected_codes?, file?}"""
    batch, report = _plan_mechanism_import(session, p)
    return {**report, **_preview(session, batch)}


def import_mechanisms(session: ProjectSession, p: Record) -> Record:
    """safety.importMechanisms: same params; creates new codes in one batch (idempotent)."""
    batch, report = _plan_mechanism_import(session, p)
    if not batch:
        return {**report, "applied": False, "state": session.state()}
    return {**report, "applied": True, "state": _commit(session, batch)}


def hara_payload(session: ProjectSession, p: Record) -> Record:
    """safety.getHaraPayload {variant?}: the shared Studio / Web Explorer view model."""
    return export_hara_payload(_graph(session, p.get("variant")))


# Method name -> handler. Read-only handlers must not call project.batch.
METHODS: dict[str, Handler] = {
    "safety.suggestAsil": suggest_asil_rpc,
    "safety.approveHazardousEvent": approve_hazardous_event,
    "safety.approveSafetyGoal": approve_safety_goal,
    "safety.editHaraSourcePreview": edit_hara_source_preview,
    "safety.editHaraSource": edit_hara_source,
    "safety.reconcileApprovalsPreview": reconcile_approvals_preview,
    "safety.reconcileApprovals": reconcile_approvals,
    "safety.migrateHaraDraftsPreview": migrate_hara_drafts_preview,
    "safety.migrateHaraDrafts": migrate_hara_drafts,
    "safety.analyzeAsilPropagation": analyze_asil_propagation_rpc,
    "safety.applyAsilPropagation": apply_asil_propagation,
    "safety.listMechanismTemplates": list_mechanism_templates,
    "safety.loadTemplatePack": load_template_pack_rpc,
    "safety.instantiateMechanismPreview": instantiate_mechanism_preview,
    "safety.instantiateMechanism": instantiate_mechanism,
    "safety.setMechanismStatus": set_mechanism_status,
    "safety.listMechanisms": list_mechanisms,
    "safety.importMechanismsPreview": import_mechanisms_preview,
    "safety.importMechanisms": import_mechanisms,
    "safety.getHaraPayload": hara_payload,
}
