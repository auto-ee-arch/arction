"""Phase B tests: NET01-04, NET06-07, ARC05, HW01-02, VAL05 (ADRs 0035-0038)."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from arction.analysis.latency import analyze_latency
from arction.cli import app
from arction.core.baseline_diff import compare_baselines, render_baseline_diff_markdown
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_project_variant
from arction.drc import create_default_engine
from arction.editor.delivery import release
from arction.editor.integrity import verify_variant
from arction.editor.session import ProjectSession
from arction.exporters.ldf import render_bus_ldf
from arction.initialize import initialize_project

runner = CliRunner()


def _rpc(session: ProjectSession, method: str, **kwargs: Any) -> Any:
    return session.call(method, {"version": session.version, **kwargs})


def _ee_b2_source() -> Path | None:
    for candidate in (
        Path("/ee-arch-example1"),
        Path(__file__).parents[2] / "ee-arch-example1",
    ):
        if (candidate / "arction.yaml").is_file():
            return candidate
    return None


def _make_base_project(tmp_path: Path, name: str = "PhaseB") -> Path:
    root = initialize_project(tmp_path / name, name=name, schema_version="1.3")
    (root / "requirements" / "reqs.yaml").write_text(
        "requirements:\n  - id: req:sys\n    title: System req\n", encoding="utf-8"
    )
    (root / "topology" / "ecus.yaml").write_text(
        """ecus:
  - id: ecu:adas
    name: ADAS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    bus_interfaces:
      - id: can_if_1
        protocol: CAN_FD
        controller: FlexCAN0
        transceiver: can_fd_2m
        max_bitrate_bps: 1000000
        max_data_bitrate_bps: 2000000
      - id: can_if_2
        protocol: CAN_FD
        controller: FlexCAN1
        transceiver: can_fd_2m
        max_bitrate_bps: 1000000
        max_data_bitrate_bps: 2000000
  - id: ecu:vcu
    name: VCU
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:esc
    name: ESC
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:eps
    name: EPS
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
networks:
  - id: bus:existing_can
    name: ExistingCAN
    bus_type: CAN
    bitrate_bps: 500000
    nodes: [ecu:adas, ecu:vcu]
    controller_names:
      ecu:adas: can1
      ecu:vcu: can1
""",
        encoding="utf-8",
    )
    return root


def test_net01_create_attach_migrate_and_single_undo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """NET01-AC1..AC4: Create MotionCANFD from 4 existing ECUs, block dup, migrate, single undo."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = _make_base_project(tmp_path)
    session = ProjectSession(root)
    ecu_count_before = sum(1 for r in session.rows if r["kind"] == "ecus")

    # Preview does not mutate state
    preview = _rpc(
        session,
        "network.createFromSelection",
        ecu_ids=["ecu:adas", "ecu:vcu", "ecu:esc", "ecu:eps"],
        name="MotionCANFD",
        bus_type="CAN_FD",
        bitrate_bps=500_000,
        data_bitrate_bps=2_000_000,
        apply=False,
    )
    assert preview["applied"] is False
    assert preview["bus_id"] == "bus:motioncanfd"
    assert not preview["conflicts"]
    assert not any(r["id"] == "bus:motioncanfd" for r in session.rows)

    # Apply creates MotionCANFD without duplicating ECUs (NET01-AC1, AC2)
    applied = _rpc(
        session,
        "network.createFromSelection",
        ecu_ids=["ecu:adas", "ecu:vcu", "ecu:esc", "ecu:eps"],
        name="MotionCANFD",
        bus_type="CAN_FD",
        bitrate_bps=500_000,
        data_bitrate_bps=2_000_000,
        apply=True,
    )
    assert applied["applied"] is True
    assert sum(1 for r in session.rows if r["kind"] == "ecus") == ecu_count_before
    bus_row = _rpc(session, "entity.get", id="bus:motioncanfd")
    assert bus_row["data"]["nodes"] == ["ecu:adas", "ecu:vcu", "ecu:esc", "ecu:eps"]
    assert bus_row["data"]["bitrate_bps"] == 500_000
    assert bus_row["data"]["data_bitrate_bps"] == 2_000_000

    # Duplicate attachment is rejected (NET01-AC3)
    with pytest.raises(ValueError, match="already attached"):
        _rpc(
            session,
            "network.attachNodes",
            bus_id="bus:motioncanfd",
            ecu_ids=["ecu:adas"],
            apply=True,
        )

    # Migrate ecu:vcu from existing_can to motioncanfd? Already on motioncanfd, so create target
    _rpc(
        session,
        "network.createFromSelection",
        ecu_ids=["ecu:esc"],
        name="ChassisCAN",
        bus_type="CAN",
        bitrate_bps=500_000,
        apply=True,
    )
    mig = _rpc(
        session,
        "network.migrateNodes",
        source_bus_id="bus:existing_can",
        target_bus_id="bus:chassiscan",
        ecu_ids=["ecu:vcu"],
        apply=True,
    )
    assert mig["applied"] is True
    assert "ecu:vcu" not in _rpc(session, "entity.get", id="bus:existing_can")["data"]["nodes"]
    assert "ecu:vcu" in _rpc(session, "entity.get", id="bus:chassiscan")["data"]["nodes"]

    # Single undo restores migration atomically (NET01-AC4)
    _rpc(session, "history.undo")
    assert "ecu:vcu" in _rpc(session, "entity.get", id="bus:existing_can")["data"]["nodes"]
    assert "ecu:vcu" not in _rpc(session, "entity.get", id="bus:chassiscan")["data"]["nodes"]


