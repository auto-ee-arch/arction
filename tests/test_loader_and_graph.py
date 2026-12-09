"""Tests for recursive YAML loader, line tracking, and ArchitectureGraph integrity checks."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

from arction.core.graph import build_graph
from arction.core.loader import load_project


def test_load_and_build_valid_poc(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    assert loaded.errors == []

    graph, diagnostics = build_graph(loaded)
    assert diagnostics == []
    assert len(graph.requirements) == 4
    assert len(graph.components) == 7
    assert len(graph.chains) == 2
    assert len(graph.signals) == 12
    assert len(graph.frames) == 4
    assert len(graph.services) == 2
    assert len(graph.ecus) == 6
    assert len(graph.buses) == 3
    assert len(graph.variants) == 2
    # All NetworkX node keys must be str (never unhashable Pydantic models)
    assert all(isinstance(node, str) for node in graph.nx_graph.nodes)
    assert "ecu:zonal_front" in graph.nx_graph
    assert "frm:front_can.sensor_cluster_01" in graph.nx_graph


def test_recursive_nested_deployment_subdirectories(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    # Move pinout_mapping.yaml into nested per-ECU directory (deployment/ecus/zf/)
    nested = poc / "deployment" / "ecus" / "zf"
    nested.mkdir(parents=True)
    src = poc / "deployment" / "pinout_mapping.yaml"
    src.rename(nested / "pinout_mapping.yaml")

    loaded = load_project(poc)
    graph, diagnostics = build_graph(loaded)
    assert diagnostics == []
    assert "pinout:zf.front_can_h" in graph.pinouts
    loc = graph.location_of("pinout:zf.front_can_h")
    assert loc is not None
    assert loc.file == "deployment/ecus/zf/pinout_mapping.yaml"


def test_rejects_cross_layer_top_level_key_with_file_and_line(
    clone_poc: Callable[[], Path],
) -> None:
    poc = clone_poc()
    bad_file = poc / "functional" / "wrong_layer.yaml"
    bad_file.write_text(
        "\n# Misplaced ECU definition\necus:\n  - id: ecu:bad\n",
        encoding="utf-8",
    )

    loaded = load_project(poc)
    assert any(
        e.code == "LOAD-LAYER"
        and e.location is not None
        and e.location.file == "functional/wrong_layer.yaml"
        and e.location.line == 3
        and "topology/" in e.message
        for e in loaded.errors
    )


def test_rejects_missing_req_ref_hard_error(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    chain_file = poc / "functional" / "chains" / "auto_headlight.yaml"
    text = chain_file.read_text(encoding="utf-8").replace("REQ-EXT-LIGHT-012", "REQ-MISSING-999")
    chain_file.write_text(text, encoding="utf-8")

    loaded = load_project(poc)
    _, diagnostics = build_graph(loaded)
    assert any(
        d.code == "GRAPH-REF-REQ"
        and "REQ-MISSING-999" in d.message
        and d.location is not None
        and d.location.file == "functional/chains/auto_headlight.yaml"
        for d in diagnostics
    )


def test_rejects_typoed_variant_shorthand_list(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    sig_file = poc / "interfaces" / "signals" / "body_signals.yaml"
    text = sig_file.read_text(encoding="utf-8").replace(
        "unit: lx",
        'unit: lx\n    variants: ["flaghsip_ev"]',
    )
    sig_file.write_text(text, encoding="utf-8")

    loaded = load_project(poc)
    _, diagnostics = build_graph(loaded)
    assert any(
        d.code == "GRAPH-VAR-INVALID" and "flaghsip_ev" in d.message for d in diagnostics
    )


def test_rejects_duplicate_can_id_on_same_bus(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    frame_file = poc / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    text = frame_file.read_text(encoding="utf-8").replace("can_id: 0x250", "can_id: 0x240")
    frame_file.write_text(text, encoding="utf-8")

    loaded = load_project(poc)
    _, diagnostics = build_graph(loaded)
    assert any(d.code == "GRAPH-UNIQ" and "0x240" in d.message for d in diagnostics)


def test_rejects_duplicate_global_entity_id(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    dup = poc / "interfaces" / "signals" / "dup_signals.yaml"
    dup.write_text(
        "signals:\n  - id: sig:body.ambient_light_lux\n    datatype: uint16\n    bit_length: 12\n",
        encoding="utf-8",
    )

    loaded = load_project(poc)
    _, diagnostics = build_graph(loaded)
    assert any(
        d.code == "GRAPH-DUP-ID" and "sig:body.ambient_light_lux" in d.message
        for d in diagnostics
    )


def test_rejects_unpacked_e2e_signal_ref(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    frame_file = poc / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    text = frame_file.read_text(encoding="utf-8").replace(
        "crc_signal_ref: sig:body.lighting_cmd_01_crc",
        "crc_signal_ref: sig:body.sensor_cluster_01_crc",
    )
    frame_file.write_text(text, encoding="utf-8")

    loaded = load_project(poc)
    _, diagnostics = build_graph(loaded)
    assert any(d.code == "GRAPH-E2E-UNPACKED" for d in diagnostics)
