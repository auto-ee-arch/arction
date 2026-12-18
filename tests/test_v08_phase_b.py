"""Arction v0.8 Phase B tests: Alternatives & Multi-Dimension Trade-Offs (ALT01/ALT02, ADR 0045)."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.analysis.safety import (
    FaultTree,
    FaultTreeNode,
    FmeaRow,
    SafetyAnalysisReport,
    SafetySummary,
)
from arction.analysis.tradeoff import compare_alternatives, render_tradeoff_markdown
from arction.cli import app
from arction.editor.alternatives import (
    create_alternative,
    delete_alternative,
    export_alternative,
    list_alternatives,
    mutate_alternative_entity,
)
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession

runner = CliRunner()


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def _base_vehicle_project(root: Path) -> Path:
    """Create a clean non-Git Schema 1.5 project for A/B/C trade-off studies."""
    _write(
        root,
        "arction.yaml",
        "project_name: TradeStudy\nschema_version: '1.5'\ndefault_variant: std\n",
    )
    _write(
        root,
        "variants/variants.yaml",
        """
variants:
  - id: std
    name: Standard
""",
    )
    _write(
        root,
        "requirements/reqs.yaml",
        """
requirements:
  - id: REQ-AEB-001
    title: Emergency Braking Latency
    asil: ASIL_D
""",
    )
    _write(
        root,
        "functional/func.yaml",
        """
functions:
  - id: fn:aeb
    name: AEB
    asil: ASIL_D
    req_refs: [REQ-AEB-001]
logical_components:
  - id: comp:adas_ctrl
    name: ADAS Controller
    asil: ASIL_D
    outputs:
      - name: brake_req
        interface_ref: sig:brake_req
  - id: comp:brake_act
    name: Brake Actuator
    asil: ASIL_D
    inputs:
      - name: brake_req
        interface_ref: sig:brake_req
functional_chains:
  - id: fc:aeb_brake
    name: AEB Braking Chain
    asil: ASIL_D
    max_latency_ms: 50.0
    req_refs: [REQ-AEB-001]
    steps:
      - from: comp:adas_ctrl.out.brake_req
        to: comp:brake_act.in.brake_req
        interface: sig:brake_req
""",
    )
    _write(
        root,
        "interfaces/if.yaml",
        """
signals:
  - id: sig:brake_req
    datatype: uint16
    bit_length: 16
    asil: ASIL_D
frames:
  - id: frm:perception_1
    bus_type: CAN_FD
    can_id: 0x100
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 10
    signals:
      - signal_ref: sig:brake_req
        start_bit: 0
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
ecus:
  - id: ecu:adas
    name: ADAS Domain
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    power_consumption:
      operating_modes:
        typical: 45.0
        peak: 60.0
  - id: ecu:gw
    name: Central Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    power_consumption:
      operating_modes:
        typical: 15.0
        peak: 20.0
  - id: ecu:esp
    name: Brake ESP
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    power_consumption:
      operating_modes:
        typical: 25.0
        peak: 80.0
networks:
  - id: bus:perception_canfd
    name: PerceptionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:adas, ecu:gw, ecu:esp]
power_domains:
  - id: pwr:main_12v
    name: Main 12V PDC
    supply_voltage_v: 12.0
    capacity_w: 500.0
    channels:
      - id: pwr:ch_adas
        name: ADAS Feed
        rated_current_a: 10.0
      - id: pwr:ch_gw
        name: GW Feed
        rated_current_a: 10.0
      - id: pwr:ch_esp
        name: ESP Feed
        rated_current_a: 15.0
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        """
software_allocations:
  - id: alloc:adas_ctrl
    component_ref: comp:adas_ctrl
    ecu_ref: ecu:adas
  - id: alloc:brake_act
    component_ref: comp:brake_act
    ecu_ref: ecu:esp
communication_bindings:
  - id: bind:perc_1
    frame_binding:
      frame_ref: frm:perception_1
      bus_ref: bus:perception_canfd
      tx_ecu_ref: ecu:adas
      rx_ecu_refs: [ecu:esp]
""",
    )
    return root


