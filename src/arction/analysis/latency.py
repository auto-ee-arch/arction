"""Deterministic WCRT latency analysis (ISO 11898-1 CAN/CAN-FD RTA + Davare E2E chains)."""

from __future__ import annotations

import heapq
import math
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel, Field

from arction.schema.common import parse_port_ref
from arction.schema.functional import FunctionalChain
from arction.schema.interfaces import Frame
from arction.schema.topology import NetworkBus

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph


class CanFrameRtaResult(BaseModel):
    """Per-frame CAN / CAN-FD / LIN response-time analysis result."""

    frame_id: str
    bus_id: str
    can_id: int
    is_extended: bool
    is_fd: bool
    dlc: int
    period_ms: float | None
    c_best_ms: float
    c_worst_ms: float
    blocking_ms: float
    wcrt_ms: float | None
    schedulable: bool
    reason: str = ""


class BusRtaResult(BaseModel):
    """Per-bus response-time analysis summary."""

    bus_id: str
    bus_name: str
    bus_type: str
    bitrate_kbps: int | float
    data_bitrate_kbps: int | float | None = None
    bitrate_bps: int | None = None
    data_bitrate_bps: int | None = None
    utilization: float
    all_schedulable: bool
    frames: list[CanFrameRtaResult] = Field(default_factory=list)


class HopLatency(BaseModel):
    """Single hop along a FunctionalChain critical path."""

    kind: Literal["component", "frame", "routing", "rpc"]
    entity_id: str
    label: str
    period_ms: float = 0.0
    response_ms: float = 0.0
    best_case_ms: float = 0.0
    latency_ms: float = 0.0
    assumed_wcet: bool = False
    unschedulable: bool = False


class ChainLatencyResult(BaseModel):
    """End-to-end latency & jitter analysis for a single FunctionalChain."""

    chain_id: str
    chain_name: str
    asil: str
    budget_ms: float
    model: Literal["wcrt", "summation"]
    wcrt_ms: float | None
    best_case_ms: float
    jitter_ms: float | None
    slack_ms: float | None
    within_budget: bool
    assumed_wcet_components: list[str] = Field(default_factory=list)
    unschedulable_frames: list[str] = Field(default_factory=list)
    critical_path: list[HopLatency] = Field(default_factory=list)


class LatencyAnalysisReport(BaseModel):
    """Full vehicle/variant latency analysis output (zero wall-clock timestamps)."""

    project_name: str
    variant: str | None = None
    latency_model: Literal["wcrt", "summation"]
    can_stuffing: Literal["iso_11898_1", "factor_1_2"]
    buses: list[BusRtaResult] = Field(default_factory=list)
    chains: list[ChainLatencyResult] = Field(default_factory=list)


def compute_frame_tx_time_ms(
    frame: Frame,
    bus: NetworkBus,
    *,
    can_stuffing: Literal["iso_11898_1", "factor_1_2"] = "iso_11898_1",
) -> tuple[float, float]:
    """Return `(c_best_ms, c_worst_ms)` for a CAN, CAN-FD, or LIN frame.

    CAN-FD follows ISO 11898-1:2015 with dual arbitration/data bit rates:
    - Arbitration phase (`N_arb = 30` std / `49` ext, including 1 BRS bit + CRCdel + ACK + EOF +
      IFS) at `bus.bitrate_kbps`, plus dynamic stuff bits `floor((N_arb_s - 1) / 4)` where
      `N_arb_s = 16` (std) / `35` (ext).
    - Data phase (`5 + 8 * s_m` ESI+DLC+payload) at `bus.data_bitrate_kbps or bus.bitrate_kbps`,
      plus dynamic stuff bits `floor((5 + 8 * s_m) / 4)` and ISO 11898-1 fixed-stuffed CRC field
      (`27` bits for `s_m <= 16` [17-bit CRC + 4-bit stuff count + 6 fixed stuff bits], `32` bits
      for `s_m > 16` [21-bit CRC + 4-bit stuff count + 7 fixed stuff bits]).
    """
    tau_arb = 1000.0 / float(bus.effective_bitrate_bps)

    if bus.bus_type == "LIN":
        base_bits = 44 + 10 * frame.dlc
        return (base_bits * tau_arb, base_bits * 1.4 * tau_arb)

    if bus.bus_type == "CAN_FD" and frame.is_fd:
        data_bps = float(bus.effective_data_bitrate_bps or bus.effective_bitrate_bps)
        tau_data = 1000.0 / data_bps
        s_m = frame.dlc
        n_arb = 49 if frame.is_extended else 30
        n_arb_stuffed = 35 if frame.is_extended else 16
        n_crc_fd = 27 if s_m <= 16 else 32
        data_base = 5 + 8 * s_m

        c_best = n_arb * tau_arb + (data_base + n_crc_fd) * tau_data
        if can_stuffing == "factor_1_2":
            c_worst = n_arb * 1.2 * tau_arb + (data_base + n_crc_fd) * 1.2 * tau_data
        else:
            arb_stuff = (n_arb_stuffed - 1) // 4
            data_dyn_stuff = data_base // 4
            c_worst = (n_arb + arb_stuff) * tau_arb + (
                data_base + data_dyn_stuff + n_crc_fd
            ) * tau_data
        return (c_best, c_worst)

    # Classical CAN (standard 11-bit or extended 29-bit)
    s_m = min(frame.dlc, 8)
    n_fix = 67 if frame.is_extended else 47
    g = 54 if frame.is_extended else 34
    base_bits = n_fix + 8 * s_m
    c_best = base_bits * tau_arb
    if can_stuffing == "factor_1_2":
        c_worst = base_bits * 1.2 * tau_arb
    else:
        stuff_bits = (g + 8 * s_m - 1) // 4
        c_worst = (base_bits + stuff_bits) * tau_arb
    return (c_best, c_worst)


