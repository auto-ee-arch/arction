"""Offline fault scenarios and trajectory verification (SAF07, ADR 0041).

Trajectory format
-----------------
CSV (header row) or JSON (a list of objects or ``{"events": [...]}``) with the columns

``timestamp_ms, source, channel, event_type, value, source_kind``

* ``timestamp_ms`` -- float, milliseconds on one common time base per trace.
* ``source`` -- emitting entity (ECU/component id or name, fault injector, test bench node).
* ``channel`` -- signal, frame, bus, route or request path the event refers to (may be empty).
* ``value`` -- free text payload; for ``request``/``actuate`` it is the request correlation id
  (e.g. ``brake-17``) used for duplicate detection.
* ``source_kind`` -- ``simulation`` or ``bench_hil``. Events of different kinds are analyzed
  separately and never combined into one verdict (SAF07-AC4).

``event_type`` vocabulary:

=========  =====================================================================================
inject     fault injection starts (``channel`` = fault target, ``value`` = fault description)
detect     a diagnostic/safety mechanism detects the fault (``value`` = mechanism or DTC)
react      the fault reaction / safe-state transition starts (``value`` = safe state)
recover    the fault is removed and normal operation is restored
request    a sender issues a command request (``channel`` = path/signal, ``value`` = request id)
actuate    an actuator executes a request (``source`` = actuator, ``value`` = request id)
heartbeat  liveness indication of ``source``
frame      a frame transmitted by ``source`` was observed (``channel`` = frame or bus)
timeout    a receiver reports missing data on ``channel``
=========  =====================================================================================

Analysis
--------
* Duplicate actuation (SAF07-AC1): the same actuator executes the same request id more than
  once (typically once per redundant path); without request ids, two executions on different
  channels within ``duplicate_window_ms``.
* Gateway loss vs receiver failure (SAF07-AC2): a source is *silent* when it emitted
  ``heartbeat``/``frame``/``request``/``actuate`` events before the first injection and none
  between the injection and the first ``recover``. A silent gateway with live receivers is a
  ``gateway_loss`` signature; a silent receiver (actuator) is a ``receiver_failure`` signature.
* FTTI (SAF07-AC3): ``reaction_time_ms = first react - first inject``. The verdict is
  ``undetermined`` without ``approved_ftti_ms`` (or without an injection), ``fail`` when no
  reaction was observed or the reaction time exceeds the approved FTTI, ``pass`` otherwise.
"""

from __future__ import annotations

import csv
import io
import json
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel, Field, ValidationError

from arction.schema.safety import FaultRun, FaultScenario, FaultSourceKind

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

EventType = Literal[
    "inject", "detect", "react", "recover", "request", "actuate", "heartbeat", "frame", "timeout"
]
EVENT_TYPES: tuple[str, ...] = (
    "inject",
    "detect",
    "react",
    "recover",
    "request",
    "actuate",
    "heartbeat",
    "frame",
    "timeout",
)
SOURCE_KINDS: tuple[FaultSourceKind, ...] = ("simulation", "bench_hil")
TRAJECTORY_COLUMNS: tuple[str, ...] = (
    "timestamp_ms",
    "source",
    "channel",
    "event_type",
    "value",
    "source_kind",
)
ACTIVITY_EVENTS: frozenset[str] = frozenset({"heartbeat", "frame", "request", "actuate"})
FttiVerdict = Literal["pass", "fail", "undetermined"]
DEFAULT_DUPLICATE_WINDOW_MS = 20.0


class TrajectoryEvent(BaseModel):
    timestamp_ms: float
    source: str = Field(min_length=1)
    channel: str = ""
    event_type: EventType
    value: str = ""
    source_kind: FaultSourceKind


class TrajectoryParseResult(BaseModel):
    events: list[TrajectoryEvent] = Field(default_factory=list)
    errors: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


