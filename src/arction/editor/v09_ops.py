"""Studio RPC handlers for Arction v0.9 BOM, Pareto optimizer, and offline OTA (ADR 0052-0053)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from arction.analysis.bom import analyze_bom
from arction.analysis.optimizer import (
    ALL_OBJECTIVES,
    OptimizationConstraints,
    OptimizationObjective,
    adopt_optimization_candidate,
    optimize_architecture,
)
from arction.analysis.ota import analyze_ota, simulate_ota_campaign
from arction.editor.documents import Record
from arction.editor.safety_ops import Handler

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
    from arction.editor.session import ProjectSession


def _active_graph(session: ProjectSession, params: Record) -> ArchitectureGraph:
    variant = str(params.get("variant") or "")
    with session._lock:
        graph = session.report.graphs.get(variant)
        if graph is None and session.report.graphs:
            graph = next(iter(session.report.graphs.values()))
    if graph is None:
        raise ValueError("Project graph is unavailable; resolve schema or load errors first.")
    return graph


def _parse_constraints(raw: Any) -> OptimizationConstraints:
    if not isinstance(raw, dict):
        return OptimizationConstraints()
    return OptimizationConstraints(
        enforce_asil=bool(raw.get("enforce_asil", True)),
        enforce_bus_ports=bool(raw.get("enforce_bus_ports", True)),
        max_bus_load_pct=float(raw.get("max_bus_load_pct", 70.0)),
        enforce_wcrt_budget=bool(raw.get("enforce_wcrt_budget", True)),
        locked_ecus=tuple(str(x) for x in (raw.get("locked_ecus") or []) if str(x)),
        locked_components=tuple(str(x) for x in (raw.get("locked_components") or []) if str(x)),
        prefer_reuse_existing_links=bool(raw.get("prefer_reuse_existing_links", True)),
        max_known_cost=(
            float(raw["max_known_cost"]) if raw.get("max_known_cost") is not None else None
        ),
        max_weight_g=float(raw["max_weight_g"]) if raw.get("max_weight_g") is not None else None,
    )


def _parse_objectives(raw: Any) -> list[OptimizationObjective]:
    if not isinstance(raw, list) or not raw:
        return ["min_max_latency_ms", "min_known_cost", "min_spf_count"]
    out: list[OptimizationObjective] = []
    for item in raw:
        val = str(item)
        matched = next((o for o in ALL_OBJECTIVES if o == val), None)
        if matched is None:
            raise ValueError(f"Unsupported objective: {val!r}")
        out.append(matched)
    return out


def bom_report_rpc(session: ProjectSession, params: Record) -> Record:
    """Return BOM resource and known/unknown cost report for the active variant."""
    graph = _active_graph(session, params)
    return analyze_bom(graph).to_dict()


def optimizer_run_rpc(session: ProjectSession, params: Record) -> Record:
    """Run constraint-separated multi-objective Pareto optimization without mutating the model."""
    constraints = _parse_constraints(params.get("constraints"))
    objectives = _parse_objectives(params.get("objectives"))
    variant = str(params["variant"]) if isinstance(params.get("variant"), str) else None
    max_candidates = int(params.get("max_candidates", 20))
    report = optimize_architecture(
        session.root,
        sources=session.sources,
        constraints=constraints,
        objectives=objectives,
        variant=variant,
        max_candidates=max_candidates,
    )
    return report.to_dict()


def optimizer_adopt_rpc(session: ProjectSession, params: Record) -> Record:
    """Adopt a Pareto candidate into `.arction/alternatives/` with full parameter provenance."""
    session._require_writable()
    candidate_id = str(params.get("candidate_id") or "").strip()
    if not candidate_id:
        raise ValueError("candidate_id is required.")
    constraints = _parse_constraints(params.get("constraints"))
    objectives = _parse_objectives(params.get("objectives"))
    variant = str(params["variant"]) if isinstance(params.get("variant"), str) else None
    alt_name = (
        str(params["alternative_name"]).strip()
        if isinstance(params.get("alternative_name"), str) and params["alternative_name"].strip()
        else None
    )
    report = optimize_architecture(
        session.root,
        sources=session.sources,
        constraints=constraints,
        objectives=objectives,
        variant=variant,
    )
    return adopt_optimization_candidate(
        session.root,
        report,
        candidate_id,
        alternative_name=alt_name,
    )


def ota_report_rpc(session: ProjectSession, params: Record) -> Record:
    """Return offline OTA campaign DAG, interlock matrix, and power-loss traces."""
    graph = _active_graph(session, params)
    return analyze_ota(graph).to_dict()


def ota_simulate_rpc(session: ProjectSession, params: Record) -> Record:
    """Run interactive offline OTA interlock & power-loss simulation (zero vehicle commands)."""
    graph = _active_graph(session, params)
    campaign_id = str(params.get("campaign_id") or "").strip()
    if not campaign_id:
        raise ValueError("campaign_id is required.")
    inject_ecu = (
        str(params["inject_power_loss_ecu"]).strip()
        if isinstance(params.get("inject_power_loss_ecu"), str)
        and params["inject_power_loss_ecu"].strip()
        else None
    )
    return simulate_ota_campaign(
        graph,
        campaign_id,
        park_confirmed=bool(params.get("park_confirmed", True)),
        driver_consent=bool(params.get("driver_consent", True)),
        diag_active=bool(params.get("diag_active", False)),
        inject_power_loss_ecu=inject_ecu,
    )


METHODS: dict[str, Handler] = {
    "bom.report": bom_report_rpc,
    "optimizer.run": optimizer_run_rpc,
    "optimizer.adopt": optimizer_adopt_rpc,
    "ota.report": ota_report_rpc,
    "ota.simulate": ota_simulate_rpc,
}
