"""Immutable baseline semantic diffing across release bundles (VAL05, ADR 0038)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from arction.analysis.safety import SafetyAnalysisReport, compare_safety_reports


def _resolve_bundle_dir(path: Path, variant: str | None = None) -> Path:
    resolved = path.resolve(strict=True)
    if (resolved / "graph.json").is_file():
        return resolved
    if variant:
        cand = resolved / variant
        if (cand / "graph.json").is_file():
            return cand
        raise ValueError(f"Variant bundle '{variant}' with graph.json not found in {resolved}.")
    for fallback in ("default", "full"):
        cand = resolved / fallback
        if (cand / "graph.json").is_file():
            return cand
    subdirs = [d for d in sorted(resolved.iterdir()) if d.is_dir() and (d / "graph.json").is_file()]
    if len(subdirs) == 1:
        return subdirs[0]
    raise ValueError(
        f"Cannot locate a variant bundle containing graph.json under {resolved}; "
        "specify --variant."
    )


def _load_json(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    return data if isinstance(data, dict) else {}


def _index_bus_loads(graph_payload: dict[str, Any]) -> dict[str, dict[str, Any]]:
    net = graph_payload.get("viewpoints", {}).get("network", {})
    out: dict[str, dict[str, Any]] = {}
    for bus in net.get("buses", []):
        if isinstance(bus, dict) and isinstance(bus.get("id"), str):
            load_val = bus.get("load_percent")
            if load_val is None:
                load_val = bus.get("load_pct")
            out[bus["id"]] = {
                "name": bus.get("name", bus["id"]),
                "bus_type": bus.get("bus_type"),
                "load_pct": load_val,
                "frame_count": bus.get("frame_count"),
            }
    return out


def _index_chain_wcrt(
    graph_payload: dict[str, Any], latency_payload: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for ch in latency_payload.get("chains", []):
        if isinstance(ch, dict) and isinstance(ch.get("chain_id"), str):
            out[ch["chain_id"]] = {
                "name": ch.get("chain_name", ch["chain_id"]),
                "asil": ch.get("asil"),
                "budget_ms": ch.get("budget_ms"),
                "wcrt_ms": ch.get("wcrt_ms"),
                "slack_ms": ch.get("slack_ms"),
                "within_budget": ch.get("within_budget"),
            }
    if out:
        return out
    beh = graph_payload.get("viewpoints", {}).get("behavior", {})
    beh_chains = (
        beh.get("timing", {}).get("chains")
        or beh.get("latency", {}).get("chains")
        or []
    )
    for ch in beh_chains:
        if isinstance(ch, dict) and isinstance(ch.get("chain_id"), str):
            out[ch["chain_id"]] = {
                "name": ch.get("chain_name", ch["chain_id"]),
                "asil": ch.get("asil"),
                "budget_ms": ch.get("budget_ms"),
                "wcrt_ms": ch.get("wcrt_ms"),
                "slack_ms": ch.get("slack_ms"),
                "within_budget": ch.get("within_budget"),
            }
    return out


def _index_power(graph_payload: dict[str, Any]) -> dict[str, dict[str, Any]]:
    power_res = graph_payload.get("resources", {}).get("power", {})
    modes = power_res.get("modes", {}) if isinstance(power_res, dict) else {}
    out: dict[str, dict[str, Any]] = {}
    for mode, mdata in sorted(modes.items()):
        normal = mdata.get("normal", {}) if isinstance(mdata, dict) else {}
        total_w = sum(
            float(r.get("usage_w", 0.0))
            for r in normal.get("resources", [])
            if isinstance(r, dict) and r.get("kind") == "source"
        )
        out[mode] = {
            "total_source_w": round(total_w, 3),
            "unsupplied": list(normal.get("unsupplied", [])),
            "overloaded": list(normal.get("overloaded", [])),
        }
    return out


def _load_safety_report(
    bundle_dir: Path, graph_payload: dict[str, Any]
) -> SafetyAnalysisReport | None:
    # The release writer stores the full report in fmea.json. Older graph
    # snapshots omit fields such as affected chain names from the FMEA rows.
    for name in ("fmea.json", "safety.json"):
        try:
            report = _load_json(bundle_dir / "safety" / name)
            if "fault_trees" in report:
                return SafetyAnalysisReport.model_validate(report)
        except (ValueError, OSError):
            continue
    safety_vp = graph_payload.get("viewpoints", {}).get("safety")
    if isinstance(safety_vp, dict) and "fault_trees" in safety_vp:
        try:
            return SafetyAnalysisReport.model_validate(
                {
                    "project_name": graph_payload.get("meta", {}).get("project_name", ""),
                    "variant": graph_payload.get("meta", {}).get("variant"),
                    "fmea": safety_vp.get("fmea", []),
                    "fault_trees": safety_vp.get("fault_trees", []),
                    "summary": safety_vp.get("summary", {}),
                }
            )
        except Exception:
            pass
    return None


def compare_baselines(
    baseline_a: Path,
    baseline_b: Path,
    *,
    variant: str | None = None,
) -> dict[str, Any]:
    """Compare two immutable release directories by stable entity IDs and compiled metrics."""
    dir_a = _resolve_bundle_dir(baseline_a, variant)
    dir_b = _resolve_bundle_dir(baseline_b, variant)

    graph_a = _load_json(dir_a / "graph.json")
    graph_b = _load_json(dir_b / "graph.json")
    meta_a = _load_json(dir_a / "release_metadata.json")
    meta_b = _load_json(dir_b / "release_metadata.json")
    lat_a = _load_json(dir_a / "timing" / "latency.json")
    lat_b = _load_json(dir_b / "timing" / "latency.json")

    ent_a: dict[str, Any] = graph_a.get("entities", {})
    ent_b: dict[str, Any] = graph_b.get("entities", {})
    ids_a = set(ent_a)
    ids_b = set(ent_b)

    added = [
        {"id": eid, "kind": ent_b[eid].get("kind"), "name": ent_b[eid].get("name")}
        for eid in sorted(ids_b - ids_a)
    ]
    removed = [
        {"id": eid, "kind": ent_a[eid].get("kind"), "name": ent_a[eid].get("name")}
        for eid in sorted(ids_a - ids_b)
    ]
    modified = []
    for eid in sorted(ids_a & ids_b):
        if ent_a[eid].get("hash") != ent_b[eid].get("hash"):
            modified.append(
                {
                    "id": eid,
                    "kind": ent_b[eid].get("kind"),
                    "name": ent_b[eid].get("name"),
                    "before_summary": ent_a[eid].get("summary"),
                    "after_summary": ent_b[eid].get("summary"),
                }
            )

    # Reference / relation delta
    rel_a = graph_a.get("relations", {})
    rel_b = graph_b.get("relations", {})
    edges_a = {(src, dst) for src, dsts in rel_a.items() for dst in (dsts or [])}
    edges_b = {(src, dst) for src, dsts in rel_b.items() for dst in (dsts or [])}
    relations_added = [{"from": s, "to": t} for s, t in sorted(edges_b - edges_a)]
    relations_removed = [{"from": s, "to": t} for s, t in sorted(edges_a - edges_b)]

    # Bus load deltas
    loads_a = _index_bus_loads(graph_a)
    loads_b = _index_bus_loads(graph_b)
    bus_load_deltas = []
    for bid in sorted(set(loads_a) | set(loads_b)):
        la = loads_a.get(bid)
        lb = loads_b.get(bid)
        val_a = la["load_pct"] if la else None
        val_b = lb["load_pct"] if lb else None
        delta = (
            round(float(val_b) - float(val_a), 3)
            if isinstance(val_a, (int, float)) and isinstance(val_b, (int, float))
            else None
        )
        if val_a != val_b:
            bus_load_deltas.append(
                {
                    "bus_id": bid,
                    "name": (lb or la or {}).get("name", bid),
                    "before_load_pct": val_a,
                    "after_load_pct": val_b,
                    "delta_pct": delta,
                }
            )

    # Timing / WCRT deltas
    wcrt_a = _index_chain_wcrt(graph_a, lat_a)
    wcrt_b = _index_chain_wcrt(graph_b, lat_b)
    timing_deltas = []
    for cid in sorted(set(wcrt_a) | set(wcrt_b)):
        ca = wcrt_a.get(cid)
        cb = wcrt_b.get(cid)
        wa = ca["wcrt_ms"] if ca else None
        wb = cb["wcrt_ms"] if cb else None
        delta = (
            round(float(wb) - float(wa), 3)
            if isinstance(wa, (int, float)) and isinstance(wb, (int, float))
            else None
        )
        if wa != wb or (ca and cb and ca.get("within_budget") != cb.get("within_budget")):
            timing_deltas.append(
                {
                    "chain_id": cid,
                    "name": (cb or ca or {}).get("name", cid),
                    "before_wcrt_ms": wa,
                    "after_wcrt_ms": wb,
                    "delta_ms": delta,
                    "before_within_budget": ca.get("within_budget") if ca else None,
                    "after_within_budget": cb.get("within_budget") if cb else None,
                }
            )

    # Power deltas
    pwr_a = _index_power(graph_a)
    pwr_b = _index_power(graph_b)
    power_deltas = []
    for mode in sorted(set(pwr_a) | set(pwr_b)):
        pa = pwr_a.get(mode)
        pb = pwr_b.get(mode)
        if pa != pb:
            power_deltas.append(
                {
                    "mode": mode,
                    "before_w": pa["total_source_w"] if pa else None,
                    "after_w": pb["total_source_w"] if pb else None,
                    "before_overloaded": pa["overloaded"] if pa else [],
                    "after_overloaded": pb["overloaded"] if pb else [],
                    "before_unsupplied": pa["unsupplied"] if pa else [],
                    "after_unsupplied": pb["unsupplied"] if pb else [],
                }
            )

    # Scope-aware Safety SPF comparison (ADR 0032)
    safety_a = _load_safety_report(dir_a, graph_a)
    safety_b = _load_safety_report(dir_b, graph_b)
    safety_comparison: dict[str, Any] | None = None
    if safety_a is not None and safety_b is not None:
        safety_comparison = compare_safety_reports(safety_a, safety_b).model_dump(mode="json")

    return {
        "baseline_a": {
            "path": str(dir_a),
            "project_name": graph_a.get("meta", {}).get("project_name"),
            "variant": graph_a.get("meta", {}).get("variant"),
            "schema_version": graph_a.get("meta", {}).get("project_schema_version"),
            "metadata": meta_a or None,
        },
        "baseline_b": {
            "path": str(dir_b),
            "project_name": graph_b.get("meta", {}).get("project_name"),
            "variant": graph_b.get("meta", {}).get("variant"),
            "schema_version": graph_b.get("meta", {}).get("project_schema_version"),
            "metadata": meta_b or None,
        },
        "objects": {
            "added": added,
            "removed": removed,
            "modified": modified,
            "summary": {
                "added": len(added),
                "removed": len(removed),
                "modified": len(modified),
            },
        },
        "relations": {
            "added": relations_added,
            "removed": relations_removed,
            "summary": {"added": len(relations_added), "removed": len(relations_removed)},
        },
        "metrics": {
            "bus_loads": bus_load_deltas,
            "timing": timing_deltas,
            "power": power_deltas,
            "safety": safety_comparison,
        },
    }


def render_baseline_diff_markdown(diff: dict[str, Any]) -> str:
    """Render deterministic Markdown report for `compare_baselines()`."""
    ba = diff["baseline_a"]
    bb = diff["baseline_b"]
    obj = diff["objects"]
    rel = diff["relations"]
    met = diff["metrics"]

    lines: list[str] = [
        "# Immutable Baseline Comparison Report",
        "",
        f"- **Baseline A:** `{ba['path']}` "
        f"(Schema `{ba['schema_version']}`, Variant `{ba['variant']}`)",
        f"- **Baseline B:** `{bb['path']}` "
        f"(Schema `{bb['schema_version']}`, Variant `{bb['variant']}`)",
        "",
        "## Object & Relation Delta Summary",
        "",
        (
            f"- Objects: **+{obj['summary']['added']}** added, "
            f"**-{obj['summary']['removed']}** removed, **~{obj['summary']['modified']}** modified"
        ),
        (
            f"- Relations: **+{rel['summary']['added']}** added, "
            f"**-{rel['summary']['removed']}** removed"
        ),
    ]

    if met["bus_loads"]:
        lines.extend(
            [
                "",
                "## Bus Load Deltas",
                "",
                "| Bus | Before (%) | After (%) | Delta (%) |",
                "| :--- | ---: | ---: | ---: |",
            ]
        )
        for row in met["bus_loads"]:
            lines.append(
                f"| `{row['bus_id']}` ({row['name']}) | {row['before_load_pct']} | "
                f"{row['after_load_pct']} | {row['delta_pct']} |"
            )

    if met["timing"]:
        lines.extend(
            [
                "",
                "## Timing / WCRT Deltas",
                "",
                "| Chain | Before WCRT (ms) | After WCRT (ms) | Delta (ms) | Pass (A -> B) |",
                "| :--- | ---: | ---: | ---: | :--- |",
            ]
        )
        for row in met["timing"]:
            lines.append(
                f"| `{row['chain_id']}` ({row['name']}) | {row['before_wcrt_ms']} | "
                f"{row['after_wcrt_ms']} | {row['delta_ms']} | "
                f"{row['before_within_budget']} -> {row['after_within_budget']} |"
            )

    if met["safety"]:
        saf = met["safety"]
        lines.extend(
            [
                "",
                "## Scope-Aware Safety SPF Comparison (ADR 0032)",
                "",
                f"- Shared chains: `{len(saf.get('shared_chain_ids', []))}`",
                f"- Added chains: `{len(saf.get('added_chain_ids', []))}`",
                f"- Removed chains: `{len(saf.get('removed_chain_ids', []))}`",
                (
                    f"- Shared-scope ASIL B-D SPF records: "
                    f"`{saf.get('shared_before_asil_b_d_spf')}` -> "
                    f"`{saf.get('shared_after_asil_b_d_spf')}`"
                ),
                f"- Added-scope ASIL B-D SPF records: `{saf.get('added_scope_asil_b_d_spf')}`",
                (
                    "- Note: "
                    + str(
                        saf.get(
                            "coverage_disclaimer",
                            "Structural SPF delta is not diagnostic coverage.",
                        )
                    )
                ),
            ]
        )

    if met["power"]:
        lines.extend(
            [
                "",
                "## Power Deltas",
                "",
                "| Mode | Before (W) | After (W) | Overloaded (A -> B) |",
                "| :--- | ---: | ---: | :--- |",
            ]
        )
        for row in met["power"]:
            lines.append(
                f"| `{row['mode']}` | {row['before_w']} | {row['after_w']} | "
                f"{len(row['before_overloaded'])} -> {len(row['after_overloaded'])} |"
            )

    return "\n".join(lines).rstrip() + "\n"