def parse_trajectory(
    text: str,
    fmt: str | None = None,
    *,
    default_source_kind: FaultSourceKind | None = None,
) -> TrajectoryParseResult:
    """Parse a CSV/JSON trajectory; events are sorted stably by timestamp."""
    result = TrajectoryParseResult()
    kind = (fmt or "").lower() or ("json" if text.lstrip().startswith(("{", "[")) else "csv")
    rows: list[tuple[str, dict[str, Any]]] = []
    if kind == "json":
        try:
            doc = json.loads(text)
        except json.JSONDecodeError as exc:
            result.errors.append(f"Invalid JSON: {exc}")
            return result
        if isinstance(doc, dict):
            doc = doc.get("events", [])
        if not isinstance(doc, list):
            result.errors.append("JSON trajectory must be a list of events or {'events': []}")
            return result
        for i, item in enumerate(doc):
            if not isinstance(item, dict):
                result.errors.append(f"Event #{i + 1}: expected an object")
                continue
            rows.append((f"Event #{i + 1}", item))
    elif kind == "csv":
        reader = csv.DictReader(io.StringIO(text))
        header = [h.strip() for h in (reader.fieldnames or [])]
        required = [c for c in ("timestamp_ms", "source", "event_type") if c not in header]
        if required:
            result.errors.append(f"CSV header is missing column(s): {', '.join(required)}")
            return result
        extra = sorted(set(header) - set(TRAJECTORY_COLUMNS))
        if extra:
            result.warnings.append(f"Ignored unknown column(s): {', '.join(extra)}")
        for line_no, raw in enumerate(reader, start=2):
            rows.append(
                (
                    f"Line {line_no}",
                    {(k or "").strip(): (v or "").strip() for k, v in raw.items()},
                )
            )
    else:
        result.errors.append(f"Unsupported trajectory format '{fmt}'; use csv or json")
        return result

    indexed: list[tuple[float, int, TrajectoryEvent]] = []
    for order, (label, raw) in enumerate(rows):
        data = {k: raw.get(k) for k in TRAJECTORY_COLUMNS if raw.get(k) not in (None, "")}
        if "source_kind" not in data and default_source_kind is not None:
            data["source_kind"] = default_source_kind
        if "event_type" in data and isinstance(data["event_type"], str):
            data["event_type"] = data["event_type"].lower()
        try:
            ev = TrajectoryEvent.model_validate(data)
        except ValidationError as exc:
            first = exc.errors()[0]
            loc = ".".join(str(p) for p in first["loc"]) or "event"
            result.errors.append(f"{label}: {loc}: {first['msg']}")
            continue
        indexed.append((ev.timestamp_ms, order, ev))
    indexed.sort(key=lambda t: (t[0], t[1]))
    result.events = [ev for _, _, ev in indexed]
    return result


# --------------------------------------------------------------------------------------
# Analysis models
# --------------------------------------------------------------------------------------


class DuplicateActuation(BaseModel):
    actuator: str
    request_id: str | None = None
    count: int
    channels: list[str] = Field(default_factory=list)
    timestamps_ms: list[float] = Field(default_factory=list)


class DeduplicatedRequest(BaseModel):
    request_id: str
    request_channels: list[str] = Field(default_factory=list)
    executions: int


class FailureSignature(BaseModel):
    kind: Literal["gateway_loss", "receiver_failure"]
    source: str
    last_activity_ms: float | None = None
    detail: str = ""


class FttiResult(BaseModel):
    verdict: FttiVerdict
    approved_ftti_ms: float | None = None
    measured_ms: float | None = None
    reason: str = ""


class SourceKindAnalysis(BaseModel):
    source_kind: str
    event_count: int
    injected_at_ms: float | None = None
    detected_at_ms: float | None = None
    reacted_at_ms: float | None = None
    recovered_at_ms: float | None = None
    detection_latency_ms: float | None = None
    reaction_time_ms: float | None = None
    ftti: FttiResult
    duplicate_actuations: list[DuplicateActuation] = Field(default_factory=list)
    deduplicated_requests: list[DeduplicatedRequest] = Field(default_factory=list)
    signatures: list[FailureSignature] = Field(default_factory=list)
    failure_classification: str = "none_detected"
    receiver_timeouts: list[str] = Field(default_factory=list)


class TrajectoryAnalysis(BaseModel):
    scenario_ref: str | None = None
    approved_ftti_ms: float | None = None
    event_count: int = 0
    source_kinds: list[str] = Field(default_factory=list)
    analyses: dict[str, SourceKindAnalysis] = Field(default_factory=dict)
    gateway_sources: list[str] = Field(default_factory=list)
    receiver_sources: list[str] = Field(default_factory=list)
    event_vocabulary: list[str] = Field(default_factory=lambda: list(EVENT_TYPES))
    note: str = (
        "Simulation and bench/HIL events are evaluated separately and never combined into one "
        "verdict."
    )


