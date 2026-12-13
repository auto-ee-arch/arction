"""Stage 2 tests: ISO 11898-1 CAN/CAN-FD RTA, WCRT chain latency, and jitter fallback."""

from __future__ import annotations

from pathlib import Path

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from arction.analysis.latency import (
    analyze_bus_rta,
    analyze_chain_latency,
    analyze_latency,
    compute_frame_tx_time_ms,
    render_latency_markdown,
)
from arction.core.graph import build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.drc.base import Severity
from arction.drc.safety import LatencyBudgetRule
from arction.schema.common import ASIL
from arction.schema.deployment import CommunicationBinding, FrameBinding, SoftwareAllocation
from arction.schema.functional import FunctionalChain, FunctionalChainStep, LogicalComponent, Port
from arction.schema.interfaces import Frame, FrameSignalMapping, Signal
from arction.schema.project import AnalysisSettings, ArctionConfig
from arction.schema.topology import ECU, NetworkBus


def test_classical_can_tx_time_hand_computed() -> None:
    bus = NetworkBus(id="bus:c", name="CAN500", bus_type="CAN", bitrate_kbps=500)
    # Std 11-bit ID, 8 bytes: 47 + 64 + floor((34+64-1)/4) = 111 + 24 = 135 bits @ 2us = 0.27ms
    frm_std = Frame(id="frm:c.std", bus_type="CAN", can_id=0x100, dlc=8, cycle_time_ms=10.0)
    c_best, c_worst = compute_frame_tx_time_ms(frm_std, bus)
    assert c_best == pytest.approx(111 / 500.0)
    assert c_worst == pytest.approx(135 / 500.0)

    # Ext 29-bit ID, 8 bytes: 67 + 64 + floor((54+64-1)/4) = 131 + 29 = 160 bits @ 2us = 0.32ms
    frm_ext = Frame(
        id="frm:c.ext", bus_type="CAN", can_id=0x18FF0001, is_extended=True, dlc=8, cycle_time_ms=10
    )
    c_best_e, c_worst_e = compute_frame_tx_time_ms(frm_ext, bus)
    assert c_best_e == pytest.approx(131 / 500.0)
    assert c_worst_e == pytest.approx(160 / 500.0)


def test_can_fd_iso_11898_1_tx_time_with_brs_and_crc_split() -> None:
    bus = NetworkBus(
        id="bus:fd", name="CANFD", bus_type="CAN_FD", bitrate_kbps=500, data_bitrate_kbps=2000
    )
    # DLC=16 (<=16 -> 27-bit CRC field w/ 6 fixed stuff bits), std ID:
    # Arb: (30 + floor(15/4)) = 33 bits @ 1/500 ms = 0.066 ms
    # Data: 5 + 128 = 133 bits; dyn_stuff = 133//4 = 33; CRC = 27 -> 193 bits @ 1/2000 ms = 0.0965ms
    frm_16 = Frame(
        id="frm:fd.m16", bus_type="CAN_FD", is_fd=True, can_id=0x200, dlc=16, cycle_time_ms=20.0
    )
    c_best_16, c_worst_16 = compute_frame_tx_time_ms(frm_16, bus)
    assert c_best_16 == pytest.approx(30 / 500.0 + (133 + 27) / 2000.0)
    assert c_worst_16 == pytest.approx(33 / 500.0 + (133 + 33 + 27) / 2000.0)

    # DLC=64 (>16 -> 32-bit CRC field w/ 7 fixed stuff bits), ext ID:
    # Arb: (49 + floor(34/4)) = 57 bits @ 1/500 ms = 0.114 ms
    # Data: 5 + 512 = 517 bits; dyn_stuff = 517//4 = 129; CRC = 32 -> 678 bits @ 1/2000 ms = 0.339ms
    frm_64 = Frame(
        id="frm:fd.m64",
        bus_type="CAN_FD",
        is_fd=True,
        is_extended=True,
        can_id=0x18000010,
        dlc=64,
        cycle_time_ms=20.0,
    )
    c_best_64, c_worst_64 = compute_frame_tx_time_ms(frm_64, bus)
    assert c_best_64 == pytest.approx(49 / 500.0 + (517 + 32) / 2000.0)
    assert c_worst_64 == pytest.approx(57 / 500.0 + (517 + 129 + 32) / 2000.0)