def test_net02_drc_net_006_port_limits_fd_transceiver_shared_group_and_not_assessed(
    tmp_path: Path,
) -> None:
    """NET02-AC1..AC3: Exhaustion occupancy, classical CAN on FD blocked, missing=not_assessed."""
    root = initialize_project(tmp_path / "net02", name="Net02", schema_version="1.3")
    (root / "topology" / "ports.yaml").write_text(
        """ecus:
  - id: ecu:limited
    name: LimitedECU
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
    bus_interfaces:
      - id: can_1
        protocol: CAN
        transceiver: classical_can
        max_bitrate_bps: 500000
      - id: can_2
        protocol: CAN
        transceiver: classical_can
        max_bitrate_bps: 500000
  - id: ecu:shared_mux
    name: SharedMuxECU
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
    bus_interfaces:
      - id: if_a
        protocol: CAN
        shared_group: grp_a
        assigned_bus_ref: bus:c1
      - id: if_b
        protocol: CAN
        shared_group: grp_a
        assigned_bus_ref: bus:c2
  - id: ecu:unmodeled
    name: NoTemplateECU
    ecu_type: SMART_SENSOR
    asil_capability: QM
    os_platform: BAREMETAL
networks:
  - id: bus:c1
    name: CAN1
    bus_type: CAN
    bitrate_bps: 500000
    nodes: [ecu:limited, ecu:shared_mux, ecu:unmodeled]
  - id: bus:c2
    name: CAN2
    bus_type: CAN
    bitrate_bps: 500000
    nodes: [ecu:limited, ecu:shared_mux]
  - id: bus:c3_fd
    name: CAN3FD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:limited]
""",
        encoding="utf-8",
    )
    loaded = load_project(root)
    assert loaded.errors == []
    graph, diags = build_graph(loaded)
    assert diags == []
    findings = create_default_engine(graph.config, plugins=False).run(graph)
    net006 = [f for f in findings if f.rule_id == "DRC-NET-006"]
    # Exhaustion + CAN FD mismatch on ecu:limited AND shared_group collision on ecu:shared_mux
    assert any(
        f.entity_id == "ecu:limited" and "Current occupancy:" in f.message for f in net006
    )
    assert any(
        f.entity_id == "ecu:shared_mux" and "shared_group" in f.message for f in net006
    )

    # Missing bus_interfaces template is marked not_assessed (NET02-AC3)
    res = build_resource_report(graph)
    unmodeled_row = next(
        r for r in res["bus_interfaces"]["ecus"] if r["ecu_ref"] == "ecu:unmodeled"
    )
    assert unmodeled_row["status"] == "not_assessed"

    # Dedicated classical CAN transceiver on CAN_FD conflict (NET02-AC2)
    root2 = initialize_project(tmp_path / "net02_fd", name="Net02FD", schema_version="1.3")
    (root2 / "topology" / "fd.yaml").write_text(
        """ecus:
  - id: ecu:fd_bad
    name: BadFD
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
    bus_interfaces:
      - id: if_fd_classical
        protocol: CAN_FD
        transceiver: classical_can
        max_bitrate_bps: 500000
        max_data_bitrate_bps: 2000000
        assigned_bus_ref: bus:motion
networks:
  - id: bus:motion
    name: Motion
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:fd_bad]
""",
        encoding="utf-8",
    )
    g2, _ = build_graph(load_project(root2))
    f2 = [
        f
        for f in create_default_engine(g2.config, plugins=False).run(g2)
        if f.rule_id == "DRC-NET-006"
    ]
    assert any("classical CAN" in f.message for f in f2)


def test_net03_multiplexing_drc_and_auto_pack_respects_locked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """NET03-AC1..AC4: Mutually exclusive mux passes; same-branch/ID clash fail; lock stays."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(tmp_path / "net03", name="Net03", schema_version="1.3")
    (root / "interfaces" / "mux.yaml").write_text(
        """signals:
  - id: sig:mux_sel
    name: MuxSel
    datatype: uint8
    bit_length: 8
  - id: sig:br0_a
    name: Br0A
    datatype: uint16
    bit_length: 16
  - id: sig:br1_a
    name: Br1A
    datatype: uint16
    bit_length: 16
  - id: sig:br0_collide
    name: Br0Collide
    datatype: uint8
    bit_length: 8
  - id: sig:pinned
    name: PinnedSig
    datatype: uint8
    bit_length: 8