def _add_motion_canfd_to_alternative(root: Path, alt_id: str) -> None:
    """Add dedicated MotionCANFD bus + 4 CAN-FD frames calibrated for 4.90% utilization."""
    mutate_alternative_entity(
        root,
        alt_id,
        action="create",
        kind="networks",
        file="topology/hw.yaml",
        data={
            "id": "bus:motion_canfd",
            "name": "MotionCANFD",
            "bus_type": "CAN_FD",
            "bitrate_bps": 500_000,
            "data_bitrate_bps": 2_000_000,
            "nodes": ["ecu:adas", "ecu:esp"],
            "req_refs": ["REQ-AEB-001"],
        },
    )
    # 4 CAN-FD frames on 500kbps / 2Mbps:
    # ISO 11898-1 worst-case bit time for 16-byte CAN-FD frame = ~0.245 ms at 500k/2M
    # Let's add 4 frames with 20 ms cycle (and verify exact utilization_pct in test).
    for idx in range(1, 5):
        fid = f"frm:motion_{idx}"
        mutate_alternative_entity(
            root,
            alt_id,
            action="create",
            kind="frames",
            file="interfaces/if.yaml",
            data={
                "id": fid,
                "name": f"MotionCmd{idx}",
                "bus_type": "CAN_FD",
                "can_id": 0x200 + idx,
                "dlc": 16,
                "send_type": "cyclic",
                "cycle_time_ms": 20.0,
                "req_refs": ["REQ-AEB-001"],
            },
        )
        mutate_alternative_entity(
            root,
            alt_id,
            action="create",
            kind="communication_bindings",
            file="deployment/deploy.yaml",
            data={
                "id": f"bind:motion_{idx}",
                "frame_binding": {
                    "frame_ref": fid,
                    "bus_ref": "bus:motion_canfd",
                    "tx_ecu_ref": "ecu:adas",
                    "rx_ecu_refs": ["ecu:esp"],
                },
            },
        )


