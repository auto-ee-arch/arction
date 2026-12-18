"""Arction 0.7 safety analysis RPCs: DFA, FMEDA, fault scenarios and FMEA closure (ADR 0041).

Read-only methods never call ``project.batch``. Write methods build one ``project.batch``
(one undo step) and have a ``...Preview`` twin returning the same changes and a unified diff
without modifying the session. Files change only through explicit write RPC calls.

Common parameters: ``version`` (session version, checked by the session), ``variant``
(default: project default variant), ``today`` (ISO date for expiry checks, default: process
clock, see :func:`arction.analysis.fmea_closure.resolve_today`), ``timestamp`` (ISO date-time
used for audit entries, default: current UTC time), ``actor`` (audit actor).
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from pydantic import TypeAdapter, ValidationError

from arction.analysis.dfa import analyze_dfa
from arction.analysis.fault_scenarios import (
    TrajectoryAnalysis,
    analyze_fault_scenarios,
    analyze_trajectory,
    graph_gateway_sources,
    parse_trajectory,
    run_result,
)
from arction.analysis.fmea_closure import (
    analyze_fmea_closure,
    reopen_reasons,
    resolve_today,
)
from arction.analysis.fmeda import compute_fmeda, parse_fmeda_table
from arction.analysis.safety import SafetyAnalysisReport, analyze_safety
from arction.analysis.safety_evidence_export import export_safety_quant_payload
from arction.editor.documents import Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.schema.project import schema_at_least
from arction.schema.safety import (
    FaultRun,
    FmeaAction,
    FmeaRating,
    IsoDateTime,
)

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
    from arction.editor.session import ProjectSession

Handler = Callable[["ProjectSession", Record], Record]

_TIMESTAMP: TypeAdapter[str] = TypeAdapter(IsoDateTime)
_ACTION_FIELDS = ("description", "owner", "due_date", "status", "evidence_refs",
                  "evidence_expires_at")
_RATING_FIELDS = ("severity", "occurrence", "detection", "rating_rationale", "residual_risk",
                  "review_status")
DEFAULT_FMEA_FILE = "safety/fmea_ratings.yaml"
DEFAULT_FMEDA_FILE = "safety/fmeda.yaml"
DEFAULT_FAULT_RUN_FILE = "safety/fault_runs.yaml"


# --------------------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------------------


def _plain(value: Any) -> Any:
    return json.loads(json.dumps(value, ensure_ascii=False, default=str))


def _require_write(session: ProjectSession, action: str) -> None:
    session._require_writable()
    version = session.rows[0]["data"].get("schema_version")
    if not schema_at_least(version, "1.4"):
        raise ValueError(
            f"{action} requires Schema 1.4 (this project uses Schema {version or '1.0'}). "
            "Upgrade the project to Schema 1.4 first (Upgrade schema)."
        )


def _str(p: Record, key: str, *, required: bool = False) -> str:
    raw = p.get(key)
    if raw is None or raw == "":
        if required:
            raise ValueError(f"{key} is required.")
        return ""
    if not isinstance(raw, str):
        raise ValueError(f"{key} must be a string.")
    return raw.strip()


def _timestamp(p: Record) -> str:
    raw = p.get("timestamp")
    if raw is None:
        return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    try:
        return str(_TIMESTAMP.validate_python(raw))
    except ValidationError as exc:
        raise ValueError(f"Invalid timestamp '{raw}'; use ISO-8601.") from exc


def _today(p: Record) -> Any:
    raw = p.get("today")
    if raw is not None and not isinstance(raw, str):
        raise ValueError("today must be an ISO date string (YYYY-MM-DD).")
    return resolve_today(raw or None)


def _graph(session: ProjectSession, variant: object = None) -> ArchitectureGraph:
    if session.validation_status != "fresh" or session.analyzed_revision != session.version:
        session.call("validation.forceFull", {"version": session.version})
    graphs = session.report.graphs
    if isinstance(variant, str) and variant:
        if variant not in graphs:
            raise ValueError(f"Unknown or uncompiled variant '{variant}'.")
        return graphs[variant]
    default = session.rows[0]["data"].get("default_variant")
    if isinstance(default, str) and default in graphs:
        return graphs[default]
    if graphs:
        return graphs[sorted(graphs)[0]]
    raise ValueError("Project graph is unavailable; resolve schema errors first.")


def _safety(graph: ArchitectureGraph) -> SafetyAnalysisReport:
    return analyze_safety(graph, include_unaffected=True)


def _validate(model: type[Any], data: Any, label: str) -> Any:
    try:
        return model.model_validate(_plain(data))
    except ValidationError as exc:
        first = exc.errors()[0]
        loc = ".".join(str(x) for x in first["loc"])
        raise ValueError(f"Invalid {label}: {loc}: {first['msg']}") from exc


def _preview(session: ProjectSession, batch: list[Record]) -> dict[str, Any]:
    if not batch:
        return {"diff": "", "changes": []}
    diff, changes = _simulate_batch_diff(session, copy.deepcopy(batch))
    return {"diff": diff, "changes": _plain(changes)}


def _commit(session: ProjectSession, batch: list[Record]) -> None:
    session.call("project.batch", {"version": session.version, "rows": batch})


def _read_content(session: ProjectSession, p: Record) -> str:
    content = p.get("content")
    if isinstance(content, str) and content:
        return content
    raw = _str(p, "path")
    if not raw:
        raise ValueError("Provide 'content' or 'path'.")
    path = Path(raw)
    if not path.is_absolute():
        path = session.root / path
    try:
        return path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f"Cannot read '{raw}': {exc.strerror or exc}") from exc


def _file_with(session: ProjectSession, kind: str, default: str) -> str:
    files = sorted({r["file"] for r in session.rows if r["kind"] == kind})
    return files[0] if files else default


def _slug_segments(text: str) -> str:
    parts: list[str] = []
    for seg in re.split(r"[.:]+", text.lower()):
        seg = re.sub(r"[^a-z0-9_]", "_", seg).strip("_")
        if not seg:
            continue
        if not seg[0].isalpha():
            seg = "x" + seg
        parts.append(seg)
    return ".".join(parts) or "item"


def _unique(base: str, taken: set[str]) -> str:
    n = 1
    while f"{base}{n}" in taken:
        n += 1
    return f"{base}{n}"


def _audit(
    at: str,
    action: str,
    actor: str,
    *,
    field: str | None = None,
    from_value: Any = None,
    to_value: Any = None,
    reason: str = "",
) -> dict[str, Any]:
    def text(v: Any) -> str | None:
        if v is None:
            return None
        if isinstance(v, list):
            return ", ".join(str(x) for x in v)
        return str(v)

    entry: dict[str, Any] = {"at": at, "action": action}
    if actor:
        entry["actor"] = actor
    if field is not None:
        entry["field"] = field
    if (fv := text(from_value)) is not None:
        entry["from_value"] = fv
    if (tv := text(to_value)) is not None:
        entry["to_value"] = tv
    if reason:
        entry["reason"] = reason
    return entry


# --------------------------------------------------------------------------------------
# Read-only analyses
# --------------------------------------------------------------------------------------


def analyze_dfa_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.analyzeDfa {variant?, today?} -> DfaReport."""
    graph = _graph(session, p.get("variant"))
    report = analyze_dfa(graph, _safety(graph), today=_today(p))
    return report.model_dump(mode="json")