def ftti_verdict(
    injected: float | None, reacted: float | None, approved_ftti_ms: float | None
) -> FttiResult:
    """FTTI verdict from injection and reaction timestamps (SAF07-AC3)."""
    measured = reacted - injected if injected is not None and reacted is not None else None
    if approved_ftti_ms is None:
        return FttiResult(verdict="undetermined", measured_ms=measured, reason="no_approved_ftti")
    if injected is None:
        return FttiResult(
            verdict="undetermined", approved_ftti_ms=approved_ftti_ms, reason="no_injection"
        )
    if measured is None:
        return FttiResult(
            verdict="fail", approved_ftti_ms=approved_ftti_ms, reason="no_reaction_observed"
        )
    ok = measured <= approved_ftti_ms
    return FttiResult(
        verdict="pass" if ok else "fail",
        approved_ftti_ms=approved_ftti_ms,
        measured_ms=measured,
        reason="within_ftti" if ok else "exceeds_ftti",
    )


def graph_gateway_sources(graph: ArchitectureGraph) -> set[str]:
    """Gateway ECU ids and names derived from signal routings."""
    out: set[str] = set()
    for r in graph.routings.values():
        out.add(r.gateway_ecu_ref)
        ecu = graph.ecus.get(r.gateway_ecu_ref)
        if ecu is not None:
            out.add(ecu.name)
    return out


def _first(events: Iterable[TrajectoryEvent], etype: str, after: float | None) -> float | None:
    for ev in events:
        if ev.event_type == etype and (after is None or ev.timestamp_ms >= after):
            return ev.timestamp_ms
    return None


def _duplicates(
    events: list[TrajectoryEvent], window_ms: float
) -> tuple[list[DuplicateActuation], list[DeduplicatedRequest]]:
    acts = [e for e in events if e.event_type == "actuate"]
    by_req: dict[tuple[str, str], list[TrajectoryEvent]] = {}
    for e in acts:
        if e.value:
            by_req.setdefault((e.source, e.value), []).append(e)
    dups: list[DuplicateActuation] = []
    for (actuator, req), items in sorted(by_req.items()):
        if len(items) > 1:
            dups.append(
                DuplicateActuation(
                    actuator=actuator,
                    request_id=req,
                    count=len(items),
                    channels=sorted({e.channel for e in items}),
                    timestamps_ms=[e.timestamp_ms for e in items],
                )
            )
    anon = [e for e in acts if not e.value]
    used: set[int] = set()
    for i, a in enumerate(anon):
        if i in used:
            continue
        cluster = [a]
        for j in range(i + 1, len(anon)):
            b = anon[j]
            if j in used or b.source != a.source:
                continue
            if b.timestamp_ms - a.timestamp_ms > window_ms:
                break
            if b.channel != a.channel and b.channel not in {c.channel for c in cluster}:
                cluster.append(b)
                used.add(j)
        if len(cluster) > 1:
            used.add(i)
            dups.append(
                DuplicateActuation(
                    actuator=a.source,
                    count=len(cluster),
                    channels=sorted({e.channel for e in cluster}),
                    timestamps_ms=[e.timestamp_ms for e in cluster],
                )
            )
    reqs: dict[str, set[str]] = {}
    for e in events:
        if e.event_type == "request" and e.value:
            reqs.setdefault(e.value, set()).add(e.channel or e.source)
    executions: dict[str, int] = {}
    for e in acts:
        if e.value:
            executions[e.value] = executions.get(e.value, 0) + 1
    dedup = [
        DeduplicatedRequest(
            request_id=rid, request_channels=sorted(chs), executions=executions.get(rid, 0)
        )
        for rid, chs in sorted(reqs.items())
        if len(chs) > 1 and executions.get(rid, 0) <= 1
    ]
    return dups, dedup


def _matches(source: str, names: set[str]) -> bool:
    low = source.lower()
    return any(low == n.lower() for n in names)


