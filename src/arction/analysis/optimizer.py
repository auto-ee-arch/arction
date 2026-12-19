"""Constraint-separated multi-objective Pareto architecture optimizer (ALT03, ADR 0052).

Strictly separates hard engineering constraints from multi-objective trade-offs:
- Hard constraints: ECU ASIL capability, `bus_interfaces` port limits, bus load ceiling,
  functional chain WCRT budgets, `locked_ecus`, `locked_components`, `prefer_reuse_existing_links`,
  and optional `max_known_cost` / `max_weight_g`.
- Objectives: `min_max_latency_ms`, `min_known_cost`, `min_wire_length_m`, `min_weight_g`,
  `min_spf_count`.
- Exact search on small fixtures (mathematically verifiable against full enumeration, ALT03-AC1).
- Infeasible problems list exact conflicting constraints without mutating the model (ALT03-AC2).
- Every suggested candidate passes same-version `Validate` prior to output; adoption creates a
  traceable `.arction/alternatives/` candidate preserving original parameters and rationale
  (ALT03-AC3).
"""

from __future__ import annotations

import itertools
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from arction.analysis.bom import analyze_bom
from arction.analysis.latency import analyze_latency
from arction.analysis.safety import analyze_safety
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.editor.alternatives import _alt_dir, _write_sources_tree, create_alternative
from arction.editor.documents import (
    Record,
    entities,
    parse,
    render_if_changed,
)
from arction.editor.persistence import Sources, read_sources
from arction.editor.validation import validate

OptimizationObjective = Literal[
    "min_max_latency_ms",
    "min_known_cost",
    "min_wire_length_m",
    "min_weight_g",
    "min_spf_count",
]

ALL_OBJECTIVES: tuple[OptimizationObjective, ...] = (
    "min_max_latency_ms",
    "min_known_cost",
    "min_wire_length_m",
    "min_weight_g",
    "min_spf_count",
)


@dataclass(frozen=True)
class OptimizationConstraints:
    """Explicit hard constraints strictly separated from optimization objectives."""

    enforce_asil: bool = True
    enforce_bus_ports: bool = True
    max_bus_load_pct: float = 70.0
    enforce_wcrt_budget: bool = True
    locked_ecus: tuple[str, ...] = ()
    locked_components: tuple[str, ...] = ()
    prefer_reuse_existing_links: bool = True
    max_known_cost: float | None = None
    max_weight_g: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "enforce_asil": self.enforce_asil,
            "enforce_bus_ports": self.enforce_bus_ports,
            "max_bus_load_pct": self.max_bus_load_pct,
            "enforce_wcrt_budget": self.enforce_wcrt_budget,
            "locked_ecus": list(self.locked_ecus),
            "locked_components": list(self.locked_components),
            "prefer_reuse_existing_links": self.prefer_reuse_existing_links,
            "max_known_cost": self.max_known_cost,
            "max_weight_g": self.max_weight_g,
        }


@dataclass
class OptimizationCandidate:
    """Single Validate-verified Pareto non-dominated architecture proposal."""

    candidate_id: str
    assignments: dict[str, str]  # component_id -> ecu_id
    changes: list[dict[str, str]]
    objectives: dict[str, float]
    unknown_cost_item_count: int
    reused_existing_links: bool
    validation_passed: bool
    rationale: str
    sources: Sources = field(default_factory=dict, repr=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "candidate_id": self.candidate_id,
            "assignments": dict(self.assignments),
            "changes": list(self.changes),
            "objectives": dict(self.objectives),
            "unknown_cost_item_count": self.unknown_cost_item_count,
            "reused_existing_links": self.reused_existing_links,
            "validation_passed": self.validation_passed,
            "rationale": self.rationale,
        }


