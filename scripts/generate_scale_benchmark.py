#!/usr/bin/env python3
"""Generate the synthetic 52-ECU / 1,050+ signal scale benchmark dataset."""

from __future__ import annotations

import argparse
import json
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
    dataset_id = "full_vehicle_50ecu"
    variant_entries: list[dict[str, str]] = []
    for var in proj.variants:
        sliced = slice_project_variant(proj, var.id)
        graph, diags = build_graph(sliced)
        if diags:
            raise SystemExit(f"Scale benchmark failed validation for {var.id}: {diags[0].format()}")
        target = args.out / f"{var.id}.json"
        export_graph_json(graph, target, variant=var.id, dataset=dataset_id)
        variant_entries.append({"id": var.id, "path": f"{var.id}.json"})
        print(f"Wrote {target} ({len(graph.ecus)} ECUs, {len(graph.signals)} signals)")

    manifest_path = args.out / "manifest.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(
        json.dumps(
            {
                "schema_version": "2.1",
                "dataset": dataset_id,
                "project_name": proj.config.project_name,
                "variants": variant_entries,
            },
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )
    print(f"Wrote {manifest_path}")


if __name__ == "__main__":
    main()
