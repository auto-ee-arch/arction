"""Stage 4 tests: ASPICE SYS.3 / ISO 26262 traceability matrix & SHA-256 artifact linkage."""

from __future__ import annotations

import json
from pathlib import Path

from arction.analysis.traceability import (
    build_trace_matrix,
    render_trace_csv,
    render_trace_markdown,
)
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.exporters.bundle import build_variant_bundle


def test_traceability_matrix_embeds_manifest_sha256_and_fmea_rows(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    bundle = build_variant_bundle(graph, tmp_path / "bundle_flagship", variant_id="flagship_ev")
    manifest_text = (bundle / "manifest.sha256").read_text(encoding="utf-8")
    manifest_map = {
        line.split("  ", 1)[1]: line.split("  ", 1)[0]
        for line in manifest_text.splitlines()
        if "  " in line
    }

    # Traceability files written inside bundle and hashed in manifest.sha256
    trace_json_path = bundle / "traceability" / "trace.json"
    assert trace_json_path.is_file()
    assert "traceability/trace.json" in manifest_map
    assert "safety/fmea.json" in manifest_map
    assert "sysmlv2/model.json" in manifest_map
    assert "harness/harness.kbl" in manifest_map
    assert "timing/latency.json" in manifest_map

    matrix = build_trace_matrix(graph, variant="flagship_ev", bundle_dir=bundle)
    assert matrix.coverage.total_requirements == 4
    assert matrix.coverage.linked_requirements == 4
    assert matrix.coverage.unlinked_requirements == []

    req12 = next(r for r in matrix.requirements if r.req_id == "REQ-EXT-LIGHT-012")
    assert "fc:lighting.auto_headlight" in req12.elements
    assert len(req12.fmea_rows) > 0
    art_by_path = {a.path: a.sha256 for a in req12.artifacts}
    assert "dbc/front_can.dbc" in art_by_path
    assert art_by_path["dbc/front_can.dbc"] == manifest_map["dbc/front_can.dbc"]
    assert art_by_path["sysmlv2/model.json"] == manifest_map["sysmlv2/model.json"]

    md = render_trace_markdown(matrix)
    csv_text = render_trace_csv(matrix)
    assert "REQ-EXT-LIGHT-012" in md
    assert "REQ-SAF-LIGHT-001" in csv_text

    # Re-read trace.json from bundle and confirm valid JSON matching schema
    raw = json.loads(trace_json_path.read_text(encoding="utf-8"))
    assert raw["coverage"]["linked_requirements"] == 4