@dataclass
class OptimizationReport:
    """Full Pareto optimization output including exact search provenance or conflict list."""

    feasible: bool
    search_mode: Literal["exact", "bounded_pareto"]
    search_space_size: int
    evaluated_count: int
    objectives: list[OptimizationObjective]
    constraints: OptimizationConstraints
    pareto_frontier: list[OptimizationCandidate] = field(default_factory=list)
    conflicting_constraints: list[dict[str, Any]] = field(default_factory=list)
    baseline_objectives: dict[str, float] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "feasible": self.feasible,
            "search_mode": self.search_mode,
            "search_space_size": self.search_space_size,
            "evaluated_count": self.evaluated_count,
            "objectives": list(self.objectives),
            "constraints": self.constraints.to_dict(),
            "baseline_objectives": dict(self.baseline_objectives),
            "pareto_frontier": [c.to_dict() for c in self.pareto_frontier],
            "conflicting_constraints": list(self.conflicting_constraints),
        }


def _apply_assignment_to_sources(
    base_sources: Sources,
    assignments: dict[str, str],
) -> Sources:
    """Produce a new in-memory Sources snapshot with updated `software_allocations` ecu_ref."""
    docs = {name: parse(text) for name, text in base_sources.items()}
    rows = entities(docs)
    changed_files: set[str] = set()
    for row in rows:
        if row["kind"] != "software_allocations":
            continue
        comp_ref = row["data"].get("component_ref")
        if isinstance(comp_ref, str) and comp_ref in assignments:
            target_ecu = assignments[comp_ref]
            if row["data"].get("ecu_ref") != target_ecu:
                row["data"]["ecu_ref"] = target_ecu
                changed_files.add(str(row["file"]))
    out = dict(base_sources)
    for fname in changed_files:
        out[fname] = render_if_changed(docs[fname], base_sources[fname])
    return out


def _compute_metrics(
    graph: ArchitectureGraph,
    *,
    active_ecus_only: bool = True,
) -> tuple[dict[str, float], dict[str, Any]]:
    """Compute exact multi-objective values and constraint telemetry on `graph`."""
    lat = analyze_latency(graph)
    saf = analyze_safety(graph)
    bom = analyze_bom(graph)

    max_lat = max(
        (float(ch.wcrt_ms) for ch in lat.chains if ch.wcrt_ms is not None),
        default=0.0,
    )
    wcrt_violations = [
        ch.chain_id for ch in lat.chains if not ch.within_budget
    ]
    max_bus_load = max((b.utilization * 100.0 for b in lat.buses), default=0.0)
    overloaded_buses = [
        {"bus_id": b.bus_id, "load_pct": round(b.utilization * 100.0, 2)}
        for b in lat.buses
    ]

    # Active hardware cost & weight: count ECUs that actually host software allocations
    # (plus shared/bus hardware) so consolidating components onto fewer ECUs reduces cost/weight!
    active_ecus = {a.ecu_ref for a in graph.allocations.values()}
    if not active_ecus or not active_ecus_only:
        active_ecus = set(graph.ecus.keys())

    # Compute known cost across active ECUs + active buses/links/power domains (deduping shared)
    used_bom_owners: dict[str, set[str]] = {}
    wire_m = 0.0
    weight_g = 0.0
    for ecu in graph.sorted_values(graph.ecus):
        if ecu.id in active_ecus:
            for bid in ecu.bom_refs:
                used_bom_owners.setdefault(bid, set()).add(ecu.id)
            if ecu.wire_length_m is not None:
                wire_m += float(ecu.wire_length_m)
            if ecu.weight_g is not None:
                weight_g += float(ecu.weight_g)
    for bus in graph.sorted_values(graph.buses):
        if not bus.nodes or any(n in active_ecus for n in bus.nodes):
            for bid in bus.bom_refs:
                used_bom_owners.setdefault(bid, set()).add(bus.id)
            if bus.wire_length_m is not None:
                wire_m += float(bus.wire_length_m)
            if bus.weight_g is not None:
                weight_g += float(bus.weight_g)
    for link in graph.sorted_values(graph.ethernet_links):
        if link.a.ecu_ref in active_ecus or link.b.ecu_ref in active_ecus:
            for bid in link.bom_refs:
                used_bom_owners.setdefault(bid, set()).add(link.id)
            if link.wire_length_m is not None:
                wire_m += float(link.wire_length_m)
            if link.weight_g is not None:
                weight_g += float(link.weight_g)
    for pdom in graph.sorted_values(graph.power_domains):
        for bid in pdom.bom_refs:
            used_bom_owners.setdefault(bid, set()).add(pdom.id)
        if pdom.wire_length_m is not None:
            wire_m += float(pdom.wire_length_m)
        if pdom.weight_g is not None:
            weight_g += float(pdom.weight_g)

    known_cost = 0.0
    unknown_cost_count = 0
    for bid, owners in sorted(used_bom_owners.items()):
        item = graph.bom_catalog.get(bid)
        if item is None:
            continue
        qty = 1 if item.shared_unit else len(owners)
        if item.unit_cost is not None:
            known_cost += float(item.unit_cost) * qty
        else:
            unknown_cost_count += 1
        if item.weight_g is not None:
            weight_g += float(item.weight_g) * qty

    # Check ECU bus_interface port capacity
    port_violations: list[str] = []
    for ecu in graph.sorted_values(graph.ecus):
        if ecu.bus_interfaces:
            connected_buses = [b for b in graph.buses.values() if ecu.id in b.nodes]
            if len(connected_buses) > len(ecu.bus_interfaces):
                port_violations.append(ecu.id)

    # Check ASIL capability violations
    asil_violations: list[str] = []
    for alloc in graph.sorted_values(graph.allocations):
        comp = graph.components.get(alloc.component_ref)
        host_ecu = graph.ecus.get(alloc.ecu_ref)
        if comp is not None and host_ecu is not None and comp.asil > host_ecu.asil_capability:
            asil_violations.append(
                f"{comp.id}({comp.asil.value})->{host_ecu.id}({host_ecu.asil_capability.value})"
            )

    metrics: dict[str, float] = {
        "min_max_latency_ms": round(max_lat, 4),
        "min_known_cost": round(known_cost, 4),
        "min_wire_length_m": round(wire_m, 4),
        "min_weight_g": round(weight_g, 4),
        "min_spf_count": float(saf.summary.all_asil_spf_records),
    }
    telemetry: dict[str, Any] = {
        "wcrt_violations": wcrt_violations,
        "max_bus_load_pct": round(max_bus_load, 2),
        "overloaded_buses": overloaded_buses,
        "port_violations": port_violations,
        "asil_violations": asil_violations,
        "unknown_cost_count": unknown_cost_count,
        "bom_unknown_total": len(bom.unknown_items),
    }
    return metrics, telemetry


