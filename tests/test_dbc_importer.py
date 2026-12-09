"""Tests for legacy DBC importer (arction import dbc) round-trip scaffolding."""

from __future__ import annotations

from pathlib import Path

from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.drc import BitOverlapAndBoundsRule
from arction.exporters.dbc import export_dbc

runner = CliRunner()


def test_dbc_importer_roundtrip_scaffolds_valid_arction_yaml(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    # 1. Export flagship_ev to DBC
    graph, diags = build_graph(slice_project_variant(load_project(example_poc_dir), "flagship_ev"))
    assert diags == []
    dbc_dir = tmp_path / "exported_dbc"
    export_dbc(graph, dbc_dir)
    front_dbc = dbc_dir / "front_can.dbc"
    assert front_dbc.is_file()

    # 2. Import DBC via CLI into fresh Arction YAML project
    imported_dir = tmp_path / "imported_arch"
    res = runner.invoke(
        app,
        [
            "import",
            "dbc",
            str(front_dbc),
            "--bus",
            "bus:legacy_front",
            "--out",
            str(imported_dir),
        ],
    )
    assert res.exit_code == 0, res.output
    assert "Imported" in res.output
    assert "asil='QM'" in res.output
    assert "req_refs=[]" in res.output

    # 3. Verify scaffolded YAML passes load_project + build_graph + DRC-NET-001 cleanly
    loaded = load_project(imported_dir)
    assert loaded.errors == []
    imp_graph, imp_diags = build_graph(loaded)
    assert imp_diags == []
    assert len(imp_graph.frames) == 3
    assert len(imp_graph.signals) == 9
    assert BitOverlapAndBoundsRule().check(imp_graph) == []
