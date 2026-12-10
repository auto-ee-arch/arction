"""Tests for Graph JSON v2.0 exporter, 52-ECU scale generator, and portal-data CLI."""

from __future__ import annotations

import json
import subprocess
import time
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

from typer.testing import CliRunner

from arction.analysis.latency import analyze_latency
from arction.benchmarks.scale_gen import build_scale_vehicle_loaded_project
from arction.cli import app
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.drc import Severity, compute_bus_loads, create_default_engine, occupied_bits
from arction.exporters.graph_json import build_graph_json_payload, export_portal_data
from arction.exporters.harness import derive_wires
from arction.exporters.sysmlv2 import build_sysmlv2_elements, validate_sysml_json

runner = CliRunner()


def _load_poc_graph(example_poc_dir: Path, variant: str) -> ArchitectureGraph:
    loaded = slice_project_variant(load_project(example_poc_dir), variant)
    graph, diags = build_graph(loaded)
    assert diags == []
    return graph


def _bfs(adj: dict[str, list[str]], start: str) -> set[str]:
    visited: set[str] = {start}
    queue: deque[str] = deque([start])
    while queue:
        node = queue.popleft()
        for nxt in adj.get(node, []):
            if nxt not in visited:
                visited.add(nxt)
                queue.append(nxt)
    return visited


