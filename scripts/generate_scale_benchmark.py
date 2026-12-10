#!/usr/bin/env python3
"""Generate the synthetic 52-ECU / 1,050+ signal scale benchmark dataset."""

from __future__ import annotations

import argparse
from pathlib import Path

from arction.benchmarks.scale_gen import build_scale_vehicle_loaded_project
from arction.core.graph import build_graph
from arction.core.slicer import slice_project_variant
from arction.exporters.graph_json import export_graph_json


def main() -> None:
    parser = argparse.ArgumentParser(description="Export 52-ECU scale benchmark Graph JSON.")
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("dist/scale-benchmark"),
        help="Output directory for variant graph.json files.",
    )
    args = parser.parse_args()

    proj = build_scale_vehicle_loaded_project()
    for var in proj.variants:
        sliced = slice_project_variant(proj, var.id)
        graph, diags = build_graph(sliced)
        if diags:
            raise SystemExit(f"Scale benchmark failed validation for {var.id}: {diags[0].format()}")
        target = args.out / f"{var.id}.json"
        export_graph_json(graph, target, variant=var.id)
        print(f"Wrote {target} ({len(graph.ecus)} ECUs, {len(graph.signals)} signals)")


if __name__ == "__main__":
    main()