frames:
  - id: frm:mux_ok
    name: MuxOK
    bus_type: CAN
    can_id: 256
    dlc: 8
    cycle_time_ms: 20
    signals:
      - signal_ref: sig:mux_sel
        start_bit: 0
        byte_order: intel
        is_multiplexer: true
        locked: true
      - signal_ref: sig:br0_a
        start_bit: 8
        byte_order: intel
        mux_switch_value: 0
        pdu_id: pdu_alpha
      - signal_ref: sig:br1_a
        start_bit: 8
        byte_order: intel
        mux_switch_value: 1
        pdu_id: pdu_beta
      - signal_ref: sig:pinned
        start_bit: 48
        byte_order: intel
        locked: true
  - id: frm:mux_bad
    name: MuxBad
    bus_type: CAN
    can_id: 256
    dlc: 8
    cycle_time_ms: 20
    signals:
      - signal_ref: sig:mux_sel
        start_bit: 0
        byte_order: intel
        is_multiplexer: true
      - signal_ref: sig:br0_a
        start_bit: 8
        byte_order: intel
        mux_switch_value: 0
      - signal_ref: sig:br0_collide
        start_bit: 12
        byte_order: intel
        mux_switch_value: 0
""",
        encoding="utf-8",
    )
    (root / "topology" / "bus.yaml").write_text(
        """ecus:
  - id: ecu:a
    name: A
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
networks:
  - id: bus:can1
    name: CAN1
    bus_type: CAN
    bitrate_bps: 500000
    nodes: [ecu:a]
""",
        encoding="utf-8",
    )
    (root / "deployment" / "bind.yaml").write_text(
        """communication_bindings:
  - id: bind:f1
    frame_binding:
      frame_ref: frm:mux_ok
      bus_ref: bus:can1
      tx_ecu_ref: ecu:a
  - id: bind:f2
    frame_binding:
      frame_ref: frm:mux_bad
      bus_ref: bus:can1
      tx_ecu_ref: ecu:a
""",
        encoding="utf-8",
    )

    graph, _ = build_graph(load_project(root))
    net001 = [
        f for f in create_default_engine(graph.config, plugins=False).run(graph)
        if f.rule_id == "DRC-NET-001"
    ]
    # frm:mux_ok has ZERO overlap findings (mutually exclusive mux branches 0 vs 1 allowed!)
    assert not any(f.entity_id == "frm:mux_ok" and "overlapping" in f.message for f in net001)
    # frm:mux_bad has same-branch overlap AND can_id 0x100 collision
    assert any(f.entity_id == "frm:mux_bad" and "overlapping" in f.message for f in net001)
    assert any("collides on ID 0x100" in f.message for f in net001)

    # Auto-pack never moves locked signals (NET03-AC4)
    session = ProjectSession(root)
    packed = _rpc(session, "frame.autoPack", frame_id="frm:mux_ok", apply=True)
    assert packed["applied"] is True
    assert packed["locked_count"] == 2
    by_sig = {m["signal_ref"]: m for m in packed["after_signals"]}
    assert by_sig["sig:mux_sel"]["start_bit"] == 0
    assert by_sig["sig:pinned"]["start_bit"] == 48


def test_net04_batch_e2e_p01_layout_collision_idempotency_and_reg005(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """NET04-AC1..AC4 & REG-005: P01 0/8/16, Data ID conflict rejected, idempotent, remove->DRC."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(tmp_path / "net04", name="Net04", schema_version="1.3")
    (root / "interfaces" / "e2e.yaml").write_text(
        """signals:
  - id: sig:brake_req
    name: BrakeReq
    datatype: uint16
    bit_length: 16
    asil: ASIL_D
    e2e_profile: PROFILE_01
  - id: sig:steer_req
    name: SteerReq
    datatype: uint16
    bit_length: 16
    asil: ASIL_D
    e2e_profile: PROFILE_01
frames:
  - id: frm:brake
    name: BrakeFrame
    bus_type: CAN_FD
    can_id: 100
    dlc: 8
    cycle_time_ms: 10
    asil: ASIL_D
    signals:
      - signal_ref: sig:brake_req
        start_bit: 0
        byte_order: intel
  - id: frm:steer
    name: SteerFrame
    bus_type: CAN_FD
    can_id: 101
    dlc: 8
    cycle_time_ms: 10
    asil: ASIL_D
    signals:
      - signal_ref: sig:steer_req
        start_bit: 0
        byte_order: intel
""",
        encoding="utf-8",
    )
    (root / "topology" / "t.yaml").write_text(
        """ecus:
  - id: ecu:adas
    name: ADAS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:esc
    name: ESC
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
networks:
  - id: bus:motion
    name: MotionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:adas, ecu:esc]
""",
        encoding="utf-8",
    )
    (root / "deployment" / "d.yaml").write_text(
        """communication_bindings:
  - id: bind:b1
    frame_binding:
      frame_ref: frm:brake
      bus_ref: bus:motion
      tx_ecu_ref: ecu:adas
      rx_ecu_refs: [ecu:esc]
  - id: bind:b2
    frame_binding:
      frame_ref: frm:steer
      bus_ref: bus:motion
      tx_ecu_ref: ecu:adas
      rx_ecu_refs: [ecu:esc]
""",
        encoding="utf-8",
    )

    session = ProjectSession(root)
    # Reject duplicate Data ID within bus scope (NET04-AC2)
    dup_preview = _rpc(
        session,
        "e2e.previewBatch",
        profile="PROFILE_01",
        data_id_scope="bus",
        data_id_map={"frm:brake": 273, "frm:steer": 273},
    )
    assert any("Data ID 273 collision" in c for c in dup_preview["conflicts"])
    with pytest.raises(ValueError, match="Data ID 273 collision"):
        _rpc(
            session,
            "e2e.applyBatch",
            profile="PROFILE_01",
            data_id_scope="bus",
            data_id_map={"frm:brake": 273, "frm:steer": 273},
        )

    # Apply valid batch (NET04-AC1): CRC@0, Counter@8, Payload@16
    applied = _rpc(
        session,
        "e2e.applyBatch",
        profile="PROFILE_01",
        data_id_start=273,
        data_id_scope="bus",
    )
    assert applied["applied"] is True
    assert not applied["conflicts"]
    brake = _rpc(session, "entity.get", id="frm:brake")["data"]
    by_sig = {m["signal_ref"]: m for m in brake["signals"]}
    assert by_sig[brake["e2e_protection"]["crc_signal_ref"]]["start_bit"] == 0
    assert by_sig[brake["e2e_protection"]["counter_signal_ref"]]["start_bit"] == 8
    assert by_sig["sig:brake_req"]["start_bit"] == 16
    assert not any(i["code"] == "DRC-SAF-002" for i in session.state()["issues"])

    # Idempotency on re-run (NET04-AC3)
    sig_count_after = sum(1 for r in session.rows if r["kind"] == "signals")
    second = _rpc(
        session,
        "e2e.applyBatch",
        profile="PROFILE_01",
        data_id_start=273,
        data_id_scope="bus",
    )
    assert second["changed_count"] == 0
    assert sum(1 for r in session.rows if r["kind"] == "signals") == sig_count_after

    # REG-005 & NET04-AC4: Removing Counter immediately triggers GRAPH-E2E-UNPACKED, and removing
    # e2e_protection while keeping signal E2E profile immediately triggers DRC-SAF-002.
    cnt_ref = brake["e2e_protection"]["counter_signal_ref"]
    crc_ref = brake["e2e_protection"]["crc_signal_ref"]
    brake_row = _rpc(session, "entity.get", id="frm:brake")
    brake_row["data"] = {
        **brake_row["data"],
        "signals": [m for m in brake_row["data"]["signals"] if m["signal_ref"] != cnt_ref],
    }
    _rpc(session, "entity.update", **brake_row)
    assert any(
        i["code"] in {"GRAPH-E2E-UNPACKED", "DRC-SAF-002"} and i["id"] == "frm:brake"
        for i in session.state()["issues"]
    )
    # Remove e2e_protection block + CRC/Counter while keeping safety signal's e2e_profile
    brake_row2 = _rpc(session, "entity.get", id="frm:brake")
    stripped = {k: v for k, v in brake_row2["data"].items() if k != "e2e_protection"}
    stripped["signals"] = [
        m for m in stripped["signals"] if m["signal_ref"] not in {crc_ref, cnt_ref}
    ]
    brake_row2["data"] = stripped
    _rpc(session, "entity.update", **brake_row2)
    assert any(
        i["code"] == "DRC-SAF-002" and i["id"] == "frm:brake"
        for i in session.state()["issues"]
    )