def _make_bus_graph(
    tmp_path: Path,
    frames: list[Frame],
    *,
    bitrate_kbps: int = 500,
) -> tuple[NetworkBus, object]:
    ecu1 = ECU(
        id="ecu:tx", name="Tx", ecu_type="ZONAL", asil_capability=ASIL.QM, os_platform="AUTOSAR_CP"
    )
    ecu2 = ECU(
        id="ecu:rx", name="Rx", ecu_type="ZONAL", asil_capability=ASIL.QM, os_platform="AUTOSAR_CP"
    )
    bus = NetworkBus(
        id="bus:can0",
        name="CAN0",
        bus_type="CAN",
        bitrate_kbps=bitrate_kbps,
        nodes=["ecu:tx", "ecu:rx"],
    )
    bindings = [
        CommunicationBinding(
            id=f"bind:{frm.id.removeprefix('frm:')}",
            frame_binding=FrameBinding(
                frame_ref=frm.id, bus_ref=bus.id, tx_ecu_ref="ecu:tx", rx_ecu_refs=["ecu:rx"]
            ),
        )
        for frm in frames
    ]
    g, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="RtaTest"),
            frames=frames,
            ecus=[ecu1, ecu2],
            networks=[bus],
            communication_bindings=bindings,
        )
    )
    assert diags == []
    return bus, g


def test_davis_2007_rta_worked_example_and_overload(tmp_path: Path) -> None:
    # 3 standard 8-byte CAN frames @ 500 kbps (each C_m = 0.27 ms)
    f1 = Frame(id="frm:can0.hi", bus_type="CAN", can_id=0x100, dlc=8, cycle_time_ms=1.0)
    f2 = Frame(id="frm:can0.mid", bus_type="CAN", can_id=0x200, dlc=8, cycle_time_ms=2.0)
    f3 = Frame(id="frm:can0.lo", bus_type="CAN", can_id=0x300, dlc=8, cycle_time_ms=5.0)
    bus, graph = _make_bus_graph(tmp_path, [f3, f1, f2])  # deliberately unsorted input
    res = analyze_bus_rta(graph, bus)  # type: ignore[arg-type]
    assert res.all_schedulable
    by_id = {fr.frame_id: fr for fr in res.frames}
    # Highest priority: B=0.27, no hp interference -> R = 0.27 + 0.27 = 0.54 ms
    assert by_id["frm:can0.hi"].wcrt_ms == pytest.approx(0.54, abs=1e-5)
    # Mid: B=0.27, hp={f1(T=1,C=0.27)}: w=0.27 -> ceil((0.27+0.002)/1)*0.27=0.27 -> w=0.54
    # next: ceil((0.54+0.002)/1)*0.27 = 0.27 -> converged at w=0.54, R=0.81 ms
    assert by_id["frm:can0.mid"].wcrt_ms == pytest.approx(0.81, abs=1e-5)
    # Low priority: B=0, hp={f1, f2}: w0=0 -> w1=0.54 -> w2=0.54 -> R=0.81 ms
    assert by_id["frm:can0.lo"].wcrt_ms == pytest.approx(0.81, abs=1e-5)

    # Overload test: utilization >= 100% -> unschedulable (wcrt_ms is None)
    ov1 = Frame(id="frm:can0.ov1", bus_type="CAN", can_id=0x101, dlc=8, cycle_time_ms=0.5)
    ov2 = Frame(id="frm:can0.ov2", bus_type="CAN", can_id=0x102, dlc=8, cycle_time_ms=0.5)
    bus_ov, graph_ov = _make_bus_graph(tmp_path, [ov1, ov2])
    res_ov = analyze_bus_rta(graph_ov, bus_ov)  # type: ignore[arg-type]
    assert not res_ov.all_schedulable
    assert any(fr.wcrt_ms is None and not fr.schedulable for fr in res_ov.frames)


@settings(max_examples=25)
@given(
    hp_period=st.floats(min_value=2.0, max_value=50.0, allow_nan=False, allow_infinity=False),
    extra_hp_dlc=st.integers(min_value=1, max_value=8),
)
def test_rta_monotonic_in_higher_priority_load(
    hp_period: float, extra_hp_dlc: int
) -> None:
    """Adding a higher-priority frame must never reduce a lower-priority frame's WCRT."""
    base_dir = Path("/tmp/arction_hyp_rta")
    f_hp = Frame(id="frm:can0.hp", bus_type="CAN", can_id=0x100, dlc=4, cycle_time_ms=hp_period)
    f_lo = Frame(id="frm:can0.lo", bus_type="CAN", can_id=0x400, dlc=8, cycle_time_ms=100.0)
    f_extra = Frame(
        id="frm:can0.hp2",
        bus_type="CAN",
        can_id=0x150,
        dlc=extra_hp_dlc,
        cycle_time_ms=hp_period,
    )
    bus1, g1 = _make_bus_graph(base_dir, [f_hp, f_lo])
    bus2, g2 = _make_bus_graph(base_dir, [f_hp, f_extra, f_lo])
    r1 = {fr.frame_id: fr for fr in analyze_bus_rta(g1, bus1).frames}["frm:can0.lo"]  # type: ignore[arg-type]
    r2 = {fr.frame_id: fr for fr in analyze_bus_rta(g2, bus2).frames}["frm:can0.lo"]  # type: ignore[arg-type]
    assert r1.wcrt_ms is not None and r2.wcrt_ms is not None
    assert r2.wcrt_ms >= r1.wcrt_ms - 1e-9