def _can_priority_key(frame: Frame) -> tuple[int, int, int, str]:
    """Arbitration priority key per ISO 11898-1 (lower tuple wins arbitration)."""
    if frame.is_extended:
        base_11 = frame.can_id >> 18
        ext_18 = frame.can_id & 0x3FFFF
        return (base_11, 1, ext_18, frame.id)
    return (frame.can_id, 0, 0, frame.id)


def _effective_frame_period(frame: Frame) -> float | None:
    """Return worst-case minimum inter-arrival period (ms) for CAN RTA interference.

    For event-triggered frames (or frames declaring both cycle_time_ms and min_debounce_ms),
    prefer the tighter bound so worst-case burst interference is never underestimated.
    """
    cyc = (
        frame.cycle_time_ms
        if (frame.cycle_time_ms is not None and frame.cycle_time_ms > 0.0)
        else None
    )
    deb = (
        frame.min_debounce_ms
        if (frame.min_debounce_ms is not None and frame.min_debounce_ms > 0.0)
        else None
    )
    if frame.send_type == "event":
        if deb is not None and cyc is not None:
            return min(deb, cyc)
        return deb if deb is not None else cyc
    if cyc is not None and deb is not None:
        return min(cyc, deb)
    return cyc if cyc is not None else deb


def analyze_bus_rta(
    graph: ArchitectureGraph,
    bus: NetworkBus,
    *,
    can_stuffing: Literal["iso_11898_1", "factor_1_2"] | None = None,
) -> BusRtaResult:
    """Run Davis et al. (2007) fixed-priority CAN/CAN-FD response-time analysis on `bus`."""
    stuffing = can_stuffing or graph.config.analysis.can_stuffing
    bindings = graph.frame_bindings_by_bus.get(bus.id, [])
    seen_fids: set[str] = set()
    bus_frames: list[Frame] = []
    for bind in bindings:
        if bind.frame_binding is None:
            continue
        fid = bind.frame_binding.frame_ref
        if fid in seen_fids or fid not in graph.frames:
            continue
        seen_fids.add(fid)
        bus_frames.append(graph.frames[fid])

    bus_frames.sort(key=_can_priority_key)
    tau_arb = 1000.0 / float(bus.effective_bitrate_bps)

    tx_times: dict[str, tuple[float, float]] = {
        frm.id: compute_frame_tx_time_ms(frm, bus, can_stuffing=stuffing) for frm in bus_frames
    }
    periods: dict[str, float | None] = {frm.id: _effective_frame_period(frm) for frm in bus_frames}

    total_util = 0.0
    for frm in bus_frames:
        t_m = periods[frm.id]
        if t_m is not None:
            total_util += tx_times[frm.id][1] / t_m

    results: list[CanFrameRtaResult] = []
    all_sched = True

    for idx, frm in enumerate(bus_frames):
        c_best, c_worst = tx_times[frm.id]
        t_m = periods[frm.id]

        # Lower-priority frames can cause at most one non-preemptive blocking frame
        lp_frames = bus_frames[idx + 1 :]
        b_m = max((tx_times[lp.id][1] for lp in lp_frames), default=0.0)
        hp_frames = bus_frames[:idx]

        if bus.bus_type == "LIN":
            # LIN uses deterministic schedule table; worst-case wait <= period + C_m
            wcrt = c_worst
            sched = t_m is None or wcrt <= t_m
            if not sched:
                all_sched = False
            results.append(
                CanFrameRtaResult(
                    frame_id=frm.id,
                    bus_id=bus.id,
                    can_id=frm.can_id,
                    is_extended=frm.is_extended,
                    is_fd=frm.is_fd,
                    dlc=frm.dlc,
                    period_ms=t_m,
                    c_best_ms=round(c_best, 6),
                    c_worst_ms=round(c_worst, 6),
                    blocking_ms=0.0,
                    wcrt_ms=round(wcrt, 6),
                    schedulable=sched,
                )
            )
            continue

        if t_m is None:
            # Event-only frame without min_debounce_ms: cannot bound recurrence
            all_sched = False
            results.append(
                CanFrameRtaResult(
                    frame_id=frm.id,
                    bus_id=bus.id,
                    can_id=frm.can_id,
                    is_extended=frm.is_extended,
                    is_fd=frm.is_fd,
                    dlc=frm.dlc,
                    period_ms=None,
                    c_best_ms=round(c_best, 6),
                    c_worst_ms=round(c_worst, 6),
                    blocking_ms=round(b_m, 6),
                    wcrt_ms=None,
                    schedulable=False,
                    reason="Missing cycle_time_ms / min_debounce_ms",
                )
            )
            continue

        # Check hp + self utilization; if >= 1.0 or any hp lacks period -> unschedulable
        hp_missing = [hp.id for hp in hp_frames if periods[hp.id] is None]
        if hp_missing:
            all_sched = False
            results.append(
                CanFrameRtaResult(
                    frame_id=frm.id,
                    bus_id=bus.id,
                    can_id=frm.can_id,
                    is_extended=frm.is_extended,
                    is_fd=frm.is_fd,
                    dlc=frm.dlc,
                    period_ms=t_m,
                    c_best_ms=round(c_best, 6),
                    c_worst_ms=round(c_worst, 6),
                    blocking_ms=round(b_m, 6),
                    wcrt_ms=None,
                    schedulable=False,
                    reason=f"Higher-priority frame(s) lack period: {', '.join(hp_missing)}",
                )
            )
            continue

        sub_util = (c_worst / t_m) + sum(
            tx_times[hp.id][1] / float(periods[hp.id] or 1.0) for hp in hp_frames
        )
        if sub_util >= 1.0:
            all_sched = False
            results.append(
                CanFrameRtaResult(
                    frame_id=frm.id,
                    bus_id=bus.id,
                    can_id=frm.can_id,
                    is_extended=frm.is_extended,
                    is_fd=frm.is_fd,
                    dlc=frm.dlc,
                    period_ms=t_m,
                    c_best_ms=round(c_best, 6),
                    c_worst_ms=round(c_worst, 6),
                    blocking_ms=round(b_m, 6),
                    wcrt_ms=None,
                    schedulable=False,
                    reason=f"Priority-level utilization {sub_util * 100:.1f}% >= 100%",
                )
            )
            continue

        # Davis et al. (2007) exact busy-period CAN/CAN-FD response-time analysis:
        # 1. Compute length t_m of the longest level-m busy period over hep(m) = hp(m) U {m}.
        hep_frames = [*hp_frames, frm]
        max_busy_bound = max(t_m * 100.0, 100_000.0)
        t_busy = b_m + c_worst
        busy_converged = False
        for _ in range(1000):
            t_next = b_m + sum(
                math.ceil(t_busy / float((f.id and periods[f.id]) or 1.0)) * tx_times[f.id][1]
                for f in hep_frames
            )
            if abs(t_next - t_busy) <= 1e-12:
                t_busy = t_next
                busy_converged = True
                break
            t_busy = t_next
            if t_busy > max_busy_bound:
                break

        max_q_instances = 10_000
        q_count = max(1, math.ceil(t_busy / t_m)) if busy_converged else 0
        if not busy_converged or q_count > max_q_instances:
            all_sched = False
            reason = (
                "Level-m busy period did not converge"
                if not busy_converged
                else f"Busy period spans {q_count} instances (> {max_q_instances} limit)"
            )
            results.append(
                CanFrameRtaResult(
                    frame_id=frm.id,
                    bus_id=bus.id,
                    can_id=frm.can_id,
                    is_extended=frm.is_extended,
                    is_fd=frm.is_fd,
                    dlc=frm.dlc,
                    period_ms=t_m,
                    c_best_ms=round(c_best, 6),
                    c_worst_ms=round(c_worst, 6),
                    blocking_ms=round(b_m, 6),
                    wcrt_ms=None,
                    schedulable=False,
                    reason=reason,
                )
            )
            continue

        # 2. Evaluate worst-case queuing delay w_m(q) for every instance q in [0, Q_m - 1]
        max_w_bound = max(t_busy * 2.0, t_m * 10.0, 10_000.0)
        converged = True
        r_m_max = 0.0
        for q in range(q_count):
            w = b_m + q * c_worst
            q_converged = False
            for _ in range(500):
                interference = 0.0
                for hp in hp_frames:
                    hp_t = float(periods[hp.id] or 1.0)
                    hp_c = tx_times[hp.id][1]
                    interference += math.ceil((w + tau_arb) / hp_t) * hp_c
                w_next = b_m + q * c_worst + interference
                if abs(w_next - w) <= 1e-12:
                    w = w_next
                    q_converged = True
                    break
                w = w_next
                if w > max_w_bound:
                    break
            if not q_converged:
                converged = False
                break
            r_q = w - q * t_m + c_worst
            if r_q > r_m_max:
                r_m_max = r_q

        if not converged:
            all_sched = False
            results.append(
                CanFrameRtaResult(
                    frame_id=frm.id,
                    bus_id=bus.id,
                    can_id=frm.can_id,
                    is_extended=frm.is_extended,
                    is_fd=frm.is_fd,
                    dlc=frm.dlc,
                    period_ms=t_m,
                    c_best_ms=round(c_best, 6),
                    c_worst_ms=round(c_worst, 6),
                    blocking_ms=round(b_m, 6),
                    wcrt_ms=None,
                    schedulable=False,
                    reason="RTA recurrence did not converge",
                )
            )
        else:
            r_m = r_m_max
            sched = r_m <= t_m
            if not sched:
                all_sched = False
            results.append(
                CanFrameRtaResult(
                    frame_id=frm.id,
                    bus_id=bus.id,
                    can_id=frm.can_id,
                    is_extended=frm.is_extended,
                    is_fd=frm.is_fd,
                    dlc=frm.dlc,
                    period_ms=t_m,
                    c_best_ms=round(c_best, 6),
                    c_worst_ms=round(c_worst, 6),
                    blocking_ms=round(b_m, 6),
                    wcrt_ms=round(r_m, 6),
                    schedulable=sched,
                    reason="" if sched else f"WCRT {r_m:.3f}ms exceeds period {t_m:g}ms",
                )
            )

    return BusRtaResult(
        bus_id=bus.id,
        bus_name=bus.name,
        bus_type=bus.bus_type,
        bitrate_kbps=bus.effective_bitrate_kbps,
        data_bitrate_kbps=bus.effective_data_bitrate_kbps,
        bitrate_bps=bus.effective_bitrate_bps,
        data_bitrate_bps=bus.effective_data_bitrate_bps,
        utilization=round(total_util, 6),
        all_schedulable=all_sched,
        frames=results,
    )