def test_net06_arc05_lin_schedule_and_mirror_timing_decomposition(tmp_path: Path) -> None:
    """NET06-AC1..AC4, ARC05-AC1..AC4, REG-007/008: LIN schedule load, mirror 108.68/75ms, FTTI."""
    root = initialize_project(tmp_path / "lin_sched", name="LinSched", schema_version="1.3")
    (root / "functional" / "f.yaml").write_text(
        """logical_components:
  - id: comp:fold_mirrors
    name: FoldMirrors
    outputs: [{name: cmd, interface_ref: sig:mirror_cmd}]
  - id: comp:pos_mirror
    name: PositionMirror
    inputs: [{name: cmd, interface_ref: sig:mirror_cmd}]
functional_chains:
  - id: fc:mirror
    name: MirrorFoldCommand
    e2e_latency_budget_ms: 100
    steps:
      - from: comp:fold_mirrors.out.cmd
        to: comp:pos_mirror.in.cmd
        interface: sig:mirror_cmd
        budget_share_ms: 100
""",
        encoding="utf-8",
    )
    (root / "interfaces" / "i.yaml").write_text(
        """signals:
  - id: sig:mirror_cmd
    name: MirrorCmd
    datatype: uint8
    bit_length: 8
frames:
  - id: frm:mirror
    name: MirrorFrame
    bus_type: LIN
    can_id: 16
    dlc: 8
    cycle_time_ms: 100
    signals:
      - signal_ref: sig:mirror_cmd
        start_bit: 0
        byte_order: intel
""",
        encoding="utf-8",
    )
    (root / "topology" / "t.yaml").write_text(
        """ecus:
  - id: ecu:bcm
    name: BCM
    ecu_type: ZONAL
    asil_capability: QM
    os_platform: AUTOSAR_CP
  - id: ecu:mirror
    name: Mirror
    ecu_type: ACTUATOR
    asil_capability: QM
    os_platform: BAREMETAL
networks:
  - id: bus:comfort_lin
    name: ComfortLIN
    bus_type: LIN
    bitrate_bps: 20000
    lin_master_ref: ecu:bcm
    nodes: [ecu:bcm, ecu:mirror]
    lin_schedule_tables:
      - id: normal_tbl
        name: NormalSchedule
        operating_mode: normal
        slots:
          - frame_ref: frm:mirror
            slot_type: unconditional
            delay_ms: 100
""",
        encoding="utf-8",
    )
    (root / "deployment" / "d.yaml").write_text(
        """software_allocations:
  - id: alloc:a
    component_ref: comp:fold_mirrors
    ecu_ref: ecu:bcm
  - id: alloc:b
    component_ref: comp:pos_mirror
    ecu_ref: ecu:mirror
communication_bindings:
  - id: bind:mirror
    frame_binding:
      frame_ref: frm:mirror
      bus_ref: bus:comfort_lin
      tx_ecu_ref: ecu:bcm
      rx_ecu_refs: [ecu:mirror]
""",
        encoding="utf-8",
    )

    graph, _ = build_graph(load_project(root))
    rep = analyze_latency(graph)
    chain_res = rep.chains[0]
    # ARC05-AC1: 100 + 8.68 = 108.68 ms > 100 ms budget
    assert chain_res.wcrt_ms == pytest.approx(108.68, abs=0.01)
    assert chain_res.within_budget is False
    # ARC05-AC4: Never conflate budget with FTTI verification
    assert chain_res.ftti_verified == "not_evaluated"
    frame_hop = next(h for h in chain_res.critical_path if h.kind == "frame")
    assert frame_hop.period_ms == pytest.approx(100.0, abs=0.01)
    assert frame_hop.tx_ms == pytest.approx(8.68, abs=0.01)

    # LDF exports authored schedule table verbatim (NET06-AC4)
    ldf = render_bus_ldf(graph, graph.buses["bus:comfort_lin"])
    assert "MirrorFrame delay 100 ms;" in ldf

    # Adjust slot delay to 75 ms -> live recalculation passes budget (ARC05-AC2, NET06-AC2)
    tpath = root / "topology" / "t.yaml"
    tpath.write_text(
        tpath.read_text(encoding="utf-8").replace("delay_ms: 100", "delay_ms: 75"),
        encoding="utf-8",
    )
    g75, _ = build_graph(load_project(root))
    c75 = analyze_latency(g75).chains[0]
    assert c75.wcrt_ms == pytest.approx(83.68, abs=0.01)
    assert c75.within_budget is True
    assert c75.slack_ms == pytest.approx(16.32, abs=0.01)
    assert c75.ftti_verified == "not_evaluated"

    # Inject slot overrun (delay_ms: 5 < 8.68 ms) -> DRC-NET-007 diagnoses overrun (NET06-AC3)
    tpath.write_text(
        tpath.read_text(encoding="utf-8").replace("delay_ms: 75", "delay_ms: 5"),
        encoding="utf-8",
    )
    g_bad, _ = build_graph(load_project(root))
    f_bad = create_default_engine(g_bad.config, plugins=False).run(g_bad)
    assert any(f.rule_id == "DRC-NET-007" and "shorter than worst-case" in f.message for f in f_bad)
    assert any(f.rule_id == "DRC-NET-007" and "exceeds error threshold" in f.message for f in f_bad)