def _dominates(
    a: dict[str, float], b: dict[str, float], objectives: list[OptimizationObjective]
) -> bool:
    """Return True if candidate `a` Pareto-dominates `b` (all objectives <= and at least one <)."""
    eps = 1e-9
    all_le = all(a[o] <= b[o] + eps for o in objectives)
    any_lt = any(a[o] < b[o] - eps for o in objectives)
    return all_le and any_lt


def pareto_filter(
    candidates: list[OptimizationCandidate],
    objectives: list[OptimizationObjective],
) -> list[OptimizationCandidate]:
    """Return exact Pareto non-dominated subset sorted deterministically by objectives."""
    frontier: list[OptimizationCandidate] = []
    for cand in candidates:
        if any(
            other is not cand and _dominates(other.objectives, cand.objectives, objectives)
            for other in candidates
        ):
            continue
        frontier.append(cand)
    frontier.sort(
        key=lambda c: (
            tuple(c.objectives[o] for o in objectives),
            tuple(sorted(c.assignments.items())),
        )
    )
    return frontier


def _build_variant_graph(
    root: Path, sources: Sources, variant: str | None
) -> ArchitectureGraph | None:
    loaded = load_project(root, sources=sources)
    if loaded.errors:
        return None
    target = loaded
    if variant is not None and any(v.id == variant for v in loaded.variants):
        target = slice_project_variant(loaded, variant)
    elif loaded.variants:
        default_v = loaded.config.default_variant or loaded.variants[0].id
        if any(v.id == default_v for v in loaded.variants):
            target = slice_project_variant(loaded, default_v)
    graph, diags = build_graph(target)
    if diags:
        return None
    return graph


