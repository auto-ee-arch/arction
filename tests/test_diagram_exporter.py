"""Tests for deterministic Mermaid diagram generation."""

from __future__ import annotations

from pathlib import Path

from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.exporters.diagram import export_mermaid


def test_mermaid_diagrams_deterministic_and_complete(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(loaded)
    assert diags == []

    run_a = export_mermaid(graph, tmp_path / "a")
    run_b = export_mermaid(graph, tmp_path / "b")
    assert [p.name for p in run_a] == ["topology.mmd", "functional.mmd"]
    for pa, pb in zip(run_a, run_b, strict=True):
        assert pa.read_bytes() == pb.read_bytes()

    topo_text = (tmp_path / "a" / "topology.mmd").read_text(encoding="utf-8")
    assert topo_text.startswith("flowchart LR\n")
    assert "FrontZoneController" in topo_text
    assert "CentralCompute" in topo_text
    assert "FrontCANFD" in topo_text
    assert "EthBackbone" in topo_text
    assert "eFuse_04_FrontZone" in topo_text

    func_text = (tmp_path / "a" / "functional.mmd").read_text(encoding="utf-8")
    assert func_text.startswith("flowchart LR\n")
    assert "AutoHeadlightControl" in func_text
    assert "ASIL_B" in func_text
    assert "Budget: 100ms" in func_text
    assert "sig:body.ambient_light_lux" in func_text
    assert "svc:lighting.set_beam_state" in func_text