def test_graph_json_v2_payload_accuracy_across_variants(example_poc_dir: Path) -> None:
    base_graph = _load_poc_graph(example_poc_dir, "base_ev")
    flag_graph = _load_poc_graph(example_poc_dir, "flagship_ev")

    base_payload = build_graph_json_payload(base_graph, variant="base_ev")
    flag_payload = build_graph_json_payload(flag_graph, variant="flagship_ev")

    for graph, payload, vid in (
        (base_graph, base_payload, "base_ev"),
        (flag_graph, flag_payload, "flagship_ev"),
    ):
        assert payload["meta"]["schema_version"] == "2.1"
        assert payload["meta"]["variant"] == vid
        counts = payload["meta"]["counts"]
        for key, expected_val in {
            "requirements": len(graph.requirements),
            "components": len(graph.components),
            "chains": len(graph.chains),
            "state_machines": len(graph.state_machines),
            "sequences": len(graph.sequences),
            "timing_constraints": len(graph.timing_constraints),
            "signals": len(graph.signals),
            "frames": len(graph.frames),
            "services": len(graph.services),
            "ecus": len(graph.ecus),
            "buses": len(graph.buses),
            "power_domains": len(graph.power_domains),
            "fuse_channels": len(graph.fuse_channels),
            "harnesses": len(graph.harnesses),
            "wires": len(graph.wires),
            "allocations": len(graph.allocations),
            "comm_bindings": len(graph.comm_bindings),
            "routings": len(graph.routings),
            "pinouts": len(graph.pinouts),
        }.items():
            assert counts[key] == expected_val
        assert "behavior" in payload["viewpoints"]
        assert "safety" in payload["viewpoints"]
        assert "requirements_matrix" in payload["traceability"]

        # 1. Bit layouts match occupied_bits() exactly
        for frm_json in payload["viewpoints"]["network"]["frames"]:
            frm_model = graph.frames[frm_json["id"]]
            assert frm_json["bit_layout"]["dlc"] == frm_model.dlc
            assert frm_json["bit_layout"]["total_bits"] == frm_model.dlc * 8
            for sig_json in frm_json["bit_layout"]["signals"]:
                expected_bits = occupied_bits(
                    sig_json["start_bit"], sig_json["bit_length"], sig_json["byte_order"]
                )
                assert sig_json["occupied_bits"] == expected_bits
                assert sig_json["byte_cells"] == [
                    {"byte": b // 8, "bit": b % 8} for b in expected_bits
                ]

        # 2. Bus loads match compute_bus_loads()
        expected_loads = compute_bus_loads(graph)
        for bus_json in payload["viewpoints"]["network"]["buses"]:
            bid = bus_json["id"]
            if bid in expected_loads:
                assert bus_json["load_percent"] == round(expected_loads[bid].load_percent, 4)
                assert bus_json["frame_count"] == expected_loads[bid].frame_count
            else:
                assert bus_json["load_percent"] == 0.0

        # 3. Power viewpoint matches DRC-PWR-001 inputs & derating math
        default_derating = graph.config.drc.default_fuse_derating
        expected_consumers: dict[str, list[tuple[str, float]]] = {}
        for ecu in graph.sorted_values(graph.ecus):
            for pwr in (ecu.power_in, ecu.power_in_redundant):
                if pwr is not None:
                    expected_consumers.setdefault(pwr.source_ref, []).append(
                        (ecu.id, pwr.max_current_a)
                    )
        for pdom_json in payload["viewpoints"]["power"]["power_domains"]:
            for ch_json in pdom_json["channels"]:
                ch_model = graph.fuse_channels[ch_json["id"]]
                derating = (
                    ch_model.derating_factor
                    if ch_model.derating_factor is not None
                    else default_derating
                )
                cons = expected_consumers.get(ch_json["id"], [])
                assert ch_json["derated_limit_a"] == round(ch_model.rated_current_a * derating, 4)
                assert ch_json["total_load_a"] == round(sum(c for _, c in cons), 4)
                assert [(c["ecu_id"], c["max_current_a"]) for c in ch_json["consumers"]] == cons

        # 4. Traceability forward/backward exact inverses & BFS reachability
        fwd: dict[str, list[str]] = payload["traceability"]["forward"]
        bwd: dict[str, list[str]] = payload["traceability"]["backward"]

        fwd_pairs = {(src, dst) for src, dsts in fwd.items() for dst in dsts}
        bwd_pairs = {(src, dst) for dst, srcs in bwd.items() for src in srcs}
        assert fwd_pairs == bwd_pairs

        # Forward BFS from ambient light sensor reaches headlight actuator ECU
        fwd_reachable = _bfs(fwd, "comp:sensor.ambient_light")
        assert "ecu:actuator_matrix_headlight" in fwd_reachable
        assert "sig:body.ambient_light_lux" in fwd_reachable
        assert "svc:lighting.set_beam_state" in fwd_reachable

        # Undirected traceability BFS reaches functional chain and actuator ECU
        undirected: dict[str, list[str]] = {}
        for s, ds in fwd.items():
            undirected.setdefault(s, []).extend(ds)
        for d, ss in bwd.items():
            undirected.setdefault(d, []).extend(ss)
        all_reachable = _bfs(undirected, "comp:sensor.ambient_light")
        assert "fc:lighting.auto_headlight" in all_reachable
        assert "ecu:actuator_matrix_headlight" in all_reachable

    # 5. Variant-specific differences: matrix_zone_mask only in flagship_ev
    base_lighting = next(
        f for f in base_payload["viewpoints"]["network"]["frames"] if f["name"] == "LightingCmd_01"
    )
    flag_lighting = next(
        f for f in flag_payload["viewpoints"]["network"]["frames"] if f["name"] == "LightingCmd_01"
    )
    assert "sig:body.matrix_zone_mask" not in [
        s["signal_ref"] for s in base_lighting["bit_layout"]["signals"]
    ]
    assert "sig:body.matrix_zone_mask" in [
        s["signal_ref"] for s in flag_lighting["bit_layout"]["signals"]
    ]

    # 6. Entity hashes differ cleanly where expected
    base_entities = base_payload["entities"]
    flag_entities = flag_payload["entities"]
    assert "sig:body.matrix_zone_mask" not in base_entities
    assert "sig:body.matrix_zone_mask" in flag_entities
    assert (
        base_entities["frm:front_can.lighting_cmd_01"]["hash"]
        != flag_entities["frm:front_can.lighting_cmd_01"]["hash"]
    )
    assert (
        base_entities["comp:gateway.front_light_bridge"]["hash"]
        != flag_entities["comp:gateway.front_light_bridge"]["hash"]
    )
    assert base_entities["bus:rear_can"]["hash"] == flag_entities["bus:rear_can"]["hash"]


def test_scale_gen_50_ecus_1000_signals_passes_graph_and_drc_all_variants() -> None:
    loaded = build_scale_vehicle_loaded_project()
    assert loaded.errors == []

    full_graph, full_diags = build_graph(loaded)
    assert full_diags == []
    assert len(full_graph.ecus) >= 50
    assert len(full_graph.signals) >= 1000

    variant_ids = sorted(full_graph.variants)
    assert variant_ids == ["performance_ev", "standard_ev"]

    for vid in variant_ids:
        sliced = slice_project_variant(loaded, vid)
        v_graph, v_diags = build_graph(sliced)
        assert v_diags == [], f"Graph diags for {vid}: {v_diags}"
        assert len(v_graph.ecus) >= 50
        assert len(v_graph.signals) >= 1000

        findings = create_default_engine(v_graph.config).run(v_graph)
        errors = [f for f in findings if f.severity == Severity.ERROR]
        assert errors == [], f"DRC errors for {vid}: {errors}"

        t0 = time.perf_counter()
        payload = build_graph_json_payload(v_graph, variant=vid, dataset="full_vehicle_50ecu")
        elapsed = time.perf_counter() - t0
        assert elapsed < 10.0, f"Scale graph.json export took {elapsed:.2f}s (> 10s)"
        raw_size = len(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        assert raw_size < 4 * 1024 * 1024, f"Scale graph.json bloated: {raw_size} bytes (>= 4MB)"
        assert payload["meta"]["schema_version"] == "2.1"
        assert payload["meta"]["counts"]["ecus"] >= 50
        assert payload["meta"]["counts"]["signals"] >= 1000
        assert payload["drc_summary"]["error_count"] == 0
        # Verify compact FTA guardrail (cut sets capped at <= 50 per chain, safety chains only)
        for ft in payload["viewpoints"]["safety"]["fault_trees"]:
            assert len(ft["minimal_cut_sets"]) <= 50

        # Verify Phase 3 exports (latency, SysML v2, harness) pass cleanly on 52-ECU benchmark
        lat = analyze_latency(v_graph, variant=vid)
        assert all(c.within_budget for c in lat.chains)
        sysml_elems = build_sysmlv2_elements(v_graph, variant=vid)
        assert validate_sysml_json(sysml_elems) == []
        hrn_res = derive_wires(v_graph)
        assert len(hrn_res.wires) > 50

    # Performance EV adds LiDAR pro chain/service compared to Standard EV
    std_graph, _ = build_graph(slice_project_variant(loaded, "standard_ev"))
    perf_graph, _ = build_graph(slice_project_variant(loaded, "performance_ev"))
    assert len(perf_graph.signals) >= len(std_graph.signals)
    assert "fc:adas.lidar_highway_pilot" not in std_graph.chains
    assert "fc:adas.lidar_highway_pilot" in perf_graph.chains


def test_cli_export_graph_json_all_variants(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    out_dir = tmp_path / "graph_json_out"
    res = runner.invoke(
        app,
        [
            "export",
            str(example_poc_dir),
            "--format",
            "graph-json",
            "--all-variants",
            "--out",
            str(out_dir),
        ],
    )
    assert res.exit_code == 0, res.output

    for vid in ("base_ev", "flagship_ev"):
        gjson = out_dir / vid / "graph.json"
        assert gjson.is_file()
        data: dict[str, Any] = json.loads(gjson.read_text(encoding="utf-8"))
        assert data["meta"]["schema_version"] == "2.1"
        assert data["meta"]["variant"] == vid


def test_cli_portal_data_include_scale_and_zero_git_tags(
    clone_poc: Callable[[], Path],
    tmp_path: Path,
) -> None:
    # Clone POC into a fresh Git repo with 0 tags to test graceful 0-tag handling
    poc_repo = clone_poc()
    subprocess.run(["git", "init"], cwd=poc_repo, check=True, capture_output=True)
    subprocess.run(
        ["git", "config", "user.email", "qa@arction.local"],
        cwd=poc_repo,
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "config", "user.name", "QA Bot"],
        cwd=poc_repo,
        check=True,
        capture_output=True,
    )
    subprocess.run(["git", "add", "."], cwd=poc_repo, check=True, capture_output=True)
    subprocess.run(
        ["git", "commit", "-m", "initial"],
        cwd=poc_repo,
        check=True,
        capture_output=True,
    )

    portal_dir = tmp_path / "portal_data"
    res = runner.invoke(
        app,
        [
            "portal-data",
            str(poc_repo),
            "--out",
            str(portal_dir),
            "--include-scale",
        ],
    )
    assert res.exit_code == 0, res.output

    manifest_path = portal_dir / "manifest.json"
    assert manifest_path.is_file()
    manifest: dict[str, Any] = json.loads(manifest_path.read_text(encoding="utf-8"))

    assert manifest["schema_version"] == "2.1"
    assert manifest["default_snapshot_id"] is not None

    dataset_ids = {d["id"] for d in manifest["datasets"]}
    assert "auto_headlight_poc" in dataset_ids
    assert "full_vehicle_50ecu" in dataset_ids

    poc_ds = next(d for d in manifest["datasets"] if d["id"] == "auto_headlight_poc")
    assert poc_ds["releases"] == ["main"]
    assert set(poc_ds["variants"]) == {"base_ev", "flagship_ev"}

    scale_ds = next(d for d in manifest["datasets"] if d["id"] == "full_vehicle_50ecu")
    assert set(scale_ds["variants"]) == {"performance_ev", "standard_ev"}

    # Verify every snapshot file referenced by manifest exists and is valid v2.0 JSON
    assert len(manifest["snapshots"]) == 4
    for snap in manifest["snapshots"]:
        snap_file = portal_dir / snap["path"]
        assert snap_file.is_file()
        snap_payload = json.loads(snap_file.read_text(encoding="utf-8"))
        assert snap_payload["meta"]["schema_version"] == "2.1"
        assert snap_payload["meta"]["counts"] == snap["counts"]

    # Also verify direct API call with max_tags=0 and non-git dir works gracefully
    non_git_out = tmp_path / "portal_non_git"
    export_portal_data(poc_repo, non_git_out, max_tags=0, include_scale=False)
    ng_manifest = json.loads((non_git_out / "manifest.json").read_text(encoding="utf-8"))
    assert len(ng_manifest["snapshots"]) == 2
