"""Tests for Markdown ICD exporter, release bundles, and Tier-1 ECU slice bundles."""

from __future__ import annotations

import hashlib
from pathlib import Path

from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.exporters.icd import render_icd_markdown

runner = CliRunner()


def _verify_sha256_manifest(bundle_dir: Path) -> dict[str, str]:
    manifest = bundle_dir / "manifest.sha256"
    assert manifest.is_file()
    entries: dict[str, str] = {}
    for line in manifest.read_text(encoding="utf-8").splitlines():
        digest, rel = line.split("  ", 1)
        actual = hashlib.sha256((bundle_dir / rel).read_bytes()).hexdigest()
        assert actual == digest, f"Checksum mismatch for {rel}"
        entries[rel] = digest
    return entries


def test_icd_markdown_deterministic_and_complete(example_poc_dir: Path) -> None:
    graph, diags = build_graph(slice_project_variant(load_project(example_poc_dir), "flagship_ev"))
    assert diags == []

    md_a = render_icd_markdown(graph, scope_label="Vehicle Variant `flagship_ev`")
    md_b = render_icd_markdown(graph, scope_label="Vehicle Variant `flagship_ev`")
    assert md_a == md_b
    assert "## 2. Bus Load Summary" in md_a
    assert "sig:body.matrix_zone_mask" in md_a
    assert "svc:lighting.set_beam_state" in md_a
    assert "pwr:pdc_main.efuse_04" in md_a
    assert "REQ-EXT-LIGHT-012" in md_a


def test_cli_build_all_variants_produces_verified_bundles(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    out_dir = tmp_path / "dist"
    res = runner.invoke(
        app,
        ["build", str(example_poc_dir), "--all-variants", "--out", str(out_dir)],
    )
    assert res.exit_code == 0, res.output

    for vid in ("base_ev", "flagship_ev"):
        vdir = out_dir / vid
        entries = _verify_sha256_manifest(vdir)
        assert "dbc/front_can.dbc" in entries
        assert "dbc/rear_can.dbc" in entries
        assert "arxml/auto_headlight_poc.arxml" in entries
        assert "c_headers/arction_front_can.h" in entries
        assert "c_headers/arction_rear_can.h" in entries
        assert "c_headers/arction_services.h" in entries
        assert "wireshark/arction_someip.lua" in entries
        assert "icd/icd.md" in entries
        assert "icd/icd.html" in entries
        assert "diagrams/topology.mmd" in entries
        assert "diagrams/functional.mmd" in entries
        assert "diagrams/topology.d2" in entries
        assert "diagrams/functional.d2" in entries
        assert "graph.json" in entries

    base_dbc = (out_dir / "base_ev" / "dbc" / "front_can.dbc").read_text(encoding="utf-8")
    flag_dbc = (out_dir / "flagship_ev" / "dbc" / "front_can.dbc").read_text(encoding="utf-8")
    assert "MatrixZoneMask" not in base_dbc
    assert "MatrixZoneMask" in flag_dbc

    base_arxml = (out_dir / "base_ev" / "arxml" / "auto_headlight_poc.arxml").read_text(
        encoding="utf-8"
    )
    flag_arxml = (out_dir / "flagship_ev" / "arxml" / "auto_headlight_poc.arxml").read_text(
        encoding="utf-8"
    )
    assert "MatrixZoneMask" not in base_arxml
    assert "MatrixZoneMask" in flag_arxml

    base_json = (out_dir / "base_ev" / "graph.json").read_text(encoding="utf-8")
    flag_json = (out_dir / "flagship_ev" / "graph.json").read_text(encoding="utf-8")
    assert '"schema_version": "2.0"' in base_json
    assert "sig:body.matrix_zone_mask" not in base_json
    assert "sig:body.matrix_zone_mask" in flag_json


def test_cli_slice_tier1_ecu_bundle_strips_unrelated_ip(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    out_dir = tmp_path / "slice_zf"
    res = runner.invoke(
        app,
        [
            "slice",
            str(example_poc_dir),
            "--ecu",
            "ecu:zonal_front",
            "--variant",
            "flagship_ev",
            "--out",
            str(out_dir),
        ],
    )
    assert res.exit_code == 0, res.output

    entries = _verify_sha256_manifest(out_dir)
    assert "dbc/front_can.dbc" in entries
    assert "dbc/rear_can.dbc" not in entries
    assert "arxml/auto_headlight_poc.arxml" in entries
    assert "c_headers/arction_front_can.h" in entries
    assert "c_headers/arction_rear_can.h" not in entries
    assert "c_headers/arction_services.h" in entries
    assert "wireshark/arction_someip.lua" in entries
    assert "icd.md" in entries

    icd_text = (out_dir / "icd.md").read_text(encoding="utf-8")
    assert "ecu:zonal_front" in icd_text
    assert "sig:body.rear_tail_cmd" not in icd_text
    assert "ecu:zonal_rear" not in icd_text

    arxml_text = (out_dir / "arxml" / "auto_headlight_poc.arxml").read_text(encoding="utf-8")
    assert "ExteriorLightingService" in arxml_text
    assert "rear_can" not in arxml_text
    assert "RearLightingService" not in arxml_text
    assert "TailCmd_01" not in arxml_text
    assert "ecu:zonal_rear" not in arxml_text

    svc_h_text = (out_dir / "c_headers" / "arction_services.h").read_text(encoding="utf-8")
    assert "EXTERIORLIGHTINGSERVICE" in svc_h_text
    assert "RearLightingService" not in svc_h_text
    assert "REARLIGHTINGSERVICE" not in svc_h_text

    lua_text = (out_dir / "wireshark" / "arction_someip.lua").read_text(encoding="utf-8")
    assert "ExteriorLightingService" in lua_text
    assert "RearLightingService" not in lua_text
