"""Signal-PDU-Frame multi-mode bus load, event burst, timeout, and NM analysis (NET05, ADR 0046)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from arction.analysis.latency import analyze_bus_rta, compute_frame_tx_time_ms
from arction.schema.interfaces import Frame, Pdu, PduModeTrigger

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph


def _collect_modes(graph: ArchitectureGraph) -> list[str]:
    modes: set[str] = set()
    for pdu in graph.pdus.values():
        modes.update(pdu.mode_triggers.keys())
    for nm in graph.nm_clusters.values():
        modes.update(nm.states)
    if not modes and (graph.pdus or graph.nm_clusters):
        modes.update({"run", "sleep"})
    return sorted(modes)


def _pdu_trigger_for_mode(pdu: Pdu, mode: str) -> PduModeTrigger | None:
    return pdu.mode_triggers.get(mode)


def _frame_pdus(graph: ArchitectureGraph, frame: Frame) -> list[Pdu]:
    return [graph.pdus[pid] for pid in frame.pdu_refs if pid in graph.pdus]


def analyze_pdu_and_nm(graph: ArchitectureGraph) -> dict[str, Any]:
    """Analyze multi-mode PDU bus loads, event bursts, RX timeouts, and NM sleep constraints."""
    modes = _collect_modes(graph)
    nm_by_bus = {nm.bus_ref: nm for nm in graph.sorted_values(graph.nm_clusters)}

    # Precompute baseline CAN/CAN-FD/LIN RTA per bus for worst-case frame WCRT bounds
    rta_by_bus = {
        bus.id: analyze_bus_rta(graph, bus)
        for bus in graph.sorted_values(graph.buses)
        if bus.bus_type in {"CAN", "CAN_FD", "LIN"}
    }
    wcrt_by_bus_frame: dict[tuple[str, str], float] = {}
    cworst_by_bus_frame: dict[tuple[str, str], float] = {}
    for bus_id, rta in rta_by_bus.items():
        for fr in rta.frames:
            cworst_by_bus_frame[(bus_id, fr.frame_id)] = fr.c_worst_ms
            if fr.wcrt_ms is not None:
                wcrt_by_bus_frame[(bus_id, fr.frame_id)] = fr.wcrt_ms

    mode_reports: dict[str, list[dict[str, Any]]] = {}
    timeout_violations: list[dict[str, Any]] = []
    sleep_violations: list[dict[str, Any]] = []

    for mode in modes:
        bus_rows: list[dict[str, Any]] = []
        for bus in graph.sorted_values(graph.buses):
            if bus.bus_type not in {"CAN", "CAN_FD", "LIN"}:
                continue
            bindings = graph.frame_bindings_by_bus.get(bus.id, [])
            if not bindings:
                continue
            nm = nm_by_bus.get(bus.id)
            sleep_allowed = set(nm.sleep_allowed_pdu_refs) if nm is not None else set()

            nominal_util = 0.0
            worst_case_util = 0.0
            active_pdus: list[dict[str, Any]] = []

            for bind in bindings:
                fb = bind.frame_binding
                if fb is None:
                    continue
                frame = graph.frames.get(fb.frame_ref)
                if frame is None:
                    continue
                _c_best, c_worst = compute_frame_tx_time_ms(
                    frame, bus, can_stuffing=graph.config.analysis.can_stuffing
                )
                pdus = _frame_pdus(graph, frame)

                if not pdus:
                    # Legacy direct-signal frame: active outside sleep
                    if mode != "sleep":
                        period = frame.effective_period_ms()
                        u = c_worst / period
                        nominal_util += u
                        worst_case_util += u
                    continue

                for pdu in pdus:
                    trig = _pdu_trigger_for_mode(pdu, mode)
                    if trig is None:
                        continue
                    is_sleep_mode = mode == "sleep"
                    transmitting = trig.active_in_sleep if is_sleep_mode else True
                    if not transmitting:
                        continue

                    # Nominal vs worst-case period (NET05-AC2: event bursts use min_debounce_ms)
                    nom_period = (
                        trig.cycle_time_ms
                        if trig.cycle_time_ms is not None
                        else trig.effective_period_ms()
                    )
                    worst_period = trig.effective_period_ms()
                    u_nom = c_worst / nom_period
                    u_worst = c_worst / worst_period
                    nominal_util += u_nom
                    worst_case_util += u_worst

                    active_pdus.append(
                        {
                            "pdu_id": pdu.id,
                            "pdu_name": pdu.name,
                            "frame_id": frame.id,
                            "tx_ecu_ref": fb.tx_ecu_ref,
                            "trigger_type": trig.trigger_type,
                            "nominal_period_ms": nom_period,
                            "worst_case_period_ms": worst_period,
                            "c_worst_ms": round(c_worst, 4),
                            "nominal_load_pct": round(u_nom * 100.0, 3),
                            "worst_case_load_pct": round(u_worst * 100.0, 3),
                            "active_in_sleep": trig.active_in_sleep,
                        }
                    )

                    # NET05-AC3: rx_timeout_ms vs reasonable worst-case arrival upper bound
                    if pdu.rx_timeout_ms is not None and not is_sleep_mode:
                        frame_wcrt = wcrt_by_bus_frame.get((bus.id, frame.id), c_worst)
                        jitter_margin = max(c_worst, 0.1 * nom_period)
                        arrival_bound_ms = round(nom_period + frame_wcrt + jitter_margin, 3)
                        if pdu.rx_timeout_ms < arrival_bound_ms:
                            timeout_violations.append(
                                {
                                    "pdu_id": pdu.id,
                                    "pdu_name": pdu.name,
                                    "frame_id": frame.id,
                                    "bus_id": bus.id,
                                    "mode": mode,
                                    "rx_timeout_ms": pdu.rx_timeout_ms,
                                    "arrival_upper_bound_ms": arrival_bound_ms,
                                    "nominal_period_ms": nom_period,
                                    "frame_wcrt_ms": round(frame_wcrt, 3),
                                }
                            )

                    # NET05-AC4: transmitting during sleep when not explicitly permitted
                    if is_sleep_mode and pdu.id not in sleep_allowed:
                        sleep_violations.append(
                            {
                                "pdu_id": pdu.id,
                                "pdu_name": pdu.name,
                                "frame_id": frame.id,
                                "bus_id": bus.id,
                                "tx_ecu_ref": fb.tx_ecu_ref,
                                "nm_cluster_id": nm.id if nm is not None else None,
                                "reason": (
                                    f"PDU '{pdu.id}' on frame '{frame.id}' (tx={fb.tx_ecu_ref}) "
                                    f"remains active during 'sleep' state on bus '{bus.id}' "
                                    "without sleep_allowed_pdu_refs exemption."
                                ),
                            }
                        )

            bus_rows.append(
                {
                    "bus_id": bus.id,
                    "bus_name": bus.name,
                    "bus_type": bus.bus_type,
                    "mode": mode,
                    "nominal_load_pct": round(nominal_util * 100.0, 2),
                    "worst_case_load_pct": round(worst_case_util * 100.0, 2),
                    "active_pdu_count": len(active_pdus),
                    "pdus": active_pdus,
                }
            )
        mode_reports[mode] = bus_rows

    # Deduplicate timeout violations per (pdu_id, frame_id, mode)
    seen_tv: set[tuple[str, str, str]] = set()
    dedup_tv = []
    for tv in timeout_violations:
        key = (tv["pdu_id"], tv["frame_id"], tv["mode"])
        if key not in seen_tv:
            seen_tv.add(key)
            dedup_tv.append(tv)

    # Deduplicate sleep violations per (pdu_id, frame_id, bus_id)
    seen_sv: set[tuple[str, str, str]] = set()
    dedup_sv = []
    for sv in sleep_violations:
        key = (sv["pdu_id"], sv["frame_id"], sv["bus_id"])
        if key not in seen_sv:
            seen_sv.add(key)
            dedup_sv.append(sv)

    return {
        "modes": modes,
        "by_mode": mode_reports,
        "nm_clusters": [
            {
                "id": nm.id,
                "name": nm.name,
                "bus_ref": nm.bus_ref,
                "states": list(nm.states),
                "sleep_allowed_pdu_refs": list(nm.sleep_allowed_pdu_refs),
                "wake_ecu_refs": list(nm.wake_ecu_refs),
            }
            for nm in graph.sorted_values(graph.nm_clusters)
        ],
        "timeout_violations": dedup_tv,
        "sleep_violations": dedup_sv,
    }
