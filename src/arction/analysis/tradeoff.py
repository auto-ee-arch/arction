"""Locked-scope multi-dimension architecture trade-off comparison (ALT02, ADR 0045).

Evaluates 2..N architecture candidates (main model, local `.arction/alternatives/<id>`,
standalone YAML project paths, or immutable release bundles such as B1/B2) under
identical locked `{variant, operating_mode, policy_stage}` across eight dimensions:
  1. Bus load & frame count
  2. Functional chain WCRT & budget margins
  3. Scope-aware safety single-point faults (ADR 0032 / REG-016)
  4. Power consumption & single-fault impacted nodes
  5. ECU communication & hardware I/O port utilization
  6. Optional estimated cost (missing cost -> 'unknown', STRICTLY excluded from ranking)
  7. Harness / zone / physical link impact
  8. Affected requirements & functional chains

Every delta exposes `common_scope`, `added_scope`, `removed_scope`, `confidence`,
and drill-down lists of exact contributing entity IDs and input parameters.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from arction.analysis.bom import analyze_bom
from arction.analysis.latency import analyze_bus_rta, analyze_latency
from arction.analysis.safety import (
    SafetyAnalysisReport,
    analyze_safety,
    compare_safety_reports,
)
from arction.core.baseline_diff import _load_json, _load_safety_report, _resolve_bundle_dir
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_project_variant
from arction.editor.alternatives import _alt_dir, _read_meta
from arction.editor.persistence import Sources

Confidence = Literal["measured", "modeled", "estimated", "unknown"]
_COST_TAG_RE = re.compile(r"^(?:cost|cost_usd|bom_cost)\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)$", re.I)


@dataclass
class _EvaluatedCandidate:
    candidate_id: str
    label: str
    source_kind: Literal["main", "alternative", "project", "release_bundle"]
    variant: str | None
    operating_mode: str
    policy_stage: str | None
    entity_ids: set[str]
    entity_hashes: dict[str, str]
    entity_meta: dict[str, dict[str, Any]]
    bus_loads: dict[str, dict[str, Any]]
    wcrt: dict[str, dict[str, Any]]
    safety_report: SafetyAnalysisReport | None
    power: dict[str, Any]
    ecu_ports: dict[str, dict[str, Any]]
    cost_total: float | None
    cost_breakdown: dict[str, float]
    cost_status: Literal["estimated", "unknown"]
    harness_zone: dict[str, Any]
    req_by_entity: dict[str, list[str]] = field(default_factory=dict)
    chains_by_entity: dict[str, list[str]] = field(default_factory=dict)


def _extract_tag_costs(graph: ArchitectureGraph) -> dict[str, float]:
    costs: dict[str, float] = {}
    for ecu in graph.sorted_values(graph.ecus):
        for tag in ecu.tags:
            m = _COST_TAG_RE.match(tag.strip())
            if m:
                costs[ecu.id] = float(m.group(1))
    for bus in graph.sorted_values(graph.buses):
        for tag in bus.tags:
            m = _COST_TAG_RE.match(tag.strip())
            if m:
                costs[bus.id] = float(m.group(1))
    return costs


def _resolve_variant_slice(
    project: LoadedProject, variant: str | None
) -> tuple[LoadedProject, str | None]:
    target = variant or project.config.default_variant
    if target and any(v.id == target for v in project.variants):
        return slice_project_variant(project, target), target
    return project, target


def _evaluate_graph(
    candidate_id: str,
    label: str,
    source_kind: Literal["main", "alternative", "project"],
    project: LoadedProject,
    *,
    variant: str | None,
    operating_mode: str,
    policy_stage: str | None,
    cost_estimates: dict[str, float] | None = None,
) -> _EvaluatedCandidate:
    sliced, active_variant = _resolve_variant_slice(project, variant)
    graph, _errors = build_graph(sliced)

    # 1. Bus load & frame count
    bus_loads: dict[str, dict[str, Any]] = {}
    for bus in graph.sorted_values(graph.buses):
        rta = analyze_bus_rta(graph, bus)
        frame_rows = [
            {
                "frame_id": f.frame_id,
                "can_id": f"0x{f.can_id:X}",
                "dlc": f.dlc,
                "period_ms": f.period_ms,
                "c_worst_ms": round(f.c_worst_ms, 4),
                "wcrt_ms": round(f.wcrt_ms, 4) if f.wcrt_ms is not None else None,
            }
            for f in rta.frames
        ]
        util_pct = round(rta.utilization * 100.0, 2)
        bus_loads[bus.id] = {
            "bus_id": bus.id,
            "name": bus.name,
            "bus_type": bus.bus_type,
            "bitrate_bps": bus.effective_bitrate_bps,
            "data_bitrate_bps": bus.effective_data_bitrate_bps,
            "utilization_pct": util_pct,
            "frame_count": len(rta.frames),
            "all_schedulable": rta.all_schedulable,
            "frames": frame_rows,
        }

    # 2. Functional chain WCRT
    latency_report = analyze_latency(graph)
    wcrt: dict[str, dict[str, Any]] = {}
    for ch in latency_report.chains:
        wcrt[ch.chain_id] = {
            "chain_id": ch.chain_id,
            "name": ch.chain_name,
            "asil": ch.asil,
            "budget_ms": ch.budget_ms,
            "wcrt_ms": round(ch.wcrt_ms, 3) if ch.wcrt_ms is not None else None,
            "slack_ms": round(ch.slack_ms, 3) if ch.slack_ms is not None else None,
            "within_budget": ch.within_budget,
            "hops": [
                {
                    "entity_id": h.entity_id,
                    "kind": h.kind,
                    "label": h.label,
                    "latency_ms": round(h.latency_ms, 3),
                }
                for h in ch.critical_path
            ],
        }

    # 3. Safety SPF
    safety_report = analyze_safety(graph, variant=active_variant)

    # 4. Power consumption
    res = build_resource_report(graph)
    pwr_modes = res.get("power", {}).get("modes", {})
    selected_mode = operating_mode if operating_mode in pwr_modes else (
        "typical" if "typical" in pwr_modes else next(iter(sorted(pwr_modes)), operating_mode)
    )
    mode_data = pwr_modes.get(selected_mode, {})
    normal = mode_data.get("normal", {})
    resources_list = normal.get("resources", [])
    source_rows = [r for r in resources_list if r.get("kind") == "source"]
    total_w = round(sum(float(r.get("usage_w", 0.0)) for r in source_rows), 3)
    control_w = round(sum(float(r.get("control_w", 0.0)) for r in source_rows), 3)
    actuation_w = round(sum(float(r.get("actuation_w", 0.0)) for r in source_rows), 3)
    single_fault_nodes: set[str] = set()
    for fail in mode_data.get("failures", []):
        for node_id in fail.get("unsupplied", []):
            single_fault_nodes.add(str(node_id))
    power = {
        "operating_mode": selected_mode,
        "total_w": total_w,
        "control_w": control_w,
        "actuation_w": actuation_w,
        "overloaded": list(normal.get("overloaded", [])),
        "unsupplied": list(normal.get("unsupplied", [])),
        "single_fault_impacted_nodes": sorted(single_fault_nodes),
        "sources": source_rows,
    }

    # 5. ECU port usage
    ecu_ports: dict[str, dict[str, Any]] = {}
    io_by_ecu: dict[str, int] = {}
    for alloc in graph.sorted_values(graph.io_allocations):
        io_by_ecu[alloc.ecu_ref] = io_by_ecu.get(alloc.ecu_ref, 0) + 1
    bus_count_by_ecu: dict[str, int] = {}
    for bus in graph.sorted_values(graph.buses):
        for nid in bus.nodes:
            bus_count_by_ecu[nid] = bus_count_by_ecu.get(nid, 0) + 1
    for ecu in graph.sorted_values(graph.ecus):
        comm_used = max(
            bus_count_by_ecu.get(ecu.id, 0),
            sum(1 for bi in ecu.bus_interfaces if bi.assigned_bus_ref is not None),
        )
        comm_cap = len(ecu.bus_interfaces) + len(ecu.ethernet_ports)
        io_used = io_by_ecu.get(ecu.id, 0)
        io_cap = len(ecu.hardware_channels)
        ecu_ports[ecu.id] = {
            "ecu_id": ecu.id,
            "name": ecu.name,
            "comm_ports_used": comm_used,
            "comm_ports_capacity": comm_cap,
            "eth_ports": len(ecu.ethernet_ports),
            "io_channels_used": io_used,
            "io_channels_capacity": io_cap,
        }

    # 6. Optional estimated cost (ALT02-AC3 & HW03: missing -> "unknown", never zeroed)
    bom_rep = analyze_bom(graph)
    bom_costs: dict[str, float] = {}
    for line in bom_rep.line_items:
        if line.line_cost is not None:
            bom_costs[line.bom_id] = line.line_cost
    tag_costs = _extract_tag_costs(graph)
    merged_costs: dict[str, float] = {**bom_costs, **tag_costs, **(cost_estimates or {})}
    if merged_costs and not bom_rep.unknown_items:
        cost_total: float | None = round(sum(merged_costs.values()), 2)
        cost_status: Literal["estimated", "unknown"] = "estimated"
    elif merged_costs:
        # Known subtotal available alongside unknown items; preserve known breakdown
        cost_total = round(sum(merged_costs.values()), 2)
        cost_status = "unknown"
    else:
        cost_total = None
        cost_status = "unknown"

    # 7. Harness / zone / physical link impact
    harness_zone = {
        "ecu_count": len(graph.ecus),
        "bus_count": len(graph.buses),
        "ethernet_link_count": len(graph.ethernet_links),
        "harness_count": len(graph.harnesses),
        "wire_count": len(graph.wires),
        "routing_count": len(graph.routings),
        "bus_ids": sorted(graph.buses),
        "link_ids": sorted(graph.ethernet_links),
        "routing_ids": sorted(graph.routings),
    }

    # 8. Entity hashes & requirement/chain provenance
    entity_ids: set[str] = set()
    entity_hashes: dict[str, str] = {}
    entity_meta: dict[str, dict[str, Any]] = {}
    req_by_entity: dict[str, list[str]] = {}
    chains_by_entity: dict[str, list[str]] = {}

    collections = (
        ("requirement", graph.requirements),
        ("function", graph.functions),
        ("component", graph.components),
        ("chain", graph.chains),
        ("signal", graph.signals),
        ("frame", graph.frames),
        ("pdu", graph.pdus),
        ("service", graph.services),
        ("ecu", graph.ecus),
        ("bus", graph.buses),
        ("ethernet_link", graph.ethernet_links),
        ("power_domain", graph.power_domains),
        ("software_allocation", graph.allocations),
        ("communication_binding", graph.comm_bindings),
        ("signal_routing", graph.routings),
        ("service_endpoint", graph.service_endpoints),
        ("service_instance", graph.service_instances),
        ("ethernet_flow", graph.ethernet_flows),
        ("diagnostic_path", graph.diagnostic_paths),
    )
    for kind, mapping in collections:
        for eid, obj in mapping.items():
            entity_ids.add(eid)
            dumped = json.dumps(obj.model_dump(mode="json"), sort_keys=True)
            entity_hashes[eid] = dumped
            entity_meta[eid] = {
                "id": eid,
                "kind": kind,
                "name": getattr(obj, "name", getattr(obj, "title", eid)),
            }
            reqs = list(getattr(obj, "req_refs", []))
            if reqs:
                req_by_entity[eid] = sorted(reqs)

    for chain in graph.sorted_values(graph.chains):
        for step in chain.steps:
            chains_by_entity.setdefault(step.interface, []).append(chain.id)
        for ft in safety_report.fault_trees:
            if ft.chain_id == chain.id:
                for node in ft.nodes:
                    if node.entity_id:
                        chains_by_entity.setdefault(node.entity_id, []).append(chain.id)

    return _EvaluatedCandidate(
        candidate_id=candidate_id,
        label=label,
        source_kind=source_kind,
        variant=active_variant,
        operating_mode=selected_mode,
        policy_stage=policy_stage,
        entity_ids=entity_ids,
        entity_hashes=entity_hashes,
        entity_meta=entity_meta,
        bus_loads=bus_loads,
        wcrt=wcrt,
        safety_report=safety_report,
        power=power,
        ecu_ports=ecu_ports,
        cost_total=cost_total,
        cost_breakdown=merged_costs,
        cost_status=cost_status,
        harness_zone=harness_zone,
        req_by_entity=req_by_entity,
        chains_by_entity={k: sorted(set(v)) for k, v in chains_by_entity.items()},
    )


def _evaluate_release_bundle(
    candidate_id: str,
    label: str,
    bundle_root: Path,
    *,
    variant: str | None,
    operating_mode: str,
    policy_stage: str | None,
    cost_estimates: dict[str, float] | None = None,
) -> _EvaluatedCandidate:
    bundle_dir = _resolve_bundle_dir(bundle_root, variant)
    graph_payload = _load_json(bundle_dir / "graph.json")
    lat_payload = _load_json(bundle_dir / "timing" / "latency.json")
    safety_report = _load_safety_report(bundle_dir, graph_payload)

    entities_raw: dict[str, Any] = graph_payload.get("entities", {})
    entity_ids = set(entities_raw)
    entity_hashes = {
        eid: str(ent.get("hash") or json.dumps(ent, sort_keys=True))
        for eid, ent in entities_raw.items()
        if isinstance(ent, dict)
    }
    entity_meta = {
        eid: {
            "id": eid,
            "kind": ent.get("kind", "unknown"),
            "name": ent.get("name", eid),
        }
        for eid, ent in entities_raw.items()
        if isinstance(ent, dict)
    }

    # Bus loads from graph.json + timing/latency.json
    bus_loads: dict[str, dict[str, Any]] = {}
    rta_buses = {
        b["bus_id"]: b
        for b in lat_payload.get("buses", [])
        if isinstance(b, dict) and isinstance(b.get("bus_id"), str)
    }
    net_vp = graph_payload.get("viewpoints", {}).get("network", {})
    for bus in net_vp.get("buses", []):
        if not isinstance(bus, dict) or not isinstance(bus.get("id"), str):
            continue
        bid = bus["id"]
        rta_bus = rta_buses.get(bid, {})
        raw_util = rta_bus.get("utilization")
        if isinstance(raw_util, (int, float)):
            util_pct = round(float(raw_util) * 100.0, 2)
        else:
            lp = bus.get("load_percent", bus.get("load_pct", 0.0))
            util_pct = round(float(lp or 0.0), 2)
        frames = rta_bus.get("frames", [])
        frame_count = len(frames) if frames else int(bus.get("frame_count") or 0)
        bus_loads[bid] = {
            "bus_id": bid,
            "name": bus.get("name", bid),
            "bus_type": bus.get("bus_type"),
            "bitrate_bps": bus.get("bitrate_bps"),
            "data_bitrate_bps": bus.get("data_bitrate_bps"),
            "utilization_pct": util_pct,
            "frame_count": frame_count,
            "all_schedulable": bool(rta_bus.get("all_schedulable", True)),
            "frames": frames,
        }

    # WCRT
    wcrt: dict[str, dict[str, Any]] = {}
    for ch in lat_payload.get("chains", []):
        if isinstance(ch, dict) and isinstance(ch.get("chain_id"), str):
            wcrt[ch["chain_id"]] = {
                "chain_id": ch["chain_id"],
                "name": ch.get("chain_name", ch["chain_id"]),
                "asil": ch.get("asil", "QM"),
                "budget_ms": ch.get("budget_ms"),
                "wcrt_ms": ch.get("wcrt_ms"),
                "slack_ms": ch.get("slack_ms"),
                "within_budget": ch.get("within_budget"),
                "hops": ch.get("hops", []),
            }

    # Power
    pwr_modes = graph_payload.get("resources", {}).get("power", {}).get("modes", {})
    selected_mode = operating_mode if operating_mode in pwr_modes else (
        "typical" if "typical" in pwr_modes else next(iter(sorted(pwr_modes)), operating_mode)
    )
    mode_data = pwr_modes.get(selected_mode, {})
    normal = mode_data.get("normal", {})
    sources = [r for r in normal.get("resources", []) if r.get("kind") == "source"]
    total_w = round(sum(float(r.get("usage_w", 0.0)) for r in sources), 3)
    control_w = round(sum(float(r.get("control_w", 0.0)) for r in sources), 3)
    actuation_w = round(sum(float(r.get("actuation_w", 0.0)) for r in sources), 3)
    single_fault_nodes: set[str] = set()
    for fail in mode_data.get("failures", []):
        for node_id in fail.get("unsupplied", []):
            single_fault_nodes.add(str(node_id))
    power = {
        "operating_mode": selected_mode,
        "total_w": total_w,
        "control_w": control_w,
        "actuation_w": actuation_w,
        "overloaded": list(normal.get("overloaded", [])),
        "unsupplied": list(normal.get("unsupplied", [])),
        "single_fault_impacted_nodes": sorted(single_fault_nodes),
        "sources": sources,
    }

    # ECU ports
    ecu_ports: dict[str, dict[str, Any]] = {}
    phys_vp = graph_payload.get("viewpoints", {}).get("physical", {})
    for ecu in phys_vp.get("ecus", []):
        if isinstance(ecu, dict) and isinstance(ecu.get("id"), str):
            ecu_ports[ecu["id"]] = {
                "ecu_id": ecu["id"],
                "name": ecu.get("name", ecu["id"]),
                "comm_ports_used": len(ecu.get("bus_interfaces", [])) or len(ecu.get("buses", [])),
                "comm_ports_capacity": len(ecu.get("bus_interfaces", []))
                + len(ecu.get("ethernet_ports", [])),
                "eth_ports": len(ecu.get("ethernet_ports", [])),
                "io_channels_used": len(ecu.get("io_allocations", [])),
                "io_channels_capacity": len(ecu.get("hardware_channels", [])),
            }

    merged_costs = dict(cost_estimates or {})
    cost_total: float | None = round(sum(merged_costs.values()), 2) if merged_costs else None
    cost_status: Literal["estimated", "unknown"] = "estimated" if merged_costs else "unknown"

    harness_zone = {
        "ecu_count": len(phys_vp.get("ecus", [])),
        "bus_count": len(bus_loads),
        "ethernet_link_count": len(phys_vp.get("ethernet_links", [])),
        "harness_count": len(phys_vp.get("harnesses", [])),
        "wire_count": 0,
        "routing_count": len(net_vp.get("routings", [])),
        "bus_ids": sorted(bus_loads),
        "link_ids": sorted(
            lnk["id"]
            for lnk in phys_vp.get("ethernet_links", [])
            if isinstance(lnk, dict) and isinstance(lnk.get("id"), str)
        ),
        "routing_ids": sorted(
            rt["id"]
            for rt in net_vp.get("routings", [])
            if isinstance(rt, dict) and isinstance(rt.get("id"), str)
        ),
    }

    return _EvaluatedCandidate(
        candidate_id=candidate_id,
        label=label,
        source_kind="release_bundle",
        variant=graph_payload.get("meta", {}).get("variant") or variant,
        operating_mode=selected_mode,
        policy_stage=policy_stage,
        entity_ids=entity_ids,
        entity_hashes=entity_hashes,
        entity_meta=entity_meta,
        bus_loads=bus_loads,
        wcrt=wcrt,
        safety_report=safety_report,
        power=power,
        ecu_ports=ecu_ports,
        cost_total=cost_total,
        cost_breakdown=merged_costs,
        cost_status=cost_status,
        harness_zone=harness_zone,
    )


def _is_release_bundle_dir(path: Path, variant: str | None) -> bool:
    if (path / "arction.yaml").is_file():
        return False
    try:
        _resolve_bundle_dir(path, variant)
        return True
    except ValueError:
        return False


def _load_candidate(
    spec: dict[str, Any],
    *,
    root: Path | None,
    main_sources: Sources | None,
    variant: str | None,
    operating_mode: str,
    policy_stage: str | None,
    cost_overrides: dict[str, dict[str, float]] | None,
) -> _EvaluatedCandidate:
    cid = str(spec["id"])
    label = str(spec.get("label") or cid)
    override_costs = (cost_overrides or {}).get(cid)

    if spec.get("path"):
        path = Path(str(spec["path"])).expanduser().resolve()
        if _is_release_bundle_dir(path, variant):
            return _evaluate_release_bundle(
                cid,
                label,
                path,
                variant=variant,
                operating_mode=operating_mode,
                policy_stage=policy_stage,
                cost_estimates=override_costs,
            )
        project = load_project(path)
        return _evaluate_graph(
            cid,
            label,
            "project",
            project,
            variant=variant,
            operating_mode=operating_mode,
            policy_stage=policy_stage,
            cost_estimates=override_costs,
        )

    if cid == "main":
        if root is None:
            raise ValueError("Project root is required to compare 'main'.")
        project = load_project(root, sources=main_sources)
        return _evaluate_graph(
            cid,
            label,
            "main",
            project,
            variant=variant,
            operating_mode=operating_mode,
            policy_stage=policy_stage,
            cost_estimates=override_costs,
        )

    if root is None:
        raise ValueError(f"Project root is required to resolve alternative '{cid}'.")
    alt_path = _alt_dir(root, cid)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{cid}' not found under {root}.")
    meta = _read_meta(alt_path)
    raw_meta_costs = meta.get("cost_estimates")
    meta_costs: dict[str, Any] = raw_meta_costs if isinstance(raw_meta_costs, dict) else {}
    effective_costs = override_costs if override_costs is not None else {
        str(k): float(v) for k, v in meta_costs.items()
    }
    project = load_project(alt_path / "sources")
    return _evaluate_graph(
        cid,
        str(spec.get("label") or meta.get("name") or cid),
        "alternative",
        project,
        variant=variant,
        operating_mode=operating_mode,
        policy_stage=policy_stage,
        cost_estimates=effective_costs or None,
    )


def compare_alternatives(
    candidates: list[dict[str, Any]],
    *,
    root: Path | None = None,
    main_sources: Sources | None = None,
    variant: str | None = None,
    operating_mode: str = "typical",
    policy_stage: str | None = None,
    cost_overrides: dict[str, dict[str, float]] | None = None,
) -> dict[str, Any]:
    """Compare 2..N architecture candidates across 8 locked-scope dimensions (ALT02, ADR 0045)."""
    if len(candidates) < 2:
        raise ValueError("Provide at least 2 candidates to compare.")

    evaluated = [
        _load_candidate(
            spec,
            root=root,
            main_sources=main_sources,
            variant=variant,
            operating_mode=operating_mode,
            policy_stage=policy_stage,
            cost_overrides=cost_overrides,
        )
        for spec in candidates
    ]
    baseline = evaluated[0]

    # Build per-candidate metrics summary
    cand_summaries: list[dict[str, Any]] = []
    for ev in evaluated:
        max_bus_util = max(
            (float(b["utilization_pct"]) for b in ev.bus_loads.values()), default=0.0
        )
        total_frames = sum(int(b["frame_count"]) for b in ev.bus_loads.values())
        wcrt_vals = [
            float(c["wcrt_ms"])
            for c in ev.wcrt.values()
            if isinstance(c.get("wcrt_ms"), (int, float))
        ]
        slack_vals = [
            float(c["slack_ms"])
            for c in ev.wcrt.values()
            if isinstance(c.get("slack_ms"), (int, float))
        ]
        spf_b_d = (
            ev.safety_report.summary.asil_b_to_d_spf_records
            if ev.safety_report is not None
            else None
        )
        spf_all = (
            ev.safety_report.summary.all_asil_spf_records
            if ev.safety_report is not None
            else None
        )
        total_comm_ports = sum(int(p["comm_ports_used"]) for p in ev.ecu_ports.values())
        total_io_ports = sum(int(p["io_channels_used"]) for p in ev.ecu_ports.values())
        cand_summaries.append(
            {
                "id": ev.candidate_id,
                "label": ev.label,
                "source_kind": ev.source_kind,
                "variant": ev.variant,
                "operating_mode": ev.operating_mode,
                "metrics": {
                    "max_bus_load_pct": round(max_bus_util, 2),
                    "total_frames": total_frames,
                    "bus_count": len(ev.bus_loads),
                    "max_wcrt_ms": round(max(wcrt_vals), 3) if wcrt_vals else None,
                    "min_slack_ms": round(min(slack_vals), 3) if slack_vals else None,
                    "over_budget_chains": sum(
                        1 for c in ev.wcrt.values() if c.get("within_budget") is False
                    ),
                    "safety_spf_asil_b_to_d": spf_b_d,
                    "safety_spf_all": spf_all,
                    "power_total_w": ev.power["total_w"],
                    "power_control_w": ev.power["control_w"],
                    "power_actuation_w": ev.power["actuation_w"],
                    "power_single_fault_nodes": len(ev.power["single_fault_impacted_nodes"]),
                    "ecu_comm_ports_used": total_comm_ports,
                    "ecu_io_channels_used": total_io_ports,
                    "cost_total": ev.cost_total,
                    "cost_status": ev.cost_status,
                    "ethernet_links": ev.harness_zone["ethernet_link_count"],
                    "routings": ev.harness_zone["routing_count"],
                },
            }
        )

    # Build 8-dimension comparisons vs baseline (evaluated[0])
    comparisons: list[dict[str, Any]] = []
    for target in evaluated[1:]:
        # 1. Bus load & frames
        b_bus_ids = set(baseline.bus_loads)
        t_bus_ids = set(target.bus_loads)
        bus_deltas = []
        for bid in sorted(b_bus_ids | t_bus_ids):
            b_bus = baseline.bus_loads.get(bid)
            t_bus = target.bus_loads.get(bid)
            b_util = b_bus["utilization_pct"] if b_bus else None
            t_util = t_bus["utilization_pct"] if t_bus else None
            b_cnt = b_bus["frame_count"] if b_bus else 0
            t_cnt = t_bus["frame_count"] if t_bus else 0
            util_delta = (
                round(float(t_util) - float(b_util), 2)
                if isinstance(b_util, (int, float)) and isinstance(t_util, (int, float))
                else t_util
            )
            bus_deltas.append(
                {
                    "bus_id": bid,
                    "name": (t_bus or b_bus or {}).get("name", bid),
                    "scope": (
                        "common"
                        if bid in (b_bus_ids & t_bus_ids)
                        else ("added" if bid in t_bus_ids else "removed")
                    ),
                    "baseline_load_pct": b_util,
                    "candidate_load_pct": t_util,
                    "delta_load_pct": util_delta,
                    "baseline_frames": b_cnt,
                    "candidate_frames": t_cnt,
                    "delta_frames": t_cnt - b_cnt,
                    "confidence": "modeled",
                    "drilldown": {
                        "contributing_entities": [
                            f["frame_id"]
                            for f in ((t_bus or b_bus or {}).get("frames") or [])
                            if isinstance(f, dict) and "frame_id" in f
                        ],
                        "inputs": {
                            "bitrate_bps": (t_bus or b_bus or {}).get("bitrate_bps"),
                            "data_bitrate_bps": (t_bus or b_bus or {}).get("data_bitrate_bps"),
                            "frames": (t_bus or b_bus or {}).get("frames", []),
                        },
                    },
                }
            )
        dim_bus_load = {
            "dimension": "bus_load",
            "confidence": "modeled",
            "common_scope": sorted(b_bus_ids & t_bus_ids),
            "added_scope": sorted(t_bus_ids - b_bus_ids),
            "removed_scope": sorted(b_bus_ids - t_bus_ids),
            "deltas": bus_deltas,
            "drilldown": {
                "contributing_entities": sorted(b_bus_ids | t_bus_ids),
                "inputs": {
                    "variant": target.variant,
                    "operating_mode": target.operating_mode,
                },
            },
        }

        # 2. Functional chain WCRT
        b_ch = set(baseline.wcrt)
        t_ch = set(target.wcrt)
        wcrt_deltas = []
        for cid in sorted(b_ch | t_ch):
            bc = baseline.wcrt.get(cid)
            tc = target.wcrt.get(cid)
            bw = bc["wcrt_ms"] if bc else None
            tw = tc["wcrt_ms"] if tc else None
            delta_ms = (
                round(float(tw) - float(bw), 3)
                if isinstance(bw, (int, float)) and isinstance(tw, (int, float))
                else None
            )
            wcrt_deltas.append(
                {
                    "chain_id": cid,
                    "name": (tc or bc or {}).get("name", cid),
                    "scope": (
                        "common"
                        if cid in (b_ch & t_ch)
                        else ("added" if cid in t_ch else "removed")
                    ),
                    "baseline_wcrt_ms": bw,
                    "candidate_wcrt_ms": tw,
                    "delta_ms": delta_ms,
                    "budget_ms": (tc or bc or {}).get("budget_ms"),
                    "candidate_within_budget": tc.get("within_budget") if tc else None,
                    "confidence": "modeled",
                    "drilldown": {
                        "contributing_entities": [
                            h["entity_id"]
                            for h in ((tc or bc or {}).get("hops") or [])
                            if isinstance(h, dict) and "entity_id" in h
                        ],
                        "inputs": {"hops": (tc or bc or {}).get("hops", [])},
                    },
                }
            )
        dim_wcrt = {
            "dimension": "wcrt",
            "confidence": "modeled",
            "common_scope": sorted(b_ch & t_ch),
            "added_scope": sorted(t_ch - b_ch),
            "removed_scope": sorted(b_ch - t_ch),
            "deltas": wcrt_deltas,
            "drilldown": {
                "contributing_entities": sorted(b_ch | t_ch),
                "inputs": {"variant": target.variant},
            },
        }

        # 3. Scope-aware safety SPF (ADR 0032 / REG-016)
        safety_cmp: dict[str, Any] | None = None
        if baseline.safety_report is not None and target.safety_report is not None:
            safety_cmp = compare_safety_reports(
                baseline.safety_report, target.safety_report
            ).model_dump(mode="json")
        dim_safety = {
            "dimension": "safety_spf",
            "confidence": "modeled" if safety_cmp is not None else "unknown",
            "common_scope": safety_cmp["same_scope_chains"] if safety_cmp else [],
            "added_scope": safety_cmp["added_scope_chains"] if safety_cmp else [],
            "removed_scope": safety_cmp["removed_scope_chains"] if safety_cmp else [],
            "comparison": safety_cmp,
            "drilldown": {
                "contributing_entities": [
                    row["chain_id"]
                    for row in (safety_cmp["chain_deltas"] if safety_cmp else [])
                ],
                "inputs": {
                    "asil_b_to_d": safety_cmp["asil_b_to_d"] if safety_cmp else None,
                    "all_asil": safety_cmp["all_asil"] if safety_cmp else None,
                },
            },
        }

        # 4. Power consumption
        dim_power = {
            "dimension": "power",
            "confidence": "modeled",
            "common_scope": [target.power["operating_mode"]],
            "added_scope": [],
            "removed_scope": [],
            "baseline_total_w": baseline.power["total_w"],
            "candidate_total_w": target.power["total_w"],
            "delta_w": round(target.power["total_w"] - baseline.power["total_w"], 3),
            "baseline_control_w": baseline.power["control_w"],
            "candidate_control_w": target.power["control_w"],
            "baseline_actuation_w": baseline.power["actuation_w"],
            "candidate_actuation_w": target.power["actuation_w"],
            "single_fault_impacted_nodes": {
                "baseline": baseline.power["single_fault_impacted_nodes"],
                "candidate": target.power["single_fault_impacted_nodes"],
            },
            "drilldown": {
                "contributing_entities": sorted(
                    {
                        str(r["id"])
                        for r in (*baseline.power["sources"], *target.power["sources"])
                        if isinstance(r, dict) and "id" in r
                    }
                ),
                "inputs": {
                    "operating_mode": target.power["operating_mode"],
                    "baseline_overloaded": baseline.power["overloaded"],
                    "candidate_overloaded": target.power["overloaded"],
                },
            },
        }

        # 5. ECU port usage
        b_ecus = set(baseline.ecu_ports)
        t_ecus = set(target.ecu_ports)
        port_deltas = []
        for eid in sorted(b_ecus | t_ecus):
            bp = baseline.ecu_ports.get(eid)
            tp = target.ecu_ports.get(eid)
            b_comm = bp["comm_ports_used"] if bp else 0
            t_comm = tp["comm_ports_used"] if tp else 0
            b_io = bp["io_channels_used"] if bp else 0
            t_io = tp["io_channels_used"] if tp else 0
            if b_comm != t_comm or b_io != t_io or bp is None or tp is None:
                port_deltas.append(
                    {
                        "ecu_id": eid,
                        "name": (tp or bp or {}).get("name", eid),
                        "baseline_comm_ports": b_comm,
                        "candidate_comm_ports": t_comm,
                        "delta_comm_ports": t_comm - b_comm,
                        "baseline_io_channels": b_io,
                        "candidate_io_channels": t_io,
                        "delta_io_channels": t_io - b_io,
                    }
                )
        dim_ports = {
            "dimension": "ecu_ports",
            "confidence": "modeled",
            "common_scope": sorted(b_ecus & t_ecus),
            "added_scope": sorted(t_ecus - b_ecus),
            "removed_scope": sorted(b_ecus - t_ecus),
            "deltas": port_deltas,
            "drilldown": {
                "contributing_entities": [d["ecu_id"] for d in port_deltas],
                "inputs": {"ecu_count": len(t_ecus)},
            },
        }

        # 6. Optional estimated cost (ALT02-AC3)
        cost_known = baseline.cost_status != "unknown" and target.cost_status != "unknown"
        dim_cost = {
            "dimension": "cost",
            "status": "estimated" if cost_known else "unknown",
            "confidence": "estimated" if cost_known else "unknown",
            "included_in_ranking": cost_known,
            "excluded_reason": (
                None
                if cost_known
                else (
                    "Missing cost estimate on one or more candidates; "
                    "unknown cost is never ranked."
                )
            ),
            "common_scope": sorted(
                set(baseline.cost_breakdown) & set(target.cost_breakdown)
            ),
            "added_scope": sorted(
                set(target.cost_breakdown) - set(baseline.cost_breakdown)
            ),
            "removed_scope": sorted(
                set(baseline.cost_breakdown) - set(target.cost_breakdown)
            ),
            "baseline_cost": baseline.cost_total,
            "candidate_cost": target.cost_total,
            "delta_cost": (
                round(target.cost_total - baseline.cost_total, 2)
                if baseline.cost_total is not None and target.cost_total is not None
                else None
            ),
            "drilldown": {
                "contributing_entities": sorted(
                    set(baseline.cost_breakdown) | set(target.cost_breakdown)
                ),
                "inputs": {
                    "baseline_breakdown": baseline.cost_breakdown,
                    "candidate_breakdown": target.cost_breakdown,
                },
            },
        }

        # 7. Harness / zone / physical link impact
        added_ids = sorted(target.entity_ids - baseline.entity_ids)
        removed_ids = sorted(baseline.entity_ids - target.entity_ids)
        modified_ids = sorted(
            eid
            for eid in (baseline.entity_ids & target.entity_ids)
            if baseline.entity_hashes.get(eid) != target.entity_hashes.get(eid)
        )
        dim_harness = {
            "dimension": "harness_zone",
            "confidence": "modeled",
            "common_scope": sorted(
                set(baseline.harness_zone["bus_ids"]) & set(target.harness_zone["bus_ids"])
            ),
            "added_scope": sorted(
                set(target.harness_zone["bus_ids"]) - set(baseline.harness_zone["bus_ids"])
            ),
            "removed_scope": sorted(
                set(baseline.harness_zone["bus_ids"]) - set(target.harness_zone["bus_ids"])
            ),
            "delta_ecus": target.harness_zone["ecu_count"] - baseline.harness_zone["ecu_count"],
            "delta_buses": target.harness_zone["bus_count"] - baseline.harness_zone["bus_count"],
            "delta_ethernet_links": (
                target.harness_zone["ethernet_link_count"]
                - baseline.harness_zone["ethernet_link_count"]
            ),
            "delta_routings": (
                target.harness_zone["routing_count"] - baseline.harness_zone["routing_count"]
            ),
            "drilldown": {
                "contributing_entities": sorted(
                    set(target.harness_zone["bus_ids"])
                    ^ set(baseline.harness_zone["bus_ids"])
                    | set(target.harness_zone["link_ids"])
                    ^ set(baseline.harness_zone["link_ids"])
                    | set(target.harness_zone["routing_ids"])
                    ^ set(baseline.harness_zone["routing_ids"])
                ),
                "inputs": {
                    "baseline": baseline.harness_zone,
                    "candidate": target.harness_zone,
                },
            },
        }

        # 8. Affected requirements & functional chains
        changed_entities = set(added_ids) | set(removed_ids) | set(modified_ids)
        affected_reqs: set[str] = set()
        affected_chains: set[str] = set()
        for eid in changed_entities:
            for r in baseline.req_by_entity.get(eid, []):
                affected_reqs.add(r)
            for r in target.req_by_entity.get(eid, []):
                affected_reqs.add(r)
            for c in baseline.chains_by_entity.get(eid, []):
                affected_chains.add(c)
            for c in target.chains_by_entity.get(eid, []):
                affected_chains.add(c)
            if eid.startswith(("REQ-", "req:")):
                affected_reqs.add(eid)
            if eid.startswith("fc:"):
                affected_chains.add(eid)
        dim_reqs = {
            "dimension": "affected_requirements",
            "confidence": "modeled",
            "common_scope": sorted(baseline.entity_ids & target.entity_ids),
            "added_scope": added_ids,
            "removed_scope": removed_ids,
            "modified_entities": modified_ids,
            "affected_requirement_ids": sorted(affected_reqs),
            "affected_chain_ids": sorted(affected_chains),
            "drilldown": {
                "contributing_entities": sorted(changed_entities),
                "inputs": {
                    "added_count": len(added_ids),
                    "removed_count": len(removed_ids),
                    "modified_count": len(modified_ids),
                },
            },
        }

        comparisons.append(
            {
                "baseline_id": baseline.candidate_id,
                "candidate_id": target.candidate_id,
                "dimensions": {
                    "bus_load": dim_bus_load,
                    "wcrt": dim_wcrt,
                    "safety_spf": dim_safety,
                    "power": dim_power,
                    "ecu_ports": dim_ports,
                    "cost": dim_cost,
                    "harness_zone": dim_harness,
                    "affected_requirements": dim_reqs,
                },
            }
        )

    # Deterministic per-dimension rankings (ALT02-AC3: unknown cost strictly excluded)
    rankings: dict[str, list[dict[str, Any]]] = {}
    excluded_from_ranking: list[dict[str, str]] = []

    rankings["bus_load"] = [
        {"rank": idx + 1, "candidate_id": row["id"], "value": row["metrics"]["max_bus_load_pct"]}
        for idx, row in enumerate(
            sorted(cand_summaries, key=lambda r: (r["metrics"]["max_bus_load_pct"], r["id"]))
        )
    ]
    if all(r["metrics"]["safety_spf_asil_b_to_d"] is not None for r in cand_summaries):
        rankings["safety_spf"] = [
            {
                "rank": idx + 1,
                "candidate_id": row["id"],
                "value": row["metrics"]["safety_spf_asil_b_to_d"],
            }
            for idx, row in enumerate(
                sorted(
                    cand_summaries,
                    key=lambda r: (int(r["metrics"]["safety_spf_asil_b_to_d"]), r["id"]),
                )
            )
        ]
    rankings["power"] = [
        {"rank": idx + 1, "candidate_id": row["id"], "value": row["metrics"]["power_total_w"]}
        for idx, row in enumerate(
            sorted(cand_summaries, key=lambda r: (r["metrics"]["power_total_w"], r["id"]))
        )
    ]
    rankings["ecu_ports"] = [
        {
            "rank": idx + 1,
            "candidate_id": row["id"],
            "value": row["metrics"]["ecu_comm_ports_used"] + row["metrics"]["ecu_io_channels_used"],
        }
        for idx, row in enumerate(
            sorted(
                cand_summaries,
                key=lambda r: (
                    r["metrics"]["ecu_comm_ports_used"] + r["metrics"]["ecu_io_channels_used"],
                    r["id"],
                ),
            )
        )
    ]

    if all(
        r["metrics"]["cost_status"] != "unknown" and r["metrics"]["cost_total"] is not None
        for r in cand_summaries
    ):
        rankings["cost"] = [
            {"rank": idx + 1, "candidate_id": row["id"], "value": row["metrics"]["cost_total"]}
            for idx, row in enumerate(
                sorted(cand_summaries, key=lambda r: (float(r["metrics"]["cost_total"]), r["id"]))
            )
        ]
    else:
        excluded_from_ranking.append(
            {
                "dimension": "cost",
                "reason": (
                    "Cost is 'unknown' for one or more candidates and is "
                    "excluded from deterministic ranking."
                ),
            }
        )

    return {
        "locked_scope": {
            "variant": baseline.variant,
            "operating_mode": baseline.operating_mode,
            "policy_stage": policy_stage,
        },
        "baseline_id": baseline.candidate_id,
        "candidates": cand_summaries,
        "comparisons": comparisons,
        "rankings": rankings,
        "excluded_from_ranking": excluded_from_ranking,
    }


def render_tradeoff_markdown(report: dict[str, Any]) -> str:
    """Render deterministic Markdown trade-off report for `compare_alternatives()`."""
    scope = report["locked_scope"]
    lines: list[str] = [
        "# Architecture Alternatives Trade-Off Comparison",
        "",
        (
            f"- **Locked Scope:** variant=`{scope['variant'] or 'default'}`, "
            f"operating_mode=`{scope['operating_mode']}`, "
            f"policy_stage=`{scope['policy_stage'] or 'default'}`"
        ),
        f"- **Baseline:** `{report['baseline_id']}`",
        "",
        "## Candidate Summary Matrix",
        "",
        (
            "| Candidate | Max Bus Load (%) | Frames | Max WCRT (ms) | "
            "ASIL B-D SPF | Power (W) | Comm/IO Ports | Cost |"
        ),
        "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for cand in report["candidates"]:
        m = cand["metrics"]
        cost_str = (
            f"{m['cost_total']:.2f}"
            if m["cost_status"] != "unknown" and m["cost_total"] is not None
            else "unknown (excluded)"
        )
        wcrt_str = f"{m['max_wcrt_ms']:.3f}" if m["max_wcrt_ms"] is not None else "-"
        spf_val = m["safety_spf_asil_b_to_d"]
        spf_str = str(spf_val) if spf_val is not None else "-"
        lines.append(
            f"| `{cand['id']}` ({cand['label']}) | {m['max_bus_load_pct']:.2f}% | "
            f"{m['total_frames']} | {wcrt_str} | {spf_str} | {m['power_total_w']:.2f} | "
            f"{m['ecu_comm_ports_used']}/{m['ecu_io_channels_used']} | {cost_str} |"
        )

    for cmp in report["comparisons"]:
        lines.extend(["", f"## Delta: `{cmp['baseline_id']}` -> `{cmp['candidate_id']}`"])
        bus_dim = cmp["dimensions"]["bus_load"]
        if bus_dim["deltas"]:
            lines.extend(
                [
                    "",
                    "### Bus Load & Frame Deltas",
                    "",
                    "| Bus | Scope | Baseline (%) | Candidate (%) | Frame Delta |",
                    "| :--- | :--- | ---: | ---: | ---: |",
                ]
            )
            for row in bus_dim["deltas"]:
                if row["delta_frames"] == 0 and row["delta_load_pct"] == 0:
                    continue
                b_val = row["baseline_load_pct"]
                c_val = row["candidate_load_pct"]
                b_str = f"{b_val:.2f}%" if b_val is not None else "-"
                c_str = f"{c_val:.2f}%" if c_val is not None else "-"
                lines.append(
                    f"| `{row['bus_id']}` ({row['name']}) | {row['scope']} | {b_str} | {c_str} | "
                    f"{row['delta_frames']:+d} |"
                )
        safety_cmp = cmp["dimensions"]["safety_spf"].get("comparison")
        if safety_cmp:
            band = safety_cmp["asil_b_to_d"]
            lines.extend(
                [
                    "",
                    "### Scope-Aware Safety Single-Point Faults (ASIL B-D)",
                    "",
                    (
                        f"- Same-scope: `{band['base_total']}` -> `{band['same_scope_head']}` "
                        f"(`{band['same_scope_reduction_pct']}%`), "
                        f"Added scope: `+{band['added_scope_count']}`, "
                        f"Head total: `{band['head_total']}`"
                    ),
                ]
            )

    if report["excluded_from_ranking"]:
        lines.extend(["", "## Excluded From Deterministic Ranking", ""])
        for item in report["excluded_from_ranking"]:
            lines.append(f"- **{item['dimension']}**: {item['reason']}")

    return "\n".join(lines) + "\n"