def analyze_fmeda_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.analyzeFmeda {variant?} -> FmedaReport."""
    graph = _graph(session, p.get("variant"))
    return compute_fmeda(list(graph.fmeda_entries.values())).model_dump(mode="json")


def analyze_fault_scenarios_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.analyzeFaultScenarios {variant?} -> FaultScenarioReport."""
    graph = _graph(session, p.get("variant"))
    return analyze_fault_scenarios(graph).model_dump(mode="json")


def fmea_closure_rpc(session: ProjectSession, p: Record) -> Record:
    """fmea.closure {variant?, today?} -> FmeaClosureReport."""
    graph = _graph(session, p.get("variant"))
    report = analyze_fmea_closure(graph, _safety(graph), today=_today(p))
    return report.model_dump(mode="json")


def quant_payload_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.quantPayload {variant?, today?} -> export_safety_quant_payload()."""
    graph = _graph(session, p.get("variant"))
    return export_safety_quant_payload(graph, _safety(graph), today=_today(p))


# --------------------------------------------------------------------------------------
# SAF06: FMEDA import
# --------------------------------------------------------------------------------------


def _fmeda_import_plan(session: ProjectSession, p: Record) -> dict[str, Any]:
    text = _read_content(session, p)
    fmt = _str(p, "format") or None
    parsed = parse_fmeda_table(text, fmt)
    target = _str(p, "file") or _file_with(session, "fmeda_entries", DEFAULT_FMEDA_FILE)
    if not target.startswith("safety/") or not target.endswith((".yaml", ".yml")):
        raise ValueError("FMEDA entries must be written to a safety/*.yaml file.")
    graph = _graph(session, p.get("variant"))
    warnings = list(parsed.warnings)
    errors = list(parsed.errors)
    existing = {r["id"]: r for r in session.rows if r["kind"] == "fmeda_entries"}
    batch: list[Record] = []
    created: list[str] = []
    updated: list[str] = []
    for entry in parsed.entries:
        # Unresolved references would make the project graph uncompilable (GRAPH-REF).
        if not graph.nx_graph.has_node(entry.element_ref):
            errors.append(f"{entry.id}: element_ref '{entry.element_ref}' is not in the model")
        goal = entry.safety_goal_ref
        if goal and goal not in graph.safety_goals and goal not in graph.requirements:
            errors.append(f"{entry.id}: safety_goal_ref '{goal}' is not in the model")
        for m in entry.failure_modes:
            if m.mechanism_ref and m.mechanism_ref not in graph.safety_mechanisms:
                errors.append(
                    f"{entry.id}/{m.mode}: mechanism_ref '{m.mechanism_ref}' is not in the model"
                )
        data = entry.model_dump(mode="json", exclude_defaults=True)
        row = existing.get(entry.id)
        if row is None:
            batch.append({"create": True, "kind": "fmeda_entries", "file": target, "data": data})
            created.append(entry.id)
        else:
            if _plain(row["data"]) == data:
                continue
            batch.append(
                {"id": entry.id, "kind": "fmeda_entries", "file": row["file"], "data": data}
            )
            updated.append(entry.id)
    imported = {e.id for e in parsed.entries}
    merged = [e for e in graph.fmeda_entries.values() if e.id not in imported]
    merged.extend(parsed.entries)
    metrics = compute_fmeda(merged)
    return {
        "batch": batch,
        "errors": errors,
        "warnings": warnings,
        "created": created,
        "updated": updated,
        "unchanged": sorted(imported - set(created) - set(updated)),
        "file": target,
        "metrics": metrics.model_dump(mode="json"),
    }


def import_fmeda_preview(session: ProjectSession, p: Record) -> Record:
    """safety.importFmedaPreview {content|path, format?, file?, variant?}.

    Returns ``{created, updated, unchanged, file, errors, warnings, metrics, changes, diff,
    can_apply}``; ``metrics`` is the FMEDA report after the import.
    """
    plan = _fmeda_import_plan(session, p)
    batch = plan.pop("batch")
    preview = _preview(session, batch) if not plan["errors"] else {"diff": "", "changes": []}
    return {**plan, **preview, "can_apply": not plan["errors"] and bool(batch)}


def import_fmeda(session: ProjectSession, p: Record) -> Record:
    """safety.importFmeda (same params) -> {applied, created, updated, unchanged, version}."""
    _require_write(session, "FMEDA import")
    plan = _fmeda_import_plan(session, p)
    if plan["errors"]:
        raise ValueError(f"Resolve FMEDA import errors first: {plan['errors'][0]}")
    if plan["batch"]:
        _commit(session, plan["batch"])
    return {
        "applied": bool(plan["batch"]),
        "created": plan["created"],
        "updated": plan["updated"],
        "unchanged": plan["unchanged"],
        "warnings": plan["warnings"],
        "version": session.version,
    }


# --------------------------------------------------------------------------------------
# SAF07: trajectories and fault runs
# --------------------------------------------------------------------------------------


def _source_list(p: Record, key: str) -> list[str] | None:
    raw = p.get(key)
    if raw is None:
        return None
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise ValueError(f"{key} must be a list of strings.")
    return list(raw)


def _trajectory(session: ProjectSession, p: Record, graph: ArchitectureGraph) -> Record:
    default_kind = _str(p, "default_source_kind") or None
    if default_kind not in (None, "simulation", "bench_hil"):
        raise ValueError("default_source_kind must be 'simulation' or 'bench_hil'.")
    parsed = parse_trajectory(
        _read_content(session, p),
        _str(p, "format") or None,
        default_source_kind=default_kind,  # type: ignore[arg-type]
    )
    scenario_ref = _str(p, "scenario_ref")
    scenario = None
    if scenario_ref:
        scenario = graph.fault_scenarios.get(scenario_ref)
        if scenario is None:
            raise ValueError(f"Unknown fault scenario '{scenario_ref}'.")
    ftti = p.get("approved_ftti_ms")
    if ftti is not None and not isinstance(ftti, int | float):
        raise ValueError("approved_ftti_ms must be a number.")
    gateways = _source_list(p, "gateway_sources")
    window = p.get("duplicate_window_ms", 20.0)
    if not isinstance(window, int | float) or window < 0:
        raise ValueError("duplicate_window_ms must be a non-negative number.")
    analysis = analyze_trajectory(
        parsed.events,
        scenario=scenario,
        approved_ftti_ms=None if scenario is not None else (float(ftti) if ftti else None),
        gateway_sources=gateways if gateways is not None else graph_gateway_sources(graph),
        receiver_sources=_source_list(p, "receiver_sources"),
        duplicate_window_ms=float(window),
    )
    return {"errors": parsed.errors, "warnings": parsed.warnings, "analysis": analysis}


def analyze_trajectory_rpc(session: ProjectSession, p: Record) -> Record:
    """safety.analyzeTrajectory {content|path, format?, scenario_ref?, approved_ftti_ms?,
    gateway_sources?, receiver_sources?, default_source_kind?, duplicate_window_ms?, variant?}

    Read-only. Returns ``{errors, warnings, analysis: TrajectoryAnalysis}``.
    """
    graph = _graph(session, p.get("variant"))
    result = _trajectory(session, p, graph)
    analysis: TrajectoryAnalysis = result["analysis"]
    return {**result, "analysis": analysis.model_dump(mode="json")}


def _fault_run_plan(session: ProjectSession, p: Record) -> dict[str, Any]:
    graph = _graph(session, p.get("variant"))
    scenario_ref = _str(p, "scenario_ref", required=True)
    scenario = graph.fault_scenarios.get(scenario_ref)
    if scenario is None:
        raise ValueError(f"Unknown fault scenario '{scenario_ref}'.")
    kind = _str(p, "source_kind", required=True)
    if kind not in ("simulation", "bench_hil"):
        raise ValueError("source_kind must be 'simulation' or 'bench_hil'.")
    warnings: list[str] = []
    data: dict[str, Any] = {"scenario_ref": scenario_ref, "source_kind": kind}
    if p.get("content") or p.get("path"):
        traj = _trajectory(session, {**p, "scenario_ref": scenario_ref}, graph)
        if traj["errors"]:
            raise ValueError(f"Trajectory has errors: {traj['errors'][0]}")
        analysis: TrajectoryAnalysis = traj["analysis"]
        kind_result = analysis.analyses.get(kind)
        if kind_result is None:
            raise ValueError(f"The trajectory contains no '{kind}' events.")
        others = [k for k in analysis.source_kinds if k != kind]
        if others:
            warnings.append(
                f"Ignored {', '.join(others)} events; runs never mix source kinds."
            )
        for fld in ("injected_at_ms", "detected_at_ms", "reacted_at_ms", "recovered_at_ms"):
            value = getattr(kind_result, fld)
            if value is not None:
                data[fld] = value
        if kind_result.duplicate_actuations:
            warnings.append(
                f"{len(kind_result.duplicate_actuations)} duplicate actuation(s) detected."
            )
        if p.get("path") and not p.get("trace_artifact_ref"):
            data["trace_artifact_ref"] = _str(p, "path")
    for fld in ("injected_at_ms", "detected_at_ms", "reacted_at_ms", "recovered_at_ms"):
        if p.get(fld) is not None:
            value = p[fld]
            if not isinstance(value, int | float):
                raise ValueError(f"{fld} must be a number.")
            data[fld] = float(value)
    for fld in ("trace_artifact_ref", "notes", "variant"):
        if _str(p, fld):
            data[fld] = _str(p, fld)
    evidence_ref = _str(p, "evidence_ref")
    if evidence_ref:
        ev = graph.verification_evidences.get(evidence_ref)
        if ev is None:
            raise ValueError(f"Unknown verification evidence '{evidence_ref}'.")
        if ev.kind in ("simulation", "bench_hil") and ev.kind != kind:
            raise ValueError(
                f"Evidence '{evidence_ref}' is {ev.kind} evidence; it cannot back a {kind} run."
            )
        data["evidence_ref"] = evidence_ref
    taken = set(graph.fault_runs) | set(session.reserved_ids())
    run_id = _str(p, "run_id") or _unique(
        f"frun:{_slug_segments(scenario_ref.removeprefix('fsc:'))}.r", taken
    )
    if run_id in taken:
        raise ValueError(f"Fault run id '{run_id}' already exists.")
    data = {"id": run_id, **data}
    run = _validate(FaultRun, data, "fault run")
    target = _str(p, "file") or _file_with(
        session,
        "fault_runs",
        next(
            (r["file"] for r in session.rows if r["kind"] == "fault_scenarios"
             and r["id"] == scenario_ref),
            DEFAULT_FAULT_RUN_FILE,
        ),
    )
    batch = [{"create": True, "kind": "fault_runs", "file": target, "data": data}]
    return {
        "batch": batch,
        "run": data,
        "verdict": run_result(run, scenario).model_dump(mode="json"),
        "warnings": warnings,
        "file": target,
    }


def record_fault_run_preview(session: ProjectSession, p: Record) -> Record:
    """safety.recordFaultRunPreview {scenario_ref, source_kind, content|path? | *_at_ms?,
    run_id?, evidence_ref?, trace_artifact_ref?, notes?, variant?, file?}

    Returns ``{run, verdict, warnings, file, changes, diff}``.
    """
    plan = _fault_run_plan(session, p)
    batch = plan.pop("batch")
    return {**plan, **_preview(session, batch)}


def record_fault_run(session: ProjectSession, p: Record) -> Record:
    """safety.recordFaultRun (same params) -> {applied, run_id, verdict, warnings, version}."""
    _require_write(session, "Recording a fault run")
    plan = _fault_run_plan(session, p)
    _commit(session, plan["batch"])
    return {
        "applied": True,
        "run_id": plan["run"]["id"],
        "verdict": plan["verdict"],
        "warnings": plan["warnings"],
        "version": session.version,
    }


# --------------------------------------------------------------------------------------
# SAF08: FMEA closure writes
# --------------------------------------------------------------------------------------


def _rating_row(session: ProjectSession, fm_id: str) -> Record | None:
    rows = [
        r
        for r in session.rows
        if r["kind"] == "fmea_ratings" and r["data"].get("failure_mode_id") == fm_id
    ]
    if len(rows) > 1:
        raise ValueError(
            f"Duplicate fmea_ratings entries for '{fm_id}'; merge them before editing."
        )
    return rows[0] if rows else None


def _rating_target(session: ProjectSession, p: Record, fm_id: str) -> tuple[Record | None, str]:
    graph = _graph(session, p.get("variant"))
    row = _rating_row(session, fm_id)
    if row is None:
        catalog = {r.failure_mode_id for r in _safety(graph).fmea}
        if fm_id not in catalog:
            raise ValueError(f"Unknown failure mode '{fm_id}'.")
        target = _str(p, "file") or _file_with(session, "fmea_ratings", DEFAULT_FMEA_FILE)
        return None, target
    return row, row["file"]


def _rating_batch(
    row: Record | None, file: str, fm_id: str, data: dict[str, Any]
) -> list[Record]:
    _validate(FmeaRating, data, f"FMEA rating '{fm_id}'")
    if row is None:
        return [{"create": True, "kind": "fmea_ratings", "file": file, "data": data}]
    return [{"id": row["id"], "kind": "fmea_ratings", "file": file, "data": data}]


def _all_action_ids(session: ProjectSession) -> set[str]:
    ids: set[str] = set(session.reserved_ids())
    for r in session.rows:
        if r["kind"] == "fmea_ratings":
            for a in r["data"].get("actions") or []:
                if isinstance(a, dict) and isinstance(a.get("id"), str):
                    ids.add(a["id"])
    return ids


def _check_evidence(session: ProjectSession, p: Record, refs: Any) -> list[str]:
    if refs is None:
        return []
    if not isinstance(refs, list) or not all(isinstance(r, str) for r in refs):
        raise ValueError("evidence_refs must be a list of evidence ids.")
    graph = _graph(session, p.get("variant"))
    missing = [r for r in refs if r not in graph.verification_evidences]
    if missing:
        raise ValueError(f"Unknown verification evidence: {', '.join(missing)}.")
    return list(refs)


def _add_action_plan(session: ProjectSession, p: Record) -> dict[str, Any]:
    fm_id = _str(p, "failure_mode_id", required=True)
    raw = p.get("action")
    if not isinstance(raw, dict):
        raise ValueError("action must be an object with at least a description.")
    row, file = _rating_target(session, p, fm_id)
    data: dict[str, Any] = _plain(row["data"]) if row is not None else {"failure_mode_id": fm_id}
    taken = _all_action_ids(session)
    action_id = raw.get("id") or _unique(
        f"act:{_slug_segments(fm_id.removeprefix('fm:'))}.a", taken
    )
    if action_id in taken:
        raise ValueError(f"Action id '{action_id}' already exists.")
    action: dict[str, Any] = {"id": action_id}
    for fld in _ACTION_FIELDS:
        if raw.get(fld) not in (None, "", []):
            action[fld] = raw[fld]
    if "evidence_refs" in action:
        action["evidence_refs"] = _check_evidence(session, p, action["evidence_refs"])
    _validate(FmeaAction, action, "FMEA action")
    actions = list(data.get("actions") or [])
    if not actions and str(data.get("recommended_action") or "").strip():
        # Materialize the legacy single action so it stays visible next to the new one.
        legacy = _validate(FmeaRating, data, f"FMEA rating '{fm_id}'").effective_actions()
        actions = [a.model_dump(mode="json", exclude_defaults=True) for a in legacy]
    actions.append(action)
    data["actions"] = actions
    if data.get("review_status", "unreviewed") in ("unreviewed", "closed"):
        prev = data.get("review_status", "unreviewed")
        data["review_status"] = "open"
        history_extra = [
            _audit(_timestamp(p), "review_status_changed", _str(p, "actor"),
                   field="review_status", from_value=prev, to_value="open",
                   reason=f"Action {action_id} added")
        ]
    else:
        history_extra = []
    history = list(data.get("history") or [])
    history.append(
        _audit(_timestamp(p), "action_added", _str(p, "actor"), field=f"actions[{action_id}]",
               to_value=action.get("description"), reason=_str(p, "reason"))
    )
    data["history"] = history + history_extra
    return {
        "batch": _rating_batch(row, file, fm_id, data),
        "failure_mode_id": fm_id,
        "action": action,
        "created_rating": row is None,
        "file": file,
    }


def add_action_preview(session: ProjectSession, p: Record) -> Record:
    """fmea.addActionPreview {failure_mode_id, action: {...}} -> plan + changes/diff."""
    plan = _add_action_plan(session, p)
    return {**{k: v for k, v in plan.items() if k != "batch"}, **_preview(session, plan["batch"])}


def add_action(session: ProjectSession, p: Record) -> Record:
    """fmea.addAction {failure_mode_id, action: {description, owner?, due_date?, status?,
    evidence_refs?, evidence_expires_at?, id?}, actor?, reason?, timestamp?, file?}

    Creates the fmea_ratings row only when absent. A legacy ``recommended_action`` is kept and
    materialized as the first structured action; an ``unreviewed`` or ``closed`` item moves to
    ``open`` (audited). Returns ``{applied, failure_mode_id,
    action, created_rating, file, version}``.
    """
    _require_write(session, "Adding an FMEA action")
    plan = _add_action_plan(session, p)
    _commit(session, plan.pop("batch"))
    return {"applied": True, **plan, "version": session.version}


def update_action(session: ProjectSession, p: Record) -> Record:
    """fmea.updateAction {failure_mode_id, action_id, changes: {description?, owner?,
    due_date?, status?, evidence_refs?, evidence_expires_at?}, actor?, reason?, timestamp?}

    Edits the action in place (no new failure mode, rating or action is created) and appends
    one audit entry per changed field. Returns ``{applied, changed_fields, action, version}``.
    """
    _require_write(session, "Updating an FMEA action")
    fm_id = _str(p, "failure_mode_id", required=True)
    action_id = _str(p, "action_id", required=True)
    changes = p.get("changes")
    if not isinstance(changes, dict) or not changes:
        raise ValueError("changes must be a non-empty object.")
    unknown = sorted(set(changes) - set(_ACTION_FIELDS))
    if unknown:
        raise ValueError(f"Unsupported action field(s): {', '.join(unknown)}.")
    row = _rating_row(session, fm_id)
    if row is None:
        raise ValueError(f"No FMEA rating exists for '{fm_id}'.")
    data: dict[str, Any] = _plain(row["data"])
    actions = list(data.get("actions") or [])
    if not actions and str(data.get("recommended_action") or "").strip():
        legacy = _validate(FmeaRating, data, f"FMEA rating '{fm_id}'").effective_actions()
        actions = [a.model_dump(mode="json", exclude_defaults=True) for a in legacy]
    index = next((i for i, a in enumerate(actions) if a.get("id") == action_id), None)
    if index is None:
        raise ValueError(f"Unknown action '{action_id}' on '{fm_id}'.")
    action = dict(actions[index])
    if "evidence_refs" in changes:
        changes = {**changes, "evidence_refs": _check_evidence(
            session, p, changes["evidence_refs"] or []
        )}
    at, actor, reason = _timestamp(p), _str(p, "actor"), _str(p, "reason")
    history = list(data.get("history") or [])
    changed: list[str] = []
    for fld in _ACTION_FIELDS:
        if fld not in changes:
            continue
        new = changes[fld]
        old = action.get(fld)
        if new in (None, "", []) and fld != "description":
            new = None
        if (old or None) == (new or None):
            continue
        if new is None:
            action.pop(fld, None)
        else:
            action[fld] = new
        changed.append(fld)
        history.append(
            _audit(at, "action_updated", actor, field=f"actions[{action_id}].{fld}",
                   from_value=old, to_value=new, reason=reason)
        )
    if not changed:
        return {"applied": False, "changed_fields": [], "action": action,
                "version": session.version}
    _validate(FmeaAction, action, "FMEA action")
    actions[index] = action
    data["actions"] = actions
    data["history"] = history
    _commit(session, _rating_batch(row, row["file"], fm_id, data))
    return {"applied": True, "changed_fields": changed, "action": action,
            "version": session.version}


def set_ratings(session: ProjectSession, p: Record) -> Record:
    """fmea.setRatings {failure_mode_id, severity?, occurrence?, detection? (1-10 or null),
    rating_rationale?, residual_risk?, review_status?, actor?, reason?, timestamp?, file?}

    Only keys present in the request change; null clears a score (``rpn`` becomes ``None``).
    Returns ``{applied, changed_fields, rpn, created_rating, version}``.
    """
    _require_write(session, "Setting FMEA ratings")
    fm_id = _str(p, "failure_mode_id", required=True)
    row, file = _rating_target(session, p, fm_id)
    data: dict[str, Any] = _plain(row["data"]) if row is not None else {"failure_mode_id": fm_id}
    at, actor, reason = _timestamp(p), _str(p, "actor"), _str(p, "reason")
    history = list(data.get("history") or [])
    changed: list[str] = []
    for fld in _RATING_FIELDS:
        if fld not in p:
            continue
        new = p[fld]
        if new == "":
            new = None
        old = data.get(fld)
        if old == new:
            continue
        if new is None:
            data.pop(fld, None)
        else:
            data[fld] = new
        changed.append(fld)
        history.append(
            _audit(at, "rating_changed", actor, field=fld, from_value=old, to_value=new,
                   reason=reason)
        )
    if not changed:
        rating = _validate(FmeaRating, data, f"FMEA rating '{fm_id}'")
        return {"applied": False, "changed_fields": [], "rpn": rating.rpn,
                "created_rating": False, "version": session.version}
    data["history"] = history
    batch = _rating_batch(row, file, fm_id, data)
    rating = _validate(FmeaRating, data, f"FMEA rating '{fm_id}'")
    _commit(session, batch)
    return {"applied": True, "changed_fields": changed, "rpn": rating.rpn,
            "created_rating": row is None, "version": session.version}


def _reconcile_plan(session: ProjectSession, p: Record) -> dict[str, Any]:
    graph = _graph(session, p.get("variant"))
    today = _today(p)
    at, actor = _timestamp(p), _str(p, "actor")
    batch: list[Record] = []
    items: list[dict[str, Any]] = []
    for fm_id in sorted(graph.fmea_ratings):
        reasons = reopen_reasons(graph.fmea_ratings[fm_id], graph.verification_evidences, today)
        if not reasons:
            continue
        row = _rating_row(session, fm_id)
        if row is None:
            continue
        data: dict[str, Any] = _plain(row["data"])
        prev = data.get("review_status", "unreviewed")
        data["review_status"] = "reopened"
        message = "; ".join(r.message for r in reasons)
        data["history"] = [
            *(data.get("history") or []),
            _audit(at, "review_reopened", actor, field="review_status", from_value=prev,
                   to_value="reopened", reason=f"Evidence expiry: {message}"),
        ]
        batch.extend(_rating_batch(row, row["file"], fm_id, data))
        items.append(
            {
                "failure_mode_id": fm_id,
                "from": prev,
                "to": "reopened",
                "reasons": [r.model_dump(mode="json") for r in reasons],
            }
        )
    return {"batch": batch, "items": items, "reference_date": today.isoformat()}


def reconcile_expiry_preview(session: ProjectSession, p: Record) -> Record:
    """fmea.reconcileExpiryPreview {today?, actor?, timestamp?, variant?}

    Returns ``{items: [{failure_mode_id, from, to, reasons}], count, reference_date, changes,
    diff}``.
    """
    plan = _reconcile_plan(session, p)
    batch = plan.pop("batch")
    return {**plan, "count": len(plan["items"]), **_preview(session, batch)}


def reconcile_expiry(session: ProjectSession, p: Record) -> Record:
    """fmea.reconcileExpiry (same params) -> {applied, count, items, version} (one undo)."""
    _require_write(session, "Reconciling FMEA evidence expiry")
    plan = _reconcile_plan(session, p)
    if plan["batch"]:
        _commit(session, plan["batch"])
    return {
        "applied": bool(plan["batch"]),
        "count": len(plan["items"]),
        "items": plan["items"],
        "reference_date": plan["reference_date"],
        "version": session.version,
    }


# Method name -> handler. Read-only handlers must not call project.batch.
METHODS: dict[str, Handler] = {
    "safety.analyzeDfa": analyze_dfa_rpc,
    "safety.analyzeFmeda": analyze_fmeda_rpc,
    "safety.importFmedaPreview": import_fmeda_preview,
    "safety.importFmeda": import_fmeda,
    "safety.analyzeTrajectory": analyze_trajectory_rpc,
    "safety.analyzeFaultScenarios": analyze_fault_scenarios_rpc,
    "safety.recordFaultRunPreview": record_fault_run_preview,
    "safety.recordFaultRun": record_fault_run,
    "safety.quantPayload": quant_payload_rpc,
    "fmea.closure": fmea_closure_rpc,
    "fmea.addActionPreview": add_action_preview,
    "fmea.addAction": add_action,
    "fmea.updateAction": update_action,
    "fmea.setRatings": set_ratings,
    "fmea.reconcileExpiryPreview": reconcile_expiry_preview,
    "fmea.reconcileExpiry": reconcile_expiry,
}