def analyze_chain_latency(
    graph: ArchitectureGraph,
    chain: FunctionalChain,
    *,
    frames_by_sig: dict[str, list[str]] | None = None,
    frame_rta: dict[str, CanFrameRtaResult] | None = None,
    latency_model: Literal["wcrt", "summation"] | None = None,
) -> ChainLatencyResult:
    """Compute worst-case E2E latency and jitter along a FunctionalChain critical DAG path."""
    model = latency_model or graph.config.analysis.latency_model
    if frames_by_sig is None:
        frames_by_sig = {}
        for frm in graph.sorted_values(graph.frames):
            for m in frm.signals:
                frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)

    if frame_rta is None:
        frame_rta = {}
        for bus in graph.sorted_values(graph.buses):
            if bus.bus_type in {"CAN", "CAN_FD", "LIN"}:
                bus_res = analyze_bus_rta(graph, bus)
                for fr in bus_res.frames:
                    frame_rta[fr.frame_id] = fr

    # Evaluate each chain step's transport cost (worst & best case)
    step_costs: list[tuple[str, str, float, float, list[HopLatency]]] = []
    seen_step_routes: set[tuple[str, str, str]] = set()

    for step in chain.steps:
        src_comp, _, _ = parse_port_ref(step.from_port)
        dst_comp, _, _ = parse_port_ref(step.to_port)
        src_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(src_comp, [])}
        dst_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(dst_comp, [])}
        is_intra_ecu = bool(src_ecus and dst_ecus and (src_ecus & dst_ecus))

        step_worst = 0.0
        step_best = 0.0
        hops: list[HopLatency] = []

        if not is_intra_ecu and step.interface.startswith("sig:"):
            candidate_fids = frames_by_sig.get(step.interface, [])
            relevant_fids: list[str] = []
            for fid in candidate_fids:
                bindings = graph.frame_bindings_by_frame.get(fid, [])
                if not bindings or not src_ecus or not dst_ecus:
                    relevant_fids.append(fid)
                    continue
                for b in bindings:
                    fb = b.frame_binding
                    if fb is not None and (
                        fb.tx_ecu_ref in src_ecus or bool(dst_ecus & set(fb.rx_ecu_refs))
                    ):
                        relevant_fids.append(fid)
                        break

            fid_set = set(relevant_fids)
            # Group relevant frames by bus: multi-hop buses sum, redundant frames on one bus max
            frames_by_bus: dict[str, list[str]] = {}
            for fid in sorted(fid_set):
                bindings = graph.frame_bindings_by_frame.get(fid, [])
                bus_key = (
                    bindings[0].frame_binding.bus_ref
                    if bindings and bindings[0].frame_binding is not None
                    else f"__unbound__:{fid}"
                )
                frames_by_bus.setdefault(bus_key, []).append(fid)

            for _bus_key, bus_fids in sorted(frames_by_bus.items()):
                chosen_fid: str | None = None
                chosen_worst = -1.0
                chosen_hop: HopLatency | None = None

                for fid in bus_fids:
                    frm = graph.frames[fid]
                    t_f = _effective_frame_period(frm) or 0.0
                    rta = frame_rta.get(fid)

                    if model == "summation":
                        if t_f <= 0.0:
                            continue
                        hop = HopLatency(
                            kind="frame",
                            entity_id=fid,
                            label=f"frame({fid})",
                            period_ms=round(t_f, 3),
                            response_ms=0.0,
                            best_case_ms=0.0,
                            latency_ms=round(t_f, 3),
                        )
                        w_val = t_f
                    else:
                        if rta is not None:
                            if rta.wcrt_ms is None:
                                hop = HopLatency(
                                    kind="frame",
                                    entity_id=fid,
                                    label=f"frame({fid})",
                                    period_ms=round(t_f, 3),
                                    response_ms=math.inf,
                                    best_case_ms=round(rta.c_best_ms, 6),
                                    latency_ms=math.inf,
                                    unschedulable=True,
                                )
                                w_val = math.inf
                            else:
                                w_val = t_f + rta.wcrt_ms
                                hop = HopLatency(
                                    kind="frame",
                                    entity_id=fid,
                                    label=f"frame({fid})",
                                    period_ms=round(t_f, 3),
                                    response_ms=round(rta.wcrt_ms, 6),
                                    best_case_ms=round(rta.c_best_ms, 6),
                                    latency_ms=round(w_val, 6),
                                    unschedulable=not rta.schedulable,
                                )
                        elif t_f > 0.0:
                            hop = HopLatency(
                                kind="frame",
                                entity_id=fid,
                                label=f"frame({fid})",
                                period_ms=round(t_f, 3),
                                response_ms=0.0,
                                best_case_ms=0.0,
                                latency_ms=round(t_f, 3),
                            )
                            w_val = t_f
                        else:
                            continue

                    if w_val > chosen_worst:
                        chosen_worst = w_val
                        chosen_fid = fid
                        chosen_hop = hop

                if chosen_fid is not None and chosen_hop is not None:
                    step_worst += chosen_hop.latency_ms
                    step_best += chosen_hop.best_case_ms
                    hops.append(chosen_hop)

            # Matching gateway routing hops
            for route in graph.sorted_values(graph.routings):
                if (src_comp, dst_comp, route.id) in seen_step_routes:
                    continue
                matches_sig = route.signal_ref == step.interface
                matches_whole_frame = (
                    route.signal_ref is None
                    and route.frame_ref is not None
                    and route.frame_ref in fid_set
                )
                if not (matches_sig or matches_whole_frame):
                    continue
                src_bus = graph.buses.get(route.source_bus_ref)
                tgt_bus = graph.buses.get(route.target_bus_ref)
                touches_step = (
                    not src_ecus
                    or not dst_ecus
                    or route.gateway_ecu_ref in (src_ecus | dst_ecus)
                    or (src_bus is not None and bool(src_ecus & set(src_bus.nodes)))
                    or (tgt_bus is not None and bool(dst_ecus & set(tgt_bus.nodes)))
                )
                if touches_step:
                    seen_step_routes.add((src_comp, dst_comp, route.id))
                    step_worst += route.latency_ms
                    hops.append(
                        HopLatency(
                            kind="routing",
                            entity_id=route.id,
                            label=route.id,
                            response_ms=round(route.latency_ms, 3),
                            best_case_ms=0.0,
                            latency_ms=round(route.latency_ms, 3),
                        )
                    )

        elif not is_intra_ecu and step.interface.startswith("svc:"):
            rpc_latencies = [
                b.service_binding.max_rpc_latency_ms
                for b in graph.sorted_values(graph.comm_bindings)
                if b.service_binding is not None
                and b.service_binding.service_ref == step.interface
                and (
                    not src_ecus
                    or not dst_ecus
                    or (
                        {b.service_binding.provider_ecu_ref, *b.service_binding.consumer_ecu_refs}
                        & (src_ecus | dst_ecus)
                    )
                )
            ]
            if rpc_latencies:
                max_rpc = max(rpc_latencies)
                if max_rpc > 0.0:
                    step_worst += max_rpc
                    hops.append(
                        HopLatency(
                            kind="rpc",
                            entity_id=step.interface,
                            label=f"rpc({step.interface})",
                            response_ms=round(max_rpc, 3),
                            best_case_ms=0.0,
                            latency_ms=round(max_rpc, 3),
                        )
                    )

        step_costs.append((src_comp, dst_comp, step_worst, step_best, hops))

    # Build component DAG for exact critical-path traversal
    adj: dict[str, list[tuple[str, float, float, list[HopLatency]]]] = {}
    in_degree: dict[str, int] = {}
    all_comps: set[str] = set()
    for src_c, dst_c, s_w, s_b, s_hops in step_costs:
        all_comps.add(src_c)
        all_comps.add(dst_c)
        in_degree.setdefault(src_c, 0)
        in_degree[dst_c] = in_degree.get(dst_c, 0) + 1
        adj.setdefault(src_c, []).append((dst_c, s_w, s_b, s_hops))

    queue = sorted(c for c in all_comps if in_degree.get(c, 0) == 0)
    heapq.heapify(queue)
    topo: list[str] = []
    deg = dict(in_degree)
    while queue:
        u = heapq.heappop(queue)
        topo.append(u)
        for v, _, _, _ in adj.get(u, ()):
            deg[v] -= 1
            if deg[v] == 0:
                heapq.heappush(queue, v)

    def _comp_hop(cid: str) -> tuple[float, float, list[HopLatency]]:
        comp = graph.components.get(cid)
        if comp is None or comp.period_ms is None:
            return 0.0, 0.0, []
        t_i = comp.period_ms
        if model == "summation":
            return (
                t_i,
                0.0,
                [
                    HopLatency(
                        kind="component",
                        entity_id=cid,
                        label=cid,
                        period_ms=round(t_i, 3),
                        response_ms=0.0,
                        best_case_ms=0.0,
                        latency_ms=round(t_i, 3),
                    )
                ],
            )
        # WCRT model: Davare T_i + R_i with non-spurious jitter fallback
        if comp.wcet_ms is not None:
            r_i = comp.wcet_ms
            r_min = comp.bcet_ms if comp.bcet_ms is not None else comp.wcet_ms
            assumed = False
        else:
            r_i = t_i
            # Keep best-case execution equal to defaulted R_i so jitter reflects only T_i
            r_min = t_i
            assumed = True
        w_i = t_i + r_i
        return (
            w_i,
            r_min,
            [
                HopLatency(
                    kind="component",
                    entity_id=cid,
                    label=cid,
                    period_ms=round(t_i, 3),
                    response_ms=round(r_i, 3),
                    best_case_ms=round(r_min, 3),
                    latency_ms=round(w_i, 3),
                    assumed_wcet=assumed,
                )
            ],
        )

    if len(topo) == len(all_comps) and all_comps:
        best_w: dict[str, float] = {}
        best_b: dict[str, float] = {}
        best_hops: dict[str, list[HopLatency]] = {}
        for cid in topo:
            c_w, c_b, c_h = _comp_hop(cid)
            if cid not in best_w:
                best_w[cid] = c_w
                best_b[cid] = c_b
                best_hops[cid] = list(c_h)
            for nxt, e_w, e_b, e_hops in adj.get(cid, ()):
                nxt_w, nxt_b, nxt_h = _comp_hop(nxt)
                cand_w = best_w[cid] + e_w + nxt_w
                cand_b = best_b[cid] + e_b + nxt_b
                if nxt not in best_w or cand_w > best_w[nxt]:
                    best_w[nxt] = cand_w
                    best_b[nxt] = cand_b
                    best_hops[nxt] = [*best_hops[cid], *e_hops, *nxt_h]
        best_end = max(topo, key=lambda c: best_w.get(c, 0.0))
        total_w = best_w[best_end]
        total_b = best_b[best_end]
        crit_hops = best_hops[best_end]
    else:
        total_w = 0.0
        total_b = 0.0
        crit_hops = []
        seen_c: set[str] = set()
        for src_c, dst_c, s_w, s_b, s_hops in step_costs:
            for cid in (src_c, dst_c):
                if cid not in seen_c:
                    seen_c.add(cid)
                    c_w, c_b, c_h = _comp_hop(cid)
                    total_w += c_w
                    total_b += c_b
                    crit_hops.extend(c_h)
            total_w += s_w
            total_b += s_b
            crit_hops.extend(s_hops)

    assumed_comps = sorted({h.entity_id for h in crit_hops if h.assumed_wcet})
    unsched_frames = sorted({h.entity_id for h in crit_hops if h.unschedulable})
    is_finite = math.isfinite(total_w)
    wcrt_out = round(total_w, 3) if is_finite else None
    best_out = round(total_b, 3)
    jitter_out = round(max(0.0, total_w - total_b), 3) if is_finite else None
    slack_out = round(chain.e2e_latency_budget_ms - total_w, 3) if is_finite else None
    within = (
        is_finite
        and not unsched_frames
        and total_w <= chain.e2e_latency_budget_ms
    )

    # Replace any inf values on HopLatency before JSON serialization (allow_inf_nan safe)
    safe_hops = [
        h.model_copy(
            update={
                "response_ms": 0.0 if not math.isfinite(h.response_ms) else h.response_ms,
                "latency_ms": 0.0 if not math.isfinite(h.latency_ms) else h.latency_ms,
            }
        )
        for h in crit_hops
    ]

    return ChainLatencyResult(
        chain_id=chain.id,
        chain_name=chain.name,
        asil=chain.asil.value,
        budget_ms=chain.e2e_latency_budget_ms,
        model=model,
        wcrt_ms=wcrt_out,
        best_case_ms=best_out,
        jitter_ms=jitter_out,
        slack_ms=slack_out,
        within_budget=within,
        assumed_wcet_components=assumed_comps,
        unschedulable_frames=unsched_frames,
        critical_path=safe_hops,
    )