def _signatures(
    events: list[TrajectoryEvent],
    injected: float | None,
    recovered: float | None,
    gateways: set[str],
    receivers: set[str],
) -> tuple[list[FailureSignature], str, list[str]]:
    if injected is None:
        return [], "no_injection", []
    end = recovered if recovered is not None else float("inf")
    before: dict[str, float] = {}
    after: set[str] = set()
    for e in events:
        if e.event_type not in ACTIVITY_EVENTS:
            continue
        if e.timestamp_ms < injected:
            before[e.source] = e.timestamp_ms
        elif e.timestamp_ms < end:
            after.add(e.source)
    silent = {s: ts for s, ts in before.items() if s not in after}
    sigs: list[FailureSignature] = []
    silent_gw = sorted(s for s in silent if _matches(s, gateways))
    silent_rx = sorted(s for s in silent if _matches(s, receivers))
    live_rx = sorted(s for s in before if _matches(s, receivers) and s not in silent)
    timeouts = sorted(
        {
            f"{e.source}:{e.channel}"
            for e in events
            if e.event_type == "timeout" and injected <= e.timestamp_ms < end
        }
    )
    for s in silent_gw:
        sigs.append(
            FailureSignature(
                kind="gateway_loss",
                source=s,
                last_activity_ms=silent[s],
                detail=(
                    f"Gateway '{s}' silent after injection; live receivers: "
                    f"{', '.join(live_rx) or 'none'}"
                ),
            )
        )
    for s in silent_rx:
        sigs.append(
            FailureSignature(
                kind="receiver_failure",
                source=s,
                last_activity_ms=silent[s],
                detail=f"Receiver '{s}' silent after injection while senders continue",
            )
        )
    kinds = sorted({sig.kind for sig in sigs})
    classification = "+".join(kinds) if kinds else "none_detected"
    return sigs, classification, timeouts


def analyze_trajectory(
    events: list[TrajectoryEvent],
    *,
    scenario: FaultScenario | None = None,
    approved_ftti_ms: float | None = None,
    gateway_sources: Iterable[str] = (),
    receiver_sources: Iterable[str] | None = None,
    duplicate_window_ms: float = DEFAULT_DUPLICATE_WINDOW_MS,
) -> TrajectoryAnalysis:
    """Analyze trajectory events per source kind (read-only, deterministic)."""
    ftti = scenario.approved_ftti_ms if scenario is not None else approved_ftti_ms
    gateways = set(gateway_sources)
    receivers = (
        set(receiver_sources)
        if receiver_sources is not None
        else {e.source for e in events if e.event_type in {"actuate", "timeout"}}
    )
    analyses: dict[str, SourceKindAnalysis] = {}
    for kind in SOURCE_KINDS:
        evs = [e for e in events if e.source_kind == kind]
        if not evs:
            continue
        inj = _first(evs, "inject", None)
        det = _first(evs, "detect", inj)
        rea = _first(evs, "react", inj)
        rec = _first(evs, "recover", inj)
        dups, dedup = _duplicates(evs, duplicate_window_ms)
        sigs, classification, timeouts = _signatures(evs, inj, rec, gateways, receivers)
        analyses[kind] = SourceKindAnalysis(
            source_kind=kind,
            event_count=len(evs),
            injected_at_ms=inj,
            detected_at_ms=det,
            reacted_at_ms=rea,
            recovered_at_ms=rec,
            detection_latency_ms=det - inj if inj is not None and det is not None else None,
            reaction_time_ms=rea - inj if inj is not None and rea is not None else None,
            ftti=ftti_verdict(inj, rea, ftti),
            duplicate_actuations=dups,
            deduplicated_requests=dedup,
            signatures=sigs,
            failure_classification=classification,
            receiver_timeouts=timeouts,
        )
    return TrajectoryAnalysis(
        scenario_ref=scenario.id if scenario is not None else None,
        approved_ftti_ms=ftti,
        event_count=len(events),
        source_kinds=sorted(analyses),
        analyses=analyses,
        gateway_sources=sorted(gateways),
        receiver_sources=sorted(receivers),
    )


# --------------------------------------------------------------------------------------
# Recorded runs and scenario verdicts
# --------------------------------------------------------------------------------------