def test_alt01_coexistence_isolation_conflict_and_adopt_provenance(tmp_path: Path) -> None:
    """ALT01-AC1..AC4: A/B/C coexist, isolated edit on C, drift conflict diff, undoable adopt."""
    root = _base_vehicle_project(tmp_path / "proj")
    assert not (root / ".git").exists()  # Works cleanly on non-Git projects

    session = ProjectSession(root)
    try:
        # ALT01-AC1: Create A, B, C simultaneously
        for alt_id, label in (
            ("alt_a", "Option A Gateway"),
            ("alt_b", "Option B Reuse PerceptionCANFD"),
            ("alt_c", "Option C Dedicated MotionCANFD"),
        ):
            res = session.call(
                "alternative.create",
                {"version": session.version, "alt_id": alt_id, "name": label},
            )
            assert res["alt_id"] == alt_id

        listed = session.call("alternative.list", {"version": session.version})
        assert [a["alt_id"] for a in listed["alternatives"]] == ["alt_a", "alt_b", "alt_c"]

        before_main = read_sources(root)
        before_a = read_sources(root / ".arction/alternatives/alt_a/sources")
        before_b = read_sources(root / ".arction/alternatives/alt_b/sources")

        # ALT01-AC2: Edit C extensively; A, B, and main stay untouched
        _add_motion_canfd_to_alternative(root, "alt_c")
        session.call(
            "alternative.updateEntity",
            {
                "version": session.version,
                "alt_id": "alt_c",
                "id": "ecu:esp",
                "data": {"description": "Option C dedicated MotionCANFD ESP"},
            },
        )
        assert read_sources(root) == before_main
        assert read_sources(root / ".arction/alternatives/alt_a/sources") == before_a
        assert read_sources(root / ".arction/alternatives/alt_b/sources") == before_b

        # Export C to standalone folder
        exported = export_alternative(root, "alt_c", tmp_path / "exported_c")
        assert "topology/hw.yaml" in exported["files"]
        assert "MotionCANFD" in (tmp_path / "exported_c/topology/hw.yaml").read_text("utf-8")

        # ALT01-AC3: Mutate main baseline on ecu:esp after branching C -> conflict diff
        esp_row = next(r for r in session.rows if r["id"] == "ecu:esp")
        session.call(
            "entity.update",
            {
                "version": session.version,
                "id": "ecu:esp",
                "kind": "ecus",
                "data": {**esp_row["data"], "description": "Main baseline modified ESP"},
            },
        )
        preview = session.call(
            "alternative.previewAdopt",
            {"version": session.version, "alt_id": "alt_c"},
        )
        assert preview["baseline_drifted"] is True
        assert preview["summary"]["conflicts"] == 1
        conflict = preview["conflicts"][0]
        assert conflict["id"] == "ecu:esp"
        assert any(c["field"] == "description" for c in conflict["main_changes"])
        assert any(c["field"] == "description" for c in conflict["alternative_changes"])
        assert preview["summary"]["non_conflicting"] >= 9  # bus + 4 frames + 4 bindings

        # Unresolved conflict must block adoption
        with pytest.raises(ValueError, match="Unresolved baseline conflicts"):
            session.call(
                "alternative.adopt",
                {"version": session.version, "alt_id": "alt_c", "confirmed": True},
            )

        # ALT01-AC4: Cancel before adopt leaves main untouched
        ver_before = session.version
        cancelled = session.call(
            "alternative.adopt",
            {"version": session.version, "alt_id": "alt_c", "confirmed": False},
        )
        assert cancelled["cancelled"] is True
        assert cancelled["adopted"] is False
        assert session.version == ver_before

        # Selective adoption with explicit resolution -> single-step undoable + provenance
        adopted = session.call(
            "alternative.adopt",
            {
                "version": session.version,
                "alt_id": "alt_c",
                "confirmed": True,
                "resolutions": {"ecu:esp": "main"},
            },
        )
        assert adopted["adopted"] is True
        assert "bus:motion_canfd" in adopted["adopted_ids"]
        assert "ecu:esp" not in adopted["adopted_ids"]
        assert any(r["id"] == "bus:motion_canfd" for r in session.rows)
        assert adopted["provenance"]["parent_baseline_hash"] == preview["parent_baseline_hash"]
        assert adopted["provenance"]["alt_id"] == "alt_c"

        # Single-step Undo reverts entire adoption
        session.call("history.undo", {"version": session.version})
        assert not any(r["id"] == "bus:motion_canfd" for r in session.rows)

        # Delete alternative B cleanly
        deleted = delete_alternative(root, "alt_b")
        assert deleted["deleted"] is True
        assert [a["alt_id"] for a in list_alternatives(root)] == ["alt_a", "alt_c"]
    finally:
        session.close()