def test_net07_routing_suggest_drc_008_and_gateway_outage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """NET07-AC1..AC3: Suggest 2 routes in batch, DRC-NET-008 loop/dup/conv, query without GW."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(tmp_path / "net07", name="Net07", schema_version="1.3")
    (root / "functional" / "f.yaml").write_text(
        """logical_components:
  - id: comp:esc_spd
    name: EscSpeed
    outputs: [{name: spd, interface_ref: sig:veh_speed}]
  - id: comp:vcu_spd
    name: VcuSpeed
    inputs: [{name: spd, interface_ref: sig:veh_speed}]
  - id: comp:bcm_spd
    name: BcmSpeed
    inputs: [{name: spd, interface_ref: sig:veh_speed}]
  - id: comp:adas_spd
    name: AdasSpeed
    inputs: [{name: spd, interface_ref: sig:veh_speed}]
functional_chains:
  - id: fc:direct_speed
    name: DirectSpeedFeedback
    e2e_latency_budget_ms: 50
    steps:
      - from: comp:esc_spd.out.spd
        to: comp:adas_spd.in.spd
        interface: sig:veh_speed
  - id: fc:gw_body_speed
    name: GwBodySpeed
    e2e_latency_budget_ms: 100
    steps:
      - from: comp:esc_spd.out.spd
        to: comp:bcm_spd.in.spd
        interface: sig:veh_speed
""",
        encoding="utf-8",
    )
    (root / "interfaces" / "i.yaml").write_text(
        """signals:
  - id: sig:veh_speed
    name: VehicleSpeed
    datatype: uint16
    bit_length: 16
    scale: 0.01
    unit: km/h
frames:
  - id: frm:chassis_spd
    name: ChassisSpeed
    bus_type: CAN_FD
    can_id: 200
    dlc: 8
    cycle_time_ms: 10
    signals:
      - signal_ref: sig:veh_speed
        start_bit: 0
        byte_order: intel