def analyze_latency(
    graph: ArchitectureGraph,
    *,
    variant: str | None = None,
    chain_id: str | None = None,
) -> LatencyAnalysisReport:
    """Run full CAN/CAN-FD RTA and FunctionalChain WCRT latency analysis."""
    bus_results: list[BusRtaResult] = []
    frame_rta: dict[str, CanFrameRtaResult] = {}
    for bus in graph.sorted_values(graph.buses):
        if bus.bus_type in {"CAN", "CAN_FD", "LIN"}:
            res = analyze_bus_rta(graph, bus)
            bus_results.append(res)
            for fr in res.frames:
                frame_rta[fr.frame_id] = fr

    frames_by_sig: dict[str, list[str]] = {}
    for frm in graph.sorted_values(graph.frames):
        for m in frm.signals:
            frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)

    chains = graph.sorted_values(graph.chains)
    if chain_id is not None:
        chains = [c for c in chains if c.id == chain_id]
        if not chains:
            raise ValueError(f"Unknown FunctionalChain '{chain_id}'")

    chain_results = [
        analyze_chain_latency(graph, c, frames_by_sig=frames_by_sig, frame_rta=frame_rta)
        for c in chains
    ]

    return LatencyAnalysisReport(
        project_name=graph.config.project_name,
        variant=variant,
        latency_model=graph.config.analysis.latency_model,
        can_stuffing=graph.config.analysis.can_stuffing,
        buses=bus_results,
        chains=chain_results,
    )