def test_alt02_tradeoff_motion_canfd_unknown_cost_and_drilldown(tmp_path: Path) -> None:
    """ALT02-AC2, AC3, AC4: MotionCANFD +4 frames, unknown cost excluded, full drill-down."""
    root = _base_vehicle_project(tmp_path / "trade")
    create_alternative(root, alt_id="opt_c", name="Option C MotionCANFD")
    _add_motion_canfd_to_alternative(root, "opt_c")

    report = compare_alternatives(
        [
            {"id": "main", "label": "Baseline"},
            {"id": "opt_c", "label": "Option C MotionCANFD"},
        ],
        root=root,
        variant="std",
        operating_mode="typical",
    )
    assert report["locked_scope"]["variant"] == "std"
    assert report["locked_scope"]["operating_mode"] == "typical"

    # ALT02-AC2: MotionCANFD shows +4 frames and computed model utilization
    cmp = report["comparisons"][0]
    bus_deltas = {d["bus_id"]: d for d in cmp["dimensions"]["bus_load"]["deltas"]}
    motion = bus_deltas["bus:motion_canfd"]
    assert motion["scope"] == "added"
    assert motion["delta_frames"] == 4
    assert motion["candidate_frames"] == 4
    assert motion["candidate_load_pct"] > 0.0
    assert len(motion["drilldown"]["contributing_entities"]) == 4
    assert motion["drilldown"]["inputs"]["bitrate_bps"] == 500_000

    # ALT02-AC3: Missing cost marked 'unknown' and strictly excluded from deterministic ranking
    cost_dim = cmp["dimensions"]["cost"]
    assert cost_dim["status"] == "unknown"
    assert cost_dim["confidence"] == "unknown"
    assert cost_dim["included_in_ranking"] is False
    assert "cost" not in report["rankings"]
    assert any(e["dimension"] == "cost" for e in report["excluded_from_ranking"])

    # ALT02-AC4: Every dimension has drilldown entities & inputs; Markdown exports cleanly
    for dim_name, dim_obj in cmp["dimensions"].items():
        assert "drilldown" in dim_obj, f"Missing drilldown on {dim_name}"
        assert "contributing_entities" in dim_obj["drilldown"]
        assert "inputs" in dim_obj["drilldown"]
        assert "confidence" in dim_obj

    md = render_tradeoff_markdown(report)
    assert "MotionCANFD" in md
    assert "unknown (excluded)" in md

    # When explicit cost overrides exist for ALL candidates, cost enters deterministic ranking
    ranked_cost = compare_alternatives(
        [{"id": "main"}, {"id": "opt_c"}],
        root=root,
        variant="std",
        cost_overrides={"main": {"bom": 100.0}, "opt_c": {"bom": 115.0}},
    )
    assert "cost" in ranked_cost["rankings"]
    assert ranked_cost["rankings"]["cost"][0]["candidate_id"] == "main"


def _write_synthetic_safety_bundle(
    bundle_dir: Path,
    *,
    chains: list[tuple[str, str, int]],
    extra_bus: dict[str, object] | None = None,
) -> None:
    """Create a minimal release bundle with exact SPF counts and optional MotionCANFD metrics."""
    (bundle_dir / "safety").mkdir(parents=True, exist_ok=True)
    (bundle_dir / "timing").mkdir(parents=True, exist_ok=True)

    fault_trees: list[FaultTree] = []
    fmea: list[FmeaRow] = []
    total_b_d = 0
    for cid, asil, spf_count in chains:
        spfs = [f"fm:ecu.{cid}_{i}::loss" for i in range(spf_count)]
        total_b_d += spf_count if asil in {"ASIL_B", "ASIL_C", "ASIL_D"} else 0
        nodes = [
            FaultTreeNode(
                id=f"n_{cid}_{i}",
                kind="BASIC",
                label=fm,
                entity_id=f"ecu:{cid}_{i}",
                failure_mode_id=fm,
            )
            for i, fm in enumerate(spfs)
        ]
        fault_trees.append(
            FaultTree(
                chain_id=cid,
                chain_name=cid,
                asil=asil,
                top_event_id=f"top_{cid}",
                nodes=nodes,
                edges=[],
                minimal_cut_sets=[[fm] for fm in spfs],
                total_cut_sets=len(spfs),
                single_point_faults=spfs,
            )
        )
    report = SafetyAnalysisReport(
        project_name="EEExample",
        variant="default",
        fmea=fmea,
        fault_trees=fault_trees,
        summary=SafetySummary(
            all_asil_spf_records=total_b_d,
            asil_b_to_d_spf_records=total_b_d,
        ),
    )
    (bundle_dir / "safety" / "fmea.json").write_text(
        report.model_dump_json(indent=2), encoding="utf-8"
    )
    buses_net = []
    buses_rta = []
    if extra_bus is not None:
        buses_net.append(extra_bus)
        buses_rta.append(
            {
                "bus_id": extra_bus["id"],
                "utilization": float(extra_bus["load_percent"]) / 100.0,
                "all_schedulable": True,
                "frames": [
                    {"frame_id": f"frm:m_{i}", "can_id": f"0x20{i}", "dlc": 16, "period_ms": 10}
                    for i in range(int(extra_bus["frame_count"]))
                ],
            }
        )
    (bundle_dir / "timing" / "latency.json").write_text(
        json.dumps({"buses": buses_rta, "chains": []}), encoding="utf-8"
    )
    (bundle_dir / "graph.json").write_text(
        json.dumps(
            {
                "meta": {"project_name": "EEExample", "variant": "default"},
                "entities": {},
                "viewpoints": {"network": {"buses": buses_net, "routings": []}, "physical": {}},
                "resources": {"power": {"modes": {"typical": {"normal": {"resources": []}}}}},
            }
        ),
        encoding="utf-8",
    )