""",
        encoding="utf-8",
    )
    (root / "topology" / "t.yaml").write_text(
        """ecus:
  - id: ecu:gw
    name: Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
  - id: ecu:esc
    name: ESC
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:adas
    name: ADAS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:vcu
    name: VCU
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:bcm
    name: BCM
    ecu_type: ZONAL
    asil_capability: ASIL_B
    os_platform: AUTOSAR_CP
networks:
  - id: bus:chassis
    name: ChassisCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:esc, ecu:adas]
  - id: bus:powertrain
    name: PowertrainCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:vcu]
  - id: bus:body
    name: BodyCAN
    bus_type: CAN
    bitrate_bps: 500000
    nodes: [ecu:gw, ecu:bcm]
""",
        encoding="utf-8",
    )
    (root / "deployment" / "d.yaml").write_text(
        """software_allocations:
  - id: alloc:esc
    component_ref: comp:esc_spd
    ecu_ref: ecu:esc
  - id: alloc:adas
    component_ref: comp:adas_spd
    ecu_ref: ecu:adas
  - id: alloc:vcu
    component_ref: comp:vcu_spd
    ecu_ref: ecu:vcu
  - id: alloc:bcm
    component_ref: comp:bcm_spd
    ecu_ref: ecu:bcm
communication_bindings:
  - id: bind:chassis_spd
    frame_binding:
      frame_ref: frm:chassis_spd
      bus_ref: bus:chassis
      tx_ecu_ref: ecu:esc
      rx_ecu_refs: [ecu:gw, ecu:adas]
""",
        encoding="utf-8",
    )

    session = ProjectSession(root)
    # NET07-AC1: Suggest 2 routes (Powertrain + Body) + target bindings in one batch
    sug = _rpc(
        session,
        "routing.suggestPaths",
        signal_id="sig:veh_speed",
        target_bus_ids=["bus:powertrain", "bus:body"],
        apply=True,
    )
    assert sug["applied"] is True
    assert len(sug["suggestions"]) == 2
    assert {s["target_bus_ref"] for s in sug["suggestions"]} == {"bus:powertrain", "bus:body"}
    assert all(s["binding_id"] for s in sug["suggestions"])

    # NET07-AC3: Disconnecting Gateway keeps DirectSpeedFeedback independently queryable
    outage = _rpc(session, "routing.queryWithoutGateway", gateway_ecu_id="ecu:gw")
    direct_ids = {c["chain_id"] for c in outage["direct_unaffected"]}
    gw_ids = {c["chain_id"] for c in outage["gateway_dependent"]}
    assert "fc:direct_speed" in direct_ids
    assert "fc:gw_body_speed" in gw_ids

    # NET07-AC2: Inject routing loop (body -> chassis) -> DRC-NET-008 catches loop
    _rpc(
        session,
        "entity.create",
        kind="signal_routings",
        file="deployment/signal_routings.yaml",
        data={
            "id": "route:loop_back",
            "gateway_ecu_ref": "ecu:gw",
            "source_bus_ref": "bus:body",
            "target_bus_ref": "bus:chassis",
            "signal_ref": "sig:veh_speed",
        },
    )
    assert any(
        i["code"] == "DRC-NET-008" and "loop" in i["message"].lower()
        for i in session.state()["issues"]
    )


def test_hw01_hw02_power_derating_continuity_io_constraints_and_physical_endpoint(
    tmp_path: Path,
) -> None:
    """HW01-AC1/AC3/AC4 & HW02-AC1..AC3: 216W, drill-down, unverified continuity, IO electrical."""
    root = initialize_project(tmp_path / "hw", name="HWTest", schema_version="1.3")
    (root / "functional" / "f.yaml").write_text(
        """logical_components:
  - id: comp:lamp
    name: LampCtrl
    inputs:
      - name: rain_ai
        interface_ref: sig:rain
        hardware_io: AI
    outputs:
      - name: headlamp_pwm
        interface_ref: sig:lamp_drive
        hardware_io: PWM
      - name: orphan_sw_sig
        interface_ref: sig:truly_orphan
""",
        encoding="utf-8",
    )
    (root / "interfaces" / "i.yaml").write_text(
        """signals:
  - id: sig:rain
    name: Rain
    datatype: uint16
    bit_length: 16
  - id: sig:lamp_drive
    name: LampDrive
    datatype: uint8
    bit_length: 8
  - id: sig:truly_orphan
    name: TrulyOrphan
    datatype: uint8
    bit_length: 8
""",
        encoding="utf-8",
    )
    (root / "topology" / "t.yaml").write_text(
        """power_domains:
  - id: pwr:main
    name: Main12V
    supply_voltage_v: 12
    channels:
      - id: pwr:ch_a
        name: FuseA
        rated_current_a: 20
        derating_factor: 0.9
  - id: pwr:reserve
    name: Reserve12V
    supply_voltage_v: 12
    channels:
      - id: pwr:ch_r
        name: ReserveA
        rated_current_a: 20
        derating_factor: 0.9