class FaultRunResult(BaseModel):
    id: str
    scenario_ref: str
    source_kind: str
    injected_at_ms: float | None = None
    detected_at_ms: float | None = None
    reacted_at_ms: float | None = None
    recovered_at_ms: float | None = None
    reaction_time_ms: float | None = None
    verdict: FttiVerdict
    reason: str = ""
    evidence_ref: str | None = None
    trace_artifact_ref: str = ""
    variant: str | None = None


class SourceKindVerdict(BaseModel):
    verdict: FttiVerdict
    runs: int
    passed: int = 0
    failed: int = 0
    undetermined: int = 0


class FaultScenarioResult(BaseModel):
    id: str
    name: str
    fault_type: str
    targets: list[str] = Field(default_factory=list)
    approved_ftti_ms: float | None = None
    expected_safe_state: str = ""
    safety_goal_ref: str | None = None
    runs: list[FaultRunResult] = Field(default_factory=list)
    verdicts_by_source_kind: dict[str, SourceKindVerdict] = Field(default_factory=dict)


class FaultScenarioReport(BaseModel):
    scenarios: list[FaultScenarioResult] = Field(default_factory=list)
    orphan_runs: list[FaultRunResult] = Field(default_factory=list)
    event_vocabulary: list[str] = Field(default_factory=lambda: list(EVENT_TYPES))


def run_result(run: FaultRun, scenario: FaultScenario | None) -> FaultRunResult:
    ftti = scenario.approved_ftti_ms if scenario is not None else None
    if run.injected_at_ms is None and ftti is not None:
        res = FttiResult(verdict="undetermined", approved_ftti_ms=ftti, reason="incomplete_run")
    else:
        res = ftti_verdict(run.injected_at_ms, run.reacted_at_ms, ftti)
    return FaultRunResult(
        id=run.id,
        scenario_ref=run.scenario_ref,
        source_kind=run.source_kind,
        injected_at_ms=run.injected_at_ms,
        detected_at_ms=run.detected_at_ms,
        reacted_at_ms=run.reacted_at_ms,
        recovered_at_ms=run.recovered_at_ms,
        reaction_time_ms=res.measured_ms,
        verdict=res.verdict,
        reason=res.reason,
        evidence_ref=run.evidence_ref,
        trace_artifact_ref=run.trace_artifact_ref,
        variant=run.variant,
    )


def _aggregate(results: list[FaultRunResult]) -> SourceKindVerdict:
    passed = sum(1 for r in results if r.verdict == "pass")
    failed = sum(1 for r in results if r.verdict == "fail")
    undet = sum(1 for r in results if r.verdict == "undetermined")
    verdict: FttiVerdict = "fail" if failed else ("undetermined" if undet else "pass")
    return SourceKindVerdict(
        verdict=verdict, runs=len(results), passed=passed, failed=failed, undetermined=undet
    )


def analyze_fault_scenarios(graph: ArchitectureGraph) -> FaultScenarioReport:
    """Scenario library with recorded runs and per-source-kind FTTI verdicts."""
    runs_by_scenario: dict[str, list[FaultRun]] = {}
    for run in graph.sorted_values(graph.fault_runs):
        runs_by_scenario.setdefault(run.scenario_ref, []).append(run)
    scenarios: list[FaultScenarioResult] = []
    for sc in graph.sorted_values(graph.fault_scenarios):
        results = [run_result(r, sc) for r in runs_by_scenario.get(sc.id, [])]
        verdicts: dict[str, SourceKindVerdict] = {
            kind: _aggregate([r for r in results if r.source_kind == kind])
            for kind in SOURCE_KINDS
            if any(r.source_kind == kind for r in results)
        }
        scenarios.append(
            FaultScenarioResult(
                id=sc.id,
                name=sc.name,
                fault_type=sc.fault_type,
                targets=list(sc.targets),
                approved_ftti_ms=sc.approved_ftti_ms,
                expected_safe_state=sc.expected_safe_state,
                safety_goal_ref=sc.safety_goal_ref,
                runs=results,
                verdicts_by_source_kind=verdicts,
            )
        )
    orphans = [
        run_result(r, None)
        for sid, runs in sorted(runs_by_scenario.items())
        if sid not in graph.fault_scenarios
        for r in runs
    ]
    return FaultScenarioReport(scenarios=scenarios, orphan_runs=orphans)