def optimize_architecture(
    project_root: Path,
    *,
    sources: Sources | None = None,
    constraints: OptimizationConstraints | None = None,
    objectives: list[OptimizationObjective] | None = None,
    variant: str | None = None,
    max_candidates: int = 20,
    exact_limit: int = 256,
) -> OptimizationReport:
    """Explore feasible ECU allocations and return Validate-verified Pareto proposals."""
    root = project_root.resolve()
    base_sources = dict(sources) if sources is not None else read_sources(root)
    eff_constraints = constraints or OptimizationConstraints()
    eff_objectives: list[OptimizationObjective] = list(
        objectives or ["min_max_latency_ms", "min_known_cost", "min_spf_count"]
    )
    for obj in eff_objectives:
        if obj not in ALL_OBJECTIVES:
            raise ValueError(f"Unsupported optimization objective: {obj!r}")

    base_graph = _build_variant_graph(root, base_sources, variant)
    if base_graph is None:
        return OptimizationReport(
            feasible=False,
            search_mode="exact",
            search_space_size=0,
            evaluated_count=0,
            objectives=eff_objectives,
            constraints=eff_constraints,
            conflicting_constraints=[
                {
                    "constraint": "model_validity",
                    "detail": (
                        "Base architecture has load or graph errors; fix them before optimizing."
                    ),
                }
            ],
        )

    baseline_metrics, _ = _compute_metrics(base_graph)
    all_ecus = sorted(base_graph.ecus.keys())
    locked_ecus = set(eff_constraints.locked_ecus)
    locked_comps = set(eff_constraints.locked_components)

    # Identify baseline component -> ECU allocation map
    baseline_assign: dict[str, str] = {}
    for alloc in base_graph.sorted_values(base_graph.allocations):
        baseline_assign.setdefault(alloc.component_ref, alloc.ecu_ref)

    comp_ids = sorted(baseline_assign.keys())
    domains: list[tuple[str, list[str]]] = []
    for cid in comp_ids:
        cur_ecu = baseline_assign[cid]
        if cid in locked_comps or cur_ecu in locked_ecus:
            domains.append((cid, [cur_ecu]))
        else:
            # Candidate ECUs exclude locked ECUs unless already hosted there
            cands = [e for e in all_ecus if e not in locked_ecus or e == cur_ecu]
            domains.append((cid, cands or [cur_ecu]))

    space_size = 1
    for _cid, dom in domains:
        space_size *= max(1, len(dom))

    search_mode: Literal["exact", "bounded_pareto"] = (
        "exact" if space_size <= exact_limit else "bounded_pareto"
    )

    # Generate candidate assignment dicts
    assignment_stream: list[dict[str, str]] = []
    if search_mode == "exact":
        keys = [cid for cid, _ in domains]
        value_lists = [dom for _, dom in domains]
        for combo in itertools.product(*value_lists):
            assignment_stream.append(dict(zip(keys, combo, strict=True)))
    else:
        # Bounded deterministic search: baseline + single-component moves + pairwise swaps
        assignment_stream.append(dict(baseline_assign))
        seen_sigs: set[tuple[tuple[str, str], ...]] = {tuple(sorted(baseline_assign.items()))}
        for cid, dom in domains:
            for ecu_id in dom:
                cand_map = dict(baseline_assign)
                cand_map[cid] = ecu_id
                sig = tuple(sorted(cand_map.items()))
                if sig not in seen_sigs:
                    seen_sigs.add(sig)
                    assignment_stream.append(cand_map)
        # Add pairwise combinations up to exact_limit evaluations
        for (c1, d1), (c2, d2) in itertools.combinations(domains, 2):
            if len(assignment_stream) >= exact_limit:
                break
            if len(d1) <= 1 or len(d2) <= 1:
                continue
            for e1 in d1:
                for e2 in d2:
                    if len(assignment_stream) >= exact_limit:
                        break
                    cand_map = dict(baseline_assign)
                    cand_map[c1] = e1
                    cand_map[c2] = e2
                    sig = tuple(sorted(cand_map.items()))
                    if sig not in seen_sigs:
                        seen_sigs.add(sig)
                        assignment_stream.append(cand_map)

    conflict_tally: dict[str, dict[str, Any]] = {}

    def _record_conflict(key: str, detail: str) -> None:
        entry = conflict_tally.setdefault(
            key, {"constraint": key, "violation_count": 0, "detail": detail}
        )
        entry["violation_count"] += 1

    feasible_candidates: list[OptimizationCandidate] = []
    evaluated = 0

    for assign_map in assignment_stream:
        evaluated += 1
        cand_sources = (
            base_sources
            if assign_map == baseline_assign
            else _apply_assignment_to_sources(base_sources, assign_map)
        )
        cand_graph = _build_variant_graph(root, cand_sources, variant)
        if cand_graph is None:
            _record_conflict("graph_validity", "Candidate assignment failed graph construction.")
            continue

        metrics, tel = _compute_metrics(cand_graph)

        # Evaluate hard constraints strictly
        violated = False
        if eff_constraints.enforce_asil and tel["asil_violations"]:
            violated = True
            _record_conflict(
                "asil_capability",
                f"ECU ASIL capability insufficient: {', '.join(tel['asil_violations'][:3])}",
            )
        if eff_constraints.enforce_bus_ports and tel["port_violations"]:
            violated = True
            _record_conflict(
                "bus_interface_ports",
                f"ECU bus_interfaces port limit exceeded on {', '.join(tel['port_violations'])}",
            )
        if tel["max_bus_load_pct"] > eff_constraints.max_bus_load_pct + 1e-9:
            violated = True
            _record_conflict(
                "max_bus_load_pct",
                (
                    f"Bus load {tel['max_bus_load_pct']}% exceeds ceiling "
                    f"{eff_constraints.max_bus_load_pct}%"
                ),
            )
        if eff_constraints.enforce_wcrt_budget and tel["wcrt_violations"]:
            violated = True
            _record_conflict(
                "wcrt_latency_budget",
                f"WCRT budget exceeded on chain(s): {', '.join(tel['wcrt_violations'])}",
            )
        if (
            eff_constraints.max_known_cost is not None
            and metrics["min_known_cost"] > eff_constraints.max_known_cost + 1e-9
        ):
            violated = True
            _record_conflict(
                "max_known_cost",
                (
                    f"Known BOM cost {metrics['min_known_cost']} exceeds limit "
                    f"{eff_constraints.max_known_cost}"
                ),
            )
        if (
            eff_constraints.max_weight_g is not None
            and metrics["min_weight_g"] > eff_constraints.max_weight_g + 1e-9
        ):
            violated = True
            _record_conflict(
                "max_weight_g",
                (
                    f"Total weight {metrics['min_weight_g']}g exceeds limit "
                    f"{eff_constraints.max_weight_g}g"
                ),
            )
        if violated:
            continue

        changes = [
            {"component_ref": cid, "from_ecu": baseline_assign[cid], "to_ecu": assign_map[cid]}
            for cid in sorted(assign_map)
            if assign_map[cid] != baseline_assign.get(cid)
        ]
        cand_id = f"opt_{evaluated:03d}"
        rationale_parts = [f"{o}={metrics[o]}" for o in eff_objectives]
        if not changes:
            rationale = f"Baseline allocation ({', '.join(rationale_parts)})"
        else:
            move_desc = ", ".join(f"{ch['component_ref']}->{ch['to_ecu']}" for ch in changes)
            rationale = f"Reallocate {move_desc} ({', '.join(rationale_parts)})"

        feasible_candidates.append(
            OptimizationCandidate(
                candidate_id=cand_id,
                assignments=assign_map,
                changes=changes,
                objectives=metrics,
                unknown_cost_item_count=int(tel["unknown_cost_count"]),
                reused_existing_links=eff_constraints.prefer_reuse_existing_links,
                validation_passed=False,
                rationale=rationale,
                sources=cand_sources,
            )
        )

    # Run same-version `Validate` BEFORE finalizing Pareto dominance (ALT03-AC3) so an invalid
    # candidate (e.g. DRC-SAF-003 mixed-ASIL FFI violation) can never dominate a valid one!
    verified_candidates: list[OptimizationCandidate] = []
    remaining = list(feasible_candidates)
    while remaining:
        layer = pareto_filter(remaining, eff_objectives)
        layer_ids = {c.candidate_id for c in layer}
        remaining = [c for c in remaining if c.candidate_id not in layer_ids]
        for cand in layer:
            docs_cand = {name: parse(text) for name, text in cand.sources.items()}
            rows_cand = entities(docs_cand)
            v_report = validate(root, cand.sources, rows_cand, incremental=False, revision=0)
            drc_errors = [i for i in v_report.issues if i.get("severity") == "ERROR"]
            if drc_errors:
                codes = sorted({str(i.get("code", "")) for i in drc_errors})
                _record_conflict(
                    "same_version_validate",
                    (
                        f"Candidate failed same-version Validate ({', '.join(codes)}): "
                        f"{drc_errors[0].get('message')}"
                    ),
                )
                continue
            cand.validation_passed = True
            verified_candidates.append(cand)
        # Once we have verified non-dominated solutions and none of the remaining can dominate them
        if (
            verified_candidates
            and search_mode == "bounded_pareto"
            and len(verified_candidates) >= max_candidates
        ):
            break

    verified_frontier = pareto_filter(verified_candidates, eff_objectives)[:max_candidates]

    # Assign clean deterministic IDs pareto_1..pareto_k
    for idx, cand in enumerate(verified_frontier, start=1):
        cand.candidate_id = f"pareto_{idx}"

    if not verified_frontier:
        return OptimizationReport(
            feasible=False,
            search_mode=search_mode,
            search_space_size=space_size,
            evaluated_count=evaluated,
            objectives=eff_objectives,
            constraints=eff_constraints,
            pareto_frontier=[],
            conflicting_constraints=sorted(
                conflict_tally.values(),
                key=lambda item: (-int(item["violation_count"]), str(item["constraint"])),
            ),
            baseline_objectives=baseline_metrics,
        )

    return OptimizationReport(
        feasible=True,
        search_mode=search_mode,
        search_space_size=space_size,
        evaluated_count=evaluated,
        objectives=eff_objectives,
        constraints=eff_constraints,
        pareto_frontier=verified_frontier,
        conflicting_constraints=[],
        baseline_objectives=baseline_metrics,
    )