def test_default_wcet_fallback_avoids_spurious_jitter_and_emits_info(tmp_path: Path) -> None:
    sig = Signal(id="sig:a.x", name="X", datatype="uint8", bit_length=8)
    frm = Frame(
        id="frm:b.f1",
        bus_type="CAN",
        can_id=0x200,
        dlc=8,
        cycle_time_ms=20.0,
        signals=[FrameSignalMapping(signal_ref="sig:a.x", start_bit=0)],
    )
    c1 = LogicalComponent(
        id="comp:a.tx", name="Tx", period_ms=10.0, outputs=[Port(name="x", interface_ref="sig:a.x")]
    )  # no wcet_ms -> defaulted
    c2 = LogicalComponent(
        id="comp:a.rx", name="Rx", period_ms=10.0, inputs=[Port(name="x", interface_ref="sig:a.x")]
    )  # no wcet_ms -> defaulted
    chain = FunctionalChain(
        id="fc:a.ch",
        name="Ch",
        e2e_latency_budget_ms=100.0,
        steps=[
            FunctionalChainStep.model_validate(
                {"from": "comp:a.tx.out.x", "to": "comp:a.rx.in.x", "interface": "sig:a.x"}
            )
        ],
    )
    ecu1 = ECU(
        id="ecu:e1", name="E1", ecu_type="ZONAL", asil_capability=ASIL.QM, os_platform="AUTOSAR_CP"
    )
    ecu2 = ECU(
        id="ecu:e2", name="E2", ecu_type="ZONAL", asil_capability=ASIL.QM, os_platform="AUTOSAR_CP"
    )
    bus = NetworkBus(
        id="bus:b", name="B", bus_type="CAN", bitrate_kbps=500, nodes=["ecu:e1", "ecu:e2"]
    )
    g, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="FallbackTest"),
            logical_components=[c1, c2],
            functional_chains=[chain],
            signals=[sig],
            frames=[frm],
            ecus=[ecu1, ecu2],
            networks=[bus],
            software_allocations=[
                SoftwareAllocation(id="alloc:tx", component_ref="comp:a.tx", ecu_ref="ecu:e1"),
                SoftwareAllocation(id="alloc:rx", component_ref="comp:a.rx", ecu_ref="ecu:e2"),
            ],
            communication_bindings=[
                CommunicationBinding(
                    id="bind:f1",
                    frame_binding=FrameBinding(
                        frame_ref="frm:b.f1",
                        bus_ref="bus:b",
                        tx_ecu_ref="ecu:e1",
                        rx_ecu_refs=["ecu:e2"],
                    ),
                )
            ],
        )
    )
    assert diags == []
    res = analyze_chain_latency(g, chain)
    # WCRT = (10+10) + (20+0.27) + (10+10) = 60.27 ms
    assert res.wcrt_ms == pytest.approx(60.27, abs=0.01)
    # Best case keeps defaulted execution = 10 + 10 + c_best(0.222) = 20.222
    # So jitter = 10 + 10 + (20 + 0.27 - 0.222) = 40.048 ms (NO spurious +20ms double-count!)
    assert res.jitter_ms is not None
    assert res.jitter_ms == pytest.approx(40.048, abs=0.02)
    assert res.assumed_wcet_components == ["comp:a.rx", "comp:a.tx"]

    findings = LatencyBudgetRule().check(g)
    assert len(findings) == 1
    assert findings[0].severity == Severity.INFO

    # Legacy summation mode returns exact 10 + 20 + 10 = 40.0 ms
    g_sum = g
    g_sum.config = ArctionConfig(
        project_name="FallbackTest", analysis=AnalysisSettings(latency_model="summation")
    )
    res_sum = analyze_chain_latency(g_sum, chain)
    assert res_sum.wcrt_ms == pytest.approx(40.0)


def test_latency_report_markdown_on_poc(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    sliced = slice_project_variant(loaded, "flagship_ev")
    graph, diags = build_graph(sliced)
    assert diags == []
    report = analyze_latency(graph, variant="flagship_ev")
    assert all(c.within_budget for c in report.chains)
    assert all(b.all_schedulable for b in report.buses)
    md = render_latency_markdown(report)
    assert "fc:lighting.auto_headlight" in md
    assert "bus:front_can" in md