def chain_latency_as_legacy_items(
    res: ChainLatencyResult,
) -> tuple[float, list[dict[str, Any]]]:
    """Convert `ChainLatencyResult` to legacy `(total_ms, items)` shape for graph_json/DRC."""
    total = res.wcrt_ms if res.wcrt_ms is not None else math.inf
    items: list[dict[str, Any]] = [
        {
            "kind": h.kind,
            "entity_id": h.entity_id,
            "label": h.label,
            "period_ms": h.period_ms,
            "response_ms": h.response_ms,
            "latency_ms": h.latency_ms,
            "assumed_wcet": h.assumed_wcet,
            "unschedulable": h.unschedulable,
        }
        for h in res.critical_path
    ]
    return total, items


def render_latency_markdown(report: LatencyAnalysisReport) -> str:
    """Render deterministic Markdown report for `arction analyze latency`."""
    scope = f"Variant `{report.variant}`" if report.variant else "Full Architecture"
    lines: list[str] = [
        f"# Latency & Response-Time Analysis — {report.project_name}",
        "",
        f"- **Scope:** {scope}",
        f"- **Latency Model:** `{report.latency_model}`",
        f"- **CAN Stuffing Model:** `{report.can_stuffing}`",
        "",
        "## Functional Chain E2E WCRT",
        "",
        (
            "| Chain | ASIL | Budget (ms) | WCRT (ms) | Best (ms) | Jitter (ms) "
            "| Slack (ms) | Status |"
        ),
        "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |",
    ]
    for c in report.chains:
        wcrt_s = f"{c.wcrt_ms:.3f}" if c.wcrt_ms is not None else "UNBOUNDED"
        jit_s = f"{c.jitter_ms:.3f}" if c.jitter_ms is not None else "-"
        slack_s = f"{c.slack_ms:+.3f}" if c.slack_ms is not None else "-"
        status = "PASS" if c.within_budget else "FAIL"
        lines.append(
            f"| `{c.chain_id}` | {c.asil} | {c.budget_ms:g} | {wcrt_s} | "
            f"{c.best_case_ms:.3f} | {jit_s} | {slack_s} | {status} |"
        )

    for c in report.chains:
        lines.extend(["", f"### Critical Path: `{c.chain_id}` ({c.chain_name})", ""])
        lines.append("| Hop | Kind | Period T (ms) | Response R (ms) | Total (ms) | Notes |")
        lines.append("| :--- | :--- | ---: | ---: | ---: | :--- |")
        for h in c.critical_path:
            notes: list[str] = []
            if h.assumed_wcet:
                notes.append("wcet_ms defaulted to period_ms")
            if h.unschedulable:
                notes.append("UNSCHEDULABLE")
            tot_s = (
                "UNBOUNDED"
                if h.unschedulable and h.latency_ms == 0.0
                else f"{h.latency_ms:.3f}"
            )
            lines.append(
                f"| `{h.label}` | {h.kind} | {h.period_ms:.3f} | {h.response_ms:.3f} | "
                f"{tot_s} | {', '.join(notes) or '-'} |"
            )

    if report.buses:
        lines.extend(["", "## CAN / CAN-FD / LIN Bus Response-Time Analysis (RTA)", ""])
        for b in report.buses:
            rate = (
                f"{b.bitrate_kbps:g}/{b.data_bitrate_kbps:g} kbps"
                if b.data_bitrate_kbps
                else f"{b.bitrate_kbps:g} kbps"
            )
            lines.append(
                f"### `{b.bus_id}` ({b.bus_name} — {b.bus_type}, {rate}, "
                f"utilization {b.utilization * 100:.2f}%)"
            )
            lines.append("")
            lines.append(
                "| Frame | CAN ID | DLC | Period T (ms) | C_worst (ms) | B_m (ms) "
                "| WCRT (ms) | Status |"
            )
            lines.append("| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |")
            for fr in b.frames:
                t_s = f"{fr.period_ms:g}" if fr.period_ms is not None else "-"
                r_s = f"{fr.wcrt_ms:.3f}" if fr.wcrt_ms is not None else "UNBOUNDED"
                st = "PASS" if fr.schedulable else f"FAIL ({fr.reason})"
                lines.append(
                    f"| `{fr.frame_id}` | `0x{fr.can_id:X}` | {fr.dlc} | {t_s} | "
                    f"{fr.c_worst_ms:.4f} | {fr.blocking_ms:.4f} | {r_s} | {st} |"
                )
            lines.append("")

    return "\n".join(lines).rstrip() + "\n"