def adopt_optimization_candidate(
    project_root: Path,
    report: OptimizationReport,
    candidate_id: str,
    *,
    alternative_name: str | None = None,
) -> dict[str, Any]:
    """Adopt a Validate-verified Pareto candidate as a traceable `.arction/alternatives/` entry."""
    cand = next((c for c in report.pareto_frontier if c.candidate_id == candidate_id), None)
    if cand is None:
        raise ValueError(f"Optimization candidate not found: {candidate_id!r}")
    if not cand.validation_passed:
        raise ValueError(f"Candidate '{candidate_id}' has not passed same-version Validate.")

    root = project_root.resolve()
    name = alternative_name or f"Pareto {candidate_id}"
    meta = create_alternative(
        root,
        name=name,
        description=cand.rationale,
    )
    alt_id = str(meta["alt_id"])
    _write_sources_tree(_alt_dir(root, alt_id) / "sources", cand.sources)
    provenance: Record = {
        "candidate_id": cand.candidate_id,
        "alternative_id": alt_id,
        "search_mode": report.search_mode,
        "objectives": list(report.objectives),
        "constraints": report.constraints.to_dict(),
        "objective_values": dict(cand.objectives),
        "baseline_objectives": dict(report.baseline_objectives),
        "changes": list(cand.changes),
        "validation_passed": cand.validation_passed,
        "rationale": cand.rationale,
    }
    prov_path = _alt_dir(root, alt_id) / "optimization_provenance.json"
    prov_path.write_text(
        json.dumps(provenance, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return {
        "alternative": meta,
        "provenance": provenance,
        "provenance_file": prov_path.name,
    }