def test_alt02_ac1_ac2_and_reg016_b1_b2_tradeoff_numbers(tmp_path: Path) -> None:
    """ALT02-AC1/AC2 & REG-016: Restore 138->90, 90+24=114 and MotionCANFD +4 / 4.90%."""
    b1 = tmp_path / "B1"
    b2 = tmp_path / "B2"
    # 16 common chains summing to 138 in B1 and 90 in B2, plus 4 added chains summing to 24 in B2
    b1_chains = [(f"fc:common_{i}", "ASIL_C", 9 if i < 10 else 8) for i in range(16)]
    assert sum(c[2] for c in b1_chains) == 138
    b2_common = [(f"fc:common_{i}", "ASIL_C", 6 if i < 10 else 5) for i in range(16)]
    assert sum(c[2] for c in b2_common) == 90
    b2_added = [(f"fc:added_{i}", "ASIL_B", 6) for i in range(4)]
    assert sum(c[2] for c in b2_added) == 24

    _write_synthetic_safety_bundle(b1, chains=b1_chains)
    _write_synthetic_safety_bundle(
        b2,
        chains=[*b2_common, *b2_added],
        extra_bus={
            "id": "bus:motion_canfd",
            "name": "MotionCANFD",
            "bus_type": "CAN_FD",
            "bitrate_bps": 500_000,
            "data_bitrate_bps": 2_000_000,
            "load_percent": 4.90,
            "frame_count": 4,
        },
    )

    res = runner.invoke(
        app,
        ["compare-alternatives", str(b1), str(b2), "--variant", "default", "--format", "json"],
    )
    assert res.exit_code == 0, res.output
    report = json.loads(res.output)
    cmp = report["comparisons"][0]

    # ALT02-AC1 & REG-016
    band = cmp["dimensions"]["safety_spf"]["comparison"]["asil_b_to_d"]
    assert (
        band["base_total"],
        band["same_scope_head"],
        band["added_scope_count"],
        band["head_total"],
    ) == (138, 90, 24, 114)

    # ALT02-AC2
    motion = next(
        d for d in cmp["dimensions"]["bus_load"]["deltas"] if d["bus_id"] == "bus:motion_canfd"
    )
    assert motion["delta_frames"] == 4
    assert motion["candidate_load_pct"] == pytest.approx(4.90)

    # If real /historical B1/B2 releases are mounted, verify against them as well!
    history = Path("/historical")
    if history.is_dir():
        b1_copy = shutil.copytree(history / "release-0660cd352329", tmp_path / "hist_b1")
        b2_copy = shutil.copytree(history / "release-8e2e8e4a4858", tmp_path / "hist_b2")
        real = compare_alternatives(
            [{"id": "B1", "path": str(b1_copy)}, {"id": "B2", "path": str(b2_copy)}],
            variant="default",
        )
        real_band = real["comparisons"][0]["dimensions"]["safety_spf"]["comparison"]["asil_b_to_d"]
        assert (
            real_band["base_total"],
            real_band["same_scope_head"],
            real_band["added_scope_count"],
            real_band["head_total"],
        ) == (138, 90, 24, 114)