ecus:
  - id: ecu:bcm
    name: BCM
    ecu_type: ZONAL
    asil_capability: ASIL_B
    os_platform: AUTOSAR_CP
    power_in:
      source_ref: pwr:ch_a
      max_current_a: 20
      nominal_voltage_v: 12
    power_in_redundant:
      source_ref: pwr:ch_r
      max_current_a: 20
      nominal_voltage_v: 12
    power_redundant: true
    power_consumption:
      mode_breakdowns:
        typical: {control_w: 20, actuation_w: 100}
        peak: {control_w: 40, actuation_w: 200}
        sleep: {control_w: 0.1, actuation_w: 0}
    hardware_channels:
      - name: ai_rain
        channel_type: AI
        voltage_min_v: 0
        voltage_max_v: 5
        resolution_bits: 12
      - name: pwm_lamp
        channel_type: PWM
        voltage_min_v: 9
        voltage_max_v: 16
        pwm_freq_min_hz: 100
        pwm_freq_max_hz: 500
        max_drive_current_ma: 300
        default_safe_state: LOW
""",
        encoding="utf-8",
    )
    (root / "deployment" / "d.yaml").write_text(
        """software_allocations:
  - id: alloc:sw_lamp
    component_ref: comp:lamp
    ecu_ref: ecu:bcm
io_allocations:
  - id: alloc:io_rain
    port_ref: comp:lamp.in.rain_ai
    ecu_ref: ecu:bcm
    channel: ai_rain
    channel_type: AI
    expected_voltage_min_v: 0
    expected_voltage_max_v: 5
  - id: alloc:io_lamp
    port_ref: comp:lamp.out.headlamp_pwm
    ecu_ref: ecu:bcm
    channel: pwm_lamp
    channel_type: PWM
    expected_voltage_min_v: 10
    expected_voltage_max_v: 14
    expected_pwm_freq_hz: 200
    required_drive_current_ma: 200
    physical_endpoint: Headlamp LED Driver
""",
        encoding="utf-8",
    )

    graph, _ = build_graph(load_project(root))
    res = build_resource_report(graph)

    # HW01-AC1: 12 V * 20 A * 0.9 = 216 W
    ch_tree = res["power"]["distribution_tree"][0]["channels"][0]
    assert ch_tree["derated_capacity_w"] == pytest.approx(216.0)

    # HW01-AC3: Peak 240 W > 216 W -> overloaded with drill-down + control/actuation split
    peak_normal = res["power"]["modes"]["peak"]["normal"]
    assert "ecu:bcm" in peak_normal["overloaded"]
    ch_res = next(r for r in peak_normal["resources"] if r["id"] == "pwr:ch_a")
    assert ch_res["capacity_w"] == pytest.approx(216.0)
    assert ch_res["control_w"] == pytest.approx(40.0)
    assert ch_res["actuation_w"] == pytest.approx(200.0)
    assert peak_normal["contributors"]["channel:pwr:ch_a"][0]["ecu_ref"] == "ecu:bcm"

    # HW01-AC4: Missing switchover_time_ms & backup_runtime_min -> continuity_status == "unverified"
    assert res["power"]["continuity_status"] == "unverified"
    assert res["power"]["continuity"][0]["continuity_status"] == "unverified"
    assert set(res["power"]["continuity"][0]["missing_fields"]) == {
        "switchover_time_ms",
        "backup_runtime_min",
    }

    # HW02-AC3: Valid physical output endpoint exempts sig:lamp_drive from DRC-NET-003,
    # while genuinely orphan sig:truly_orphan is STILL flagged!
    findings = create_default_engine(graph.config, plugins=False).run(graph)
    net003_ids = {f.entity_id for f in findings if f.rule_id == "DRC-NET-003"}
    assert "sig:lamp_drive" not in net003_ids
    assert "sig:truly_orphan" in net003_ids

    # HW02-AC2: Electrical mismatch (current > 300 mA, PWM > 500 Hz, voltage > 5 V) rejected
    dpath = root / "deployment" / "d.yaml"
    dpath.write_text(
        dpath.read_text(encoding="utf-8")
        .replace("expected_voltage_max_v: 5", "expected_voltage_max_v: 12")
        .replace("expected_pwm_freq_hz: 200", "expected_pwm_freq_hz: 2000")
        .replace("required_drive_current_ma: 200", "required_drive_current_ma: 800"),
        encoding="utf-8",
    )
    g_bad, _ = build_graph(load_project(root))
    bad_codes = {
        f.rule_id for f in create_default_engine(g_bad.config, plugins=False).run(g_bad)
    }
    assert "IO-VOLTAGE-RANGE" in bad_codes
    assert "IO-PWM-FREQ" in bad_codes
    assert "IO-DRIVE-CURRENT" in bad_codes


def test_val05_immutable_release_unregistered_files_and_baseline_diff(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL05-AC1..AC4: Isolated releases, unregistered file scan, metadata & baseline diff."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(
        tmp_path / "relproj",
        name="ReleaseProj",
        architecture="distributed",
        zones=2,
        network="CAN_FD",
        schema_version="1.3",
    )
    (root / "requirements" / "r.yaml").write_text(
        "requirements:\n  - id: req:r1\n    title: Req 1\n", encoding="utf-8"
    )
    (root / "functional" / "f.yaml").write_text(
        """functions:
  - id: fn:f1
    name: Fn1
    req_refs: [req:r1]
    component_refs: [comp:c1]
logical_components:
  - id: comp:c1
    name: Comp1
    req_refs: [req:r1]
