"""Segmented four-tier PERF01 benchmark runner for Arction 0.5."""

from __future__ import annotations

import argparse
import json
import os
import platform
import tempfile
import time
import tracemalloc
from pathlib import Path
from typing import Any

from arction.analysis.safety import analyze_safety
from arction.benchmarks.scale_gen import PERF_TIER_SPECS, generate_tier_project
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.drc import create_default_engine
from arction.editor.session import ProjectSession
from arction.exporters.graph_json import build_graph_json_payload


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, round((pct / 100.0) * (len(ordered) - 1))))
    return round(ordered[idx], 3)


def benchmark_tier(
    tier: str,
    *,
    search_iterations: int = 30,
    switch_iterations: int = 30,
    include_session_checks: bool = True,
) -> dict[str, Any]:
    """Run segmented timings and memory metrics for a single PERF01 tier."""
    spec = PERF_TIER_SPECS[tier.lower()]
    tracemalloc.start()
    try:
        with tempfile.TemporaryDirectory(prefix=f"arction-perf-{spec.name}-") as tmp:
            tmp_root = Path(tmp)
            proj_dir = tmp_root / "project"
            os.environ["LOCALAPPDATA"] = str(tmp_root / "profile")

            t0 = time.perf_counter()
            generate_tier_project(spec.name, proj_dir)
            gen_ms = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            loaded = load_project(proj_dir)
            parse_ms = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            _graph, graph_errors = build_graph(loaded)
            graph_ms = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            sliced_proj = slice_project_variant(loaded, "default")
            sliced_graph, _ = build_graph(sliced_proj)
            slice_ms = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            engine = create_default_engine(loaded.config, plugins=False)
            findings = engine.run(sliced_graph)
            drc_ms = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            safety_report = analyze_safety(sliced_graph, variant="default")
            safety_ms = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            payload = build_graph_json_payload(sliced_graph, variant="default", plugins=False)
            serialized_bytes = len(json.dumps(payload).encode("utf-8"))
            serialize_ms = (time.perf_counter() - t0) * 1000.0

            # Interactive search & property-switch benchmarks over session rows
            search_samples: list[float] = []
            switch_samples: list[float] = []
            cancel_ms: float | None = None
            analyzed_revision = 0

            if include_session_checks:
                session = ProjectSession(proj_dir, async_validation=True)
                try:
                    analyzed_revision = session.analyzed_revision
                    rows = session.rows
                    row_index = {row["id"]: row for row in rows}
                    row_ids = [row["id"] for row in rows if not row["id"].startswith("@")]

                    queries = [
                        f"PerfSig_{i * max(1, spec.signal_count // max(search_iterations, 1)):05d}"
                        for i in range(search_iterations)
                    ]
                    for q in queries:
                        q_low = q.lower()
                        ts = time.perf_counter()
                        _hits = [
                            r["id"]
                            for r in rows
                            if q_low in r["id"].lower()
                            or q_low in str(r["data"].get("name", "")).lower()
                        ]
                        search_samples.append((time.perf_counter() - ts) * 1000.0)

                    for i in range(switch_iterations):
                        target_id = row_ids[i % len(row_ids)]
                        ts = time.perf_counter()
                        _row = row_index[target_id]
                        _ = _row["data"].get("name")
                        switch_samples.append((time.perf_counter() - ts) * 1000.0)

                    # Measure cancellation responsiveness on an async edit
                    first_sig = next(r for r in rows if r["kind"] == "signals")
                    updated_data = {**first_sig["data"], "unit": "ms"}
                    session.call(
                        "entity.update",
                        {
                            "version": session.version,
                            "id": first_sig["id"],
                            "kind": "signals",
                            "data": updated_data,
                        },
                    )
                    tc = time.perf_counter()
                    cancel_res = session.call("validation.cancel", {})
                    cancel_ms = (time.perf_counter() - tc) * 1000.0
                    assert cancel_res["validation_status"] in {"cancelled", "fresh"}
                finally:
                    session.close()

            _, peak_bytes = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    result: dict[str, Any] = {
        "tier": spec.name,
        "counts": {
            "ecus": len(loaded.ecus),
            "signals": len(loaded.signals),
            "functions": len(loaded.functions),
            "frames": len(loaded.frames),
            "chains": len(loaded.functional_chains),
            "graph_errors": len(graph_errors),
            "drc_findings": len(findings),
            "fault_trees": len(safety_report.fault_trees),
        },
        "timings_ms": {
            "generate": round(gen_ms, 2),
            "parse": round(parse_ms, 2),
            "graph": round(graph_ms, 2),
            "slice": round(slice_ms, 2),
            "drc": round(drc_ms, 2),
            "safety": round(safety_ms, 2),
            "serialize": round(serialize_ms, 2),
            "search_p50": _percentile(search_samples, 50),
            "search_p95": _percentile(search_samples, 95),
            "property_switch_p50": _percentile(switch_samples, 50),
            "property_switch_p95": _percentile(switch_samples, 95),
            "cancel_latency": round(cancel_ms, 3) if cancel_ms is not None else None,
        },
        "serialized_bytes": serialized_bytes,
        "peak_memory_mb": round(peak_bytes / (1024 * 1024), 2),
        "analyzed_revision": analyzed_revision,
        "environment": {
            "python": platform.python_version(),
            "platform": platform.platform(),
        },
    }
    if spec.name == "medium" and include_session_checks:
        result["gates"] = {
            "search_p95_le_300ms": result["timings_ms"]["search_p95"] <= 300.0,
            "property_switch_p95_le_500ms": result["timings_ms"]["property_switch_p95"] <= 500.0,
            "cancel_latency_le_1000ms": (cancel_ms or 0.0) <= 1000.0,
        }
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Arction PERF01 four-tier benchmarks.")
    parser.add_argument(
        "--tiers",
        nargs="+",
        default=["small", "medium", "large", "enterprise"],
        choices=list(PERF_TIER_SPECS),
    )
    parser.add_argument("--out", type=Path, default=None, help="Optional JSON output path.")
    parser.add_argument(
        "--skip-session-on-enterprise",
        action="store_true",
        help="Skip full ProjectSession open on Enterprise tier to speed up quick CI runs.",
    )
    args = parser.parse_args(argv)

    results = [
        benchmark_tier(
            tier,
            include_session_checks=not (
                args.skip_session_on_enterprise and tier == "enterprise"
            ),
        )
        for tier in args.tiers
    ]
    payload = {"benchmark": "PERF01", "results": results}
    rendered = json.dumps(payload, indent=2)
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered + "\n", encoding="utf-8")
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