""",
        encoding="utf-8",
    )
    (root / "deployment" / "d.yaml").write_text(
        "software_allocations:\n"
        "  - id: alloc:a1\n"
        "    component_ref: comp:c1\n"
        "    ecu_ref: ecu:ecu_1\n",
        encoding="utf-8",
    )

    releases_root = tmp_path / "releases"
    releases_root.mkdir()
    session = ProjectSession(root)
    rel_a = release(session, {"version": session.version, "out": str(releases_root)})
    dir_a = Path(rel_a["path"])
    snap_a_manifest = (dir_a / "default" / "manifest.sha256").read_text(encoding="utf-8")

    # Verify release_metadata.json and verification_boundaries (VAL05-AC4)
    verify_ok = verify_variant(dir_a, "default")
    assert verify_ok["status"] == "passed"
    assert verify_ok["unregistered_files"] == []
    assert "file_integrity" in verify_ok["verification_boundaries"]
    assert "authenticity" in verify_ok["verification_boundaries"]
    assert "engineering_validation" in verify_ok["verification_boundaries"]
    meta = json.loads((dir_a / "default" / "release_metadata.json").read_text(encoding="utf-8"))
    assert meta["schema_version"] == "1.3"
    assert meta["managed_file_count"] == verify_ok["managed_file_count"]

    # Second release writes to a new isolated directory and never modifies dir_a (VAL05-AC1)
    _rpc(
        session,
        "entity.create",
        kind="requirements",
        file="requirements/r.yaml",
        data={"id": "req:r2", "title": "Req 2"},
    )
    fn_row = _rpc(session, "entity.get", id="fn:f1")
    fn_row["data"]["req_refs"] = ["req:r1", "req:r2"]
    _rpc(session, "entity.update", **fn_row)
    _rpc(session, "project.save")
    rel_b = release(
        session,
        {"version": session.version, "out": str(releases_root), "parent_baseline": dir_a.name},
    )
    dir_b = Path(rel_b["path"])
    assert dir_b != dir_a
    assert (dir_a / "default" / "manifest.sha256").read_text(encoding="utf-8") == snap_a_manifest

    # Compare baselines by stable ID via Python API & CLI (VAL05)
    diff_obj = compare_baselines(dir_a, dir_b, variant="default")
    assert any(item["id"] == "req:r2" for item in diff_obj["objects"]["added"])
    md = render_baseline_diff_markdown(diff_obj)
    assert "Immutable Baseline Comparison Report" in md
    cli_res = runner.invoke(
        app, ["compare-baselines", str(dir_a), str(dir_b), "--variant", "default", "--json"]
    )
    assert cli_res.exit_code == 0, cli_res.output
    assert json.loads(cli_res.stdout)["objects"]["summary"]["added"] >= 1

    # VAL05-AC3: Drop an unregistered file into an isolated copy -> flagged separately
    copy_b = shutil.copytree(dir_b, tmp_path / "copy_b")
    (copy_b / "default" / "extra_untracked.txt").write_text("rogue\n", encoding="utf-8")
    ver_extra = verify_variant(copy_b, "default")
    assert ver_extra["status"] == "failed"
    assert ver_extra["unregistered_files"] == ["extra_untracked.txt"]
    assert all(f["status"] == "passed" for f in ver_extra["files"])


def test_reg009_reg010_on_ee_arch_example1_copy() -> None:
    """REG-009 & REG-010 on ee-arch-example1 B2: direct MotionCANFD & 15 unsupplied nodes."""
    src = _ee_b2_source()
    if src is None:
        pytest.skip("ee-arch-example1 reference repository not mounted")
    loaded = load_project(src)
    assert loaded.errors == []
    sliced = slice_project_variant(loaded, "default")
    graph, diags = build_graph(sliced)
    assert diags == []

    # REG-009: Gateway offline keeps B2 direct MotionCANFD chains independently queryable
    from arction.editor.routing_ops import query_without_gateway

    outage = query_without_gateway(graph, "ecu:central_computer_1")
    direct_ids = {c["chain_id"] for c in outage["direct_unaffected"]}
    assert "fc:directbrakerequest" in direct_ids
    assert "fc:directsteerinhibit" in direct_ids
    assert "fc:cruisetorquerequest" in direct_ids
    assert "fc:directspeedfeedback" in direct_ids

    # REG-010 & HW01-AC2: Primary 12V supply loss enumerates the 15 non-backed-up onboard nodes
    res = build_resource_report(graph)
    peak_failures = res["power"]["modes"]["peak"]["failures"]
    primary_loss = next(
        (s for s in peak_failures if s["failed"] == ("source", "pwr:auxiliary12v")), None
    )
    assert primary_loss is not None
    assert len(primary_loss["unsupplied"]) == 15
    # Reserve12V channels compute exact 216 W derated capacity (HW01-AC1)
    reserve_dom = next(
        d for d in res["power"]["distribution_tree"] if d["name"] == "Reserve12V"
    )
    assert all(ch["derated_capacity_w"] == pytest.approx(216.0) for ch in reserve_dom["channels"])
    # Dual feeds lack switchover/backup runtime -> continuity_status == "unverified" (HW01-AC4)
    assert res["power"]["continuity_status"] == "unverified"
