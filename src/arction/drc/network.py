"""Network & communication Design Rule Checks (DRC-NET-001..005)."""

from __future__ import annotations

import ipaddress
from dataclasses import dataclass
from typing import ClassVar, Literal

import networkx as nx

from arction.analysis.latency import (
    active_lin_schedule_metrics,
    compute_frame_tx_time_ms,
    compute_lin_schedule_metrics,
)
from arction.core.ethernet import ethernet_design_findings, has_physical_members, physical_path
from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema
from arction.core.resource_reports import assess_graph_io
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import ASIL
from arction.schema.interfaces import VALID_CAN_FD_DLCS, Frame, FrameSignalMapping
from arction.schema.topology import BusInterface, NetworkBus


def occupied_bits(
    start_bit: int,
    bit_length: int,
    byte_order: Literal["intel", "motorola"],
) -> list[int]:
    """Compute exact bit indices occupied by a signal inside a frame payload.

    Bit indexing follows the Vector DBC convention:
    - Byte `k` occupies bits `8*k` (LSB) through `8*k + 7` (MSB).
    - Intel (little-endian): starts at LSB `start_bit` and increments by +1.
    - Motorola (big-endian, Vector DBC sawtooth MSB): starts at MSB `start_bit`,
      decrements by -1 within a byte, and jumps `+15` from bit `8*k` (LSB of
      byte `k`) to bit `8*(k+1) + 7` (MSB of byte `k+1`).
    """
    if bit_length <= 0:
        raise ValueError(f"bit_length must be >= 1, got {bit_length}")

    if byte_order == "intel":
        return [start_bit + i for i in range(bit_length)]

    bits: list[int] = []
    current = start_bit
    for _ in range(bit_length):
        bits.append(current)
        if current % 8 == 0:
            current += 15
        else:
            current -= 1
    return bits


@dataclass(frozen=True)
class BusLoadResult:
    """Computed bus utilization metrics (nominal and worst-case) for CAN/CAN-FD/LIN."""

    bus_id: str
    bus_name: str
    bus_type: str
    frame_count: int
    load_ratio: float
    warn_threshold: float
    error_threshold: float
    nominal_load_ratio: float = 0.0

    @property
    def load_percent(self) -> float:
        return self.load_ratio * 100.0

    @property
    def nominal_load_percent(self) -> float:
        return self.nominal_load_ratio * 100.0

    @property
    def worst_case_load_percent(self) -> float:
        return self.load_ratio * 100.0


def _frame_airtime_ms(
    frame: Frame,
    bus: NetworkBus,
    *,
    worst_case: bool = True,
    can_stuffing: Literal["iso_11898_1", "factor_1_2"] = "iso_11898_1",
) -> float:
    """Compute frame airtime in ms using the unified ISO 11898-1 / LIN latency model."""
    c_best, c_worst = compute_frame_tx_time_ms(frame, bus, can_stuffing=can_stuffing)
    if worst_case:
        return c_worst
    # Nominal load uses unstuffed / nominal bit-time (interpolated lightly above c_best)
    return c_best + 0.25 * (c_worst - c_best)


def _nominal_frame_duty_factor(frame: Frame) -> float:
    """Nominal duty multiplier for event / cyclic_if_active frames vs continuous cyclic."""
    if frame.send_type == "cyclic":
        return 1.0
    if frame.send_type == "cyclic_if_active":
        return 0.5
    # event frame: if cycle_time_ms is provided alongside min_debounce_ms, scale proportionally
    if frame.cycle_time_ms is not None and frame.min_debounce_ms is not None:
        return min(1.0, frame.min_debounce_ms / frame.cycle_time_ms)
    return 0.25


def compute_bus_loads(graph: ArchitectureGraph) -> dict[str, BusLoadResult]:
    """Compute nominal and worst-case bus load ratios for CAN / CAN-FD / LIN buses."""
    results: dict[str, BusLoadResult] = {}
    for bus in graph.sorted_values(graph.buses):
        if bus.bus_type not in {"CAN", "CAN_FD", "LIN"}:
            continue
        warn_t = (
            bus.max_bus_load_warn
            if bus.max_bus_load_warn is not None
            else graph.config.drc.default_bus_load_warn
        )
        err_t = (
            bus.max_bus_load_error
            if bus.max_bus_load_error is not None
            else graph.config.drc.default_bus_load_error
        )
        bindings = graph.frame_bindings_by_bus.get(bus.id, [])
        stuffing = graph.config.analysis.can_stuffing
        worst_ratio = 0.0
        nominal_ratio = 0.0
        count = 0
        for bind in bindings:
            fb = bind.frame_binding
            if fb is None:
                continue
            frame = graph.frames.get(fb.frame_ref)
            if frame is None:
                continue
            count += 1
            if bus.bus_type == "LIN" and bus.lin_schedule_tables:
                continue
            period = frame.effective_period_ms()
            worst_ratio += (
                _frame_airtime_ms(frame, bus, worst_case=True, can_stuffing=stuffing) / period
            )
            nominal_ratio += (
                _frame_airtime_ms(frame, bus, worst_case=False, can_stuffing=stuffing)
                * _nominal_frame_duty_factor(frame)
                / period
            )
        if bus.bus_type == "LIN" and bus.lin_schedule_tables:
            scheds = compute_lin_schedule_metrics(graph, bus, can_stuffing=stuffing)
            active = active_lin_schedule_metrics(scheds)
            if active is not None:
                worst_ratio = active.utilization_worst
                nominal_ratio = active.utilization_nominal
        results[bus.id] = BusLoadResult(
            bus_id=bus.id,
            bus_name=bus.name,
            bus_type=bus.bus_type,
            frame_count=count,
            load_ratio=worst_ratio,
            nominal_load_ratio=nominal_ratio,
            warn_threshold=warn_t,
            error_threshold=err_t,
        )
    return results


class BitOverlapAndBoundsRule(BaseRule):
    """DRC-NET-001: Verify signal bit bounds and non-overlapping layouts per Frame."""

    rule_id: ClassVar[str] = "DRC-NET-001"
    description: ClassVar[str] = (
        "Verify no two signals in a Frame occupy overlapping bits (Intel and Vector "
        "sawtooth Motorola) and all signal bits fit within dlc * 8."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []

        for frame in graph.sorted_values(graph.frames):
            frame_loc = graph.location_of(frame.id)
            if frame.bus_type == "CAN_FD" and frame.dlc not in VALID_CAN_FD_DLCS:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=self.default_severity,
                        entity_id=frame.id,
                        location=frame_loc,
                        field="dlc",
                        actual_value=frame.dlc,
                        threshold="valid_can_fd_dlc",
                        message=(
                            f"CAN-FD frame '{frame.id}' has illegal DLC {frame.dlc} "
                            f"(allowed: {sorted(VALID_CAN_FD_DLCS)})"
                        ),
                        hint="Set dlc to a valid ISO 11898-1 CAN-FD length (0..8, 12..64).",
                    )
                )
            elif frame.bus_type in {"CAN", "LIN"} and frame.dlc > 8:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=self.default_severity,
                        entity_id=frame.id,
                        location=frame_loc,
                        field="dlc",
                        actual_value=frame.dlc,
                        threshold=8,
                        message=(
                            f"{frame.bus_type} frame '{frame.id}' DLC {frame.dlc} exceeds 8 bytes"
                        ),
                        hint="Reduce dlc to <= 8 or switch the frame to CAN_FD.",
                    )
                )

            mux_selectors = [m for m in frame.signals if m.is_multiplexer]
            has_mux_values = any(m.mux_switch_value is not None for m in frame.signals)
            if len(mux_selectors) > 1:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=self.default_severity,
                        entity_id=frame.id,
                        location=frame_loc,
                        field="signals",
                        message=(
                            f"Frame '{frame.id}' declares multiple multiplexer selectors: "
                            f"{[m.signal_ref for m in mux_selectors]}"
                        ),
                        hint="Keep at most one signal with is_multiplexer=true per frame.",
                    )
                )
            if has_mux_values and not mux_selectors:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=self.default_severity,
                        entity_id=frame.id,
                        location=frame_loc,
                        field="signals",
                        message=(
                            f"Frame '{frame.id}' declares multiplexed signal(s) with "
                            "mux_switch_value but has no is_multiplexer selector signal"
                        ),
                        hint="Mark one selector signal with is_multiplexer=true.",
                    )
                )
            valid_mux = len(mux_selectors) == 1

            max_bits = frame.dlc * 8
            bit_owners: dict[int, list[FrameSignalMapping]] = {}

            for mapping in frame.signals:
                sig = graph.signals.get(mapping.signal_ref)
                if sig is None:
                    continue

                bits = occupied_bits(mapping.start_bit, sig.bit_length, mapping.byte_order)
                out_of_bounds = [b for b in bits if b < 0 or b >= max_bits]
                if out_of_bounds:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=self.default_severity,
                            entity_id=frame.id,
                            location=frame_loc,
                            field="signals",
                            actual_value=max(out_of_bounds),
                            threshold=max_bits - 1,
                            message=(
                                f"Signal '{sig.id}' ({mapping.byte_order}, start_bit="
                                f"{mapping.start_bit}, length={sig.bit_length}) exceeds frame "
                                f"'{frame.id}' bounds (dlc={frame.dlc} bytes = {max_bits} bits); "
                                f"out-of-range bits: {sorted(out_of_bounds)}"
                            ),
                            hint=(
                                "Check start_bit (for Motorola, byte 0 MSB is bit 7) "
                                "or increase frame dlc."
                            ),
                        )
                    )

                for bit in bits:
                    bit_owners.setdefault(bit, []).append(mapping)

            pair_bits: dict[tuple[str, str], list[int]] = {}
            for bit, owners in sorted(bit_owners.items()):
                if len(owners) < 2:
                    continue
                for i in range(len(owners)):
                    for j in range(i + 1, len(owners)):
                        ma, mb = owners[i], owners[j]
                        if ma.signal_ref == mb.signal_ref:
                            continue
                        # Allow bit reuse strictly across mutually exclusive multiplexer branches
                        if (
                            valid_mux
                            and ma.mux_switch_value is not None
                            and mb.mux_switch_value is not None
                            and ma.mux_switch_value != mb.mux_switch_value
                        ):
                            continue
                        a_id, b_id = sorted((ma.signal_ref, mb.signal_ref))
                        pair_bits.setdefault((a_id, b_id), []).append(bit)

            for (sig_a, sig_b), colliding in sorted(pair_bits.items()):
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=self.default_severity,
                        entity_id=frame.id,
                        location=frame_loc,
                        field="signals",
                        message=(
                            f"Frame '{frame.id}' has overlapping signals '{sig_a}' and '{sig_b}' "
                            f"on bit(s) {sorted(set(colliding))}"
                        ),
                        hint=(
                            "Adjust start_bit/byte_order or place signals in distinct "
                            "mux_switch_value branches."
                        ),
                    )
                )

        # Bus-level CAN/LIN arbitration ID collision checks (NET03-AC2)
        for bus in graph.sorted_values(graph.buses):
            if bus.bus_type not in {"CAN", "CAN_FD", "LIN"}:
                continue
            seen_can_ids: dict[tuple[int, bool], str] = {}
            for bind in graph.frame_bindings_by_bus.get(bus.id, []):
                fb = bind.frame_binding
                if fb is None:
                    continue
                frm = graph.frames.get(fb.frame_ref)
                if frm is None:
                    continue
                key = (frm.can_id, frm.is_extended)
                prev = seen_can_ids.get(key)
                if prev is not None and prev != frm.id:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=self.default_severity,
                            entity_id=frm.id,
                            location=graph.location_of(frm.id),
                            field="can_id",
                            actual_value=f"0x{frm.can_id:X}",
                            threshold="unique_can_id_per_bus",
                            dependency_chain=[
                                {"role": "bus", "id": bus.id},
                                {"role": "frame", "id": prev},
                                {"role": "conflicting_frame", "id": frm.id},
                            ],
                            message=(
                                f"Frame '{frm.id}' collides on ID 0x{frm.can_id:X} "
                                f"({'ext' if frm.is_extended else 'std'}) with '{prev}' "
                                f"on bus '{bus.id}'"
                            ),
                            hint="Assign distinct arbitration IDs to frames on the same bus.",
                        )
                    )
                else:
                    seen_can_ids[key] = frm.id

        return findings


class BusLoadRule(BaseRule):
    """DRC-NET-002: Verify CAN / CAN-FD / LIN bus utilization stays within budget."""

    rule_id: ClassVar[str] = "DRC-NET-002"
    description: ClassVar[str] = (
        "Calculate worst-case CAN/CAN-FD/LIN bus load including 1.2x bit-stuffing overhead; "
        "WARNING > 50%, ERROR > 70% (configurable per bus)."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        for bus_id, res in sorted(compute_bus_loads(graph).items()):
            loc = graph.location_of(bus_id)
            bus_frames = [
                b.frame_binding.frame_ref
                for b in graph.frame_bindings_by_bus.get(bus_id, [])
                if b.frame_binding is not None
            ]
            dep_chain = [
                {"role": "bus", "id": bus_id},
                *[{"role": "frame", "id": fid} for fid in sorted(set(bus_frames))[:10]],
            ]
            if res.load_ratio > res.error_threshold:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bus_id,
                        location=loc,
                        field="bitrate_kbps",
                        actual_value=round(res.load_percent, 2),
                        threshold=round(res.error_threshold * 100.0, 2),
                        dependency_chain=dep_chain,
                        message=(
                            f"Bus '{bus_id}' ({res.bus_type}) worst-case load is "
                            f"{res.load_percent:.1f}% (nominal {res.nominal_load_percent:.1f}%), "
                            f"exceeding error threshold {res.error_threshold * 100:.1f}%"
                        ),
                        hint=(
                            "Increase cycle_time_ms, upgrade to CAN-FD / higher bitrate, "
                            "or split traffic across buses."
                        ),
                    )
                )
            elif res.load_ratio > res.warn_threshold:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=bus_id,
                        location=loc,
                        field="bitrate_kbps",
                        actual_value=round(res.load_percent, 2),
                        threshold=round(res.warn_threshold * 100.0, 2),
                        dependency_chain=dep_chain,
                        message=(
                            f"Bus '{bus_id}' ({res.bus_type}) worst-case load is "
                            f"{res.load_percent:.1f}% (nominal {res.nominal_load_percent:.1f}%), "
                            f"exceeding warning threshold {res.warn_threshold * 100:.1f}%"
                        ),
                        hint="Review frame cycle times to maintain bus load headroom.",
                    )
                )
        return findings


class OrphanOrUnroutedSignalRule(BaseRule):
    """DRC-NET-003: Warn on orphan signals or cross-ECU signals with no bus/routing path."""

    rule_id: ClassVar[str] = "DRC-NET-003"
    description: ClassVar[str] = (
        "Warn if a signal produced by a LogicalComponent has no consumer, or a consumer "
        "requires a signal with no deployed producer, valid hardware input or routing path."
    )
    default_severity: ClassVar[Severity] = Severity.WARNING

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []

        e2e_helper_sigs: set[str] = set()
        frames_by_signal: dict[str, set[str]] = {}
        for frm in graph.sorted_values(graph.frames):
            if frm.e2e_protection is not None:
                e2e_helper_sigs.add(frm.e2e_protection.crc_signal_ref)
                e2e_helper_sigs.add(frm.e2e_protection.counter_signal_ref)
            for m in frm.signals:
                frames_by_signal.setdefault(m.signal_ref, set()).add(frm.id)

        producers: dict[str, list[str]] = {}
        consumers: dict[str, list[str]] = {}
        # A local hardware input supplies only its own port; a valid physical output
        # allocation with physical_endpoint terminates its own output port (HW02-AC3).
        hardware_inputs = {}
        hardware_outputs = {}
        if is_native_architecture_schema(graph.config.schema_version) and graph.io_allocations:
            valid_io = assess_graph_io(graph).valid_allocations
            hardware_inputs = {
                alloc.port_ref: alloc.channel_type
                for alloc in valid_io
                if alloc.channel_type.direction == "in"
            }
            hardware_outputs = {
                alloc.port_ref: alloc.channel_type
                for alloc in valid_io
                if alloc.channel_type.direction == "out"
                and alloc.physical_endpoint is not None
                and bool(alloc.physical_endpoint.strip())
            }
        for comp in graph.sorted_values(graph.components):
            for port in comp.outputs:
                if (
                    port.hardware_io is not None
                    and hardware_outputs.get(f"{comp.id}.out.{port.name}") == port.hardware_io
                ):
                    continue
                if port.interface_ref.startswith("sig:"):
                    producers.setdefault(port.interface_ref, []).append(comp.id)
            for port in comp.inputs:
                if (
                    port.hardware_io is not None
                    and hardware_inputs.get(f"{comp.id}.in.{port.name}") == port.hardware_io
                ):
                    continue
                if port.interface_ref.startswith("sig:"):
                    consumers.setdefault(port.interface_ref, []).append(comp.id)

        buses_by_ecu: dict[str, set[str]] = {}
        for bus in graph.sorted_values(graph.buses):
            for ecu_id in bus.nodes:
                buses_by_ecu.setdefault(ecu_id, set()).add(bus.id)

        for sig in graph.sorted_values(graph.signals):
            if sig.id in e2e_helper_sigs:
                continue
            loc = graph.location_of(sig.id)
            sig_producers = producers.get(sig.id, [])
            sig_consumers = consumers.get(sig.id, [])

            if sig_producers and not sig_consumers:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=sig.id,
                        location=loc,
                        field="name",
                        dependency_chain=[
                            {"role": "signal", "id": sig.id},
                            *[{"role": "producer", "id": cid} for cid in sorted(sig_producers)],
                        ],
                        message=(
                            f"Orphan signal '{sig.id}' produced by {sig_producers} "
                            f"has no consuming LogicalComponent"
                        ),
                    )
                )
                continue

            if sig_consumers and not sig_producers:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=sig.id,
                        location=loc,
                        field="name",
                        dependency_chain=[
                            {"role": "signal", "id": sig.id},
                            *[{"role": "consumer", "id": cid} for cid in sorted(sig_consumers)],
                        ],
                        message=(
                            f"Signal '{sig.id}' consumed by {sig_consumers} "
                            f"has no producing LogicalComponent"
                        ),
                    )
                )
                continue

            if not sig_producers or not sig_consumers:
                continue

            # Check cross-ECU transport / gateway routing path for deployed pairs
            prod_ecus = {
                a.ecu_ref
                for cid in sig_producers
                for a in graph.allocations_by_component.get(cid, [])
            }
            cons_ecus = {
                a.ecu_ref
                for cid in sig_consumers
                for a in graph.allocations_by_component.get(cid, [])
            }
            sig_frames = frames_by_signal.get(sig.id, set())

            for dst_ecu in sorted(cons_ecus):
                if dst_ecu in prod_ecus:
                    continue
                if self._has_signal_path(
                    graph, sig.id, sig_frames, prod_ecus, dst_ecu, buses_by_ecu
                ):
                    continue
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=sig.id,
                        location=loc,
                        field="name",
                        dependency_chain=[
                            {"role": "signal", "id": sig.id},
                            *[{"role": "producer_ecu", "id": eid} for eid in sorted(prod_ecus)],
                            {"role": "consumer_ecu", "id": dst_ecu},
                        ],
                        message=(
                            f"Unrouted signal '{sig.id}' from producer ECU(s) {sorted(prod_ecus)} "
                            f"to consumer ECU '{dst_ecu}' (no direct FrameBinding or SignalRouting)"
                        ),
                        hint="Add a FrameBinding or SignalRouting rule bridging the ECUs.",
                    )
                )

        return findings

    def _has_signal_path(
        self,
        graph: ArchitectureGraph,
        sig_id: str,
        sig_frames: set[str],
        prod_ecus: set[str],
        dst_ecu: str,
        buses_by_ecu: dict[str, set[str]],
    ) -> bool:
        """Multi-hop BFS verifying a concrete FrameBinding / SignalRouting path to `dst_ecu`."""
        reachable_ecus: set[str] = set(prod_ecus)
        reachable_buses: set[str] = set()

        matching_routes = [
            route
            for route in graph.sorted_values(graph.routings)
            if route.signal_ref == sig_id
            or (route.frame_ref is not None and route.frame_ref in sig_frames)
            or (route.target_frame_ref is not None and route.target_frame_ref in sig_frames)
        ]

        changed = True
        while changed:
            changed = False

            # Expand via FrameBindings whose TX ECU is reachable
            for fid in sig_frames:
                for bind in graph.frame_bindings_by_frame.get(fid, []):
                    fb = bind.frame_binding
                    if fb is None:
                        continue
                    if fb.tx_ecu_ref in reachable_ecus:
                        if fb.bus_ref not in reachable_buses:
                            reachable_buses.add(fb.bus_ref)
                            changed = True
                        for rx in fb.rx_ecu_refs:
                            if rx == dst_ecu:
                                return True
                            if rx not in reachable_ecus:
                                reachable_ecus.add(rx)
                                changed = True

            # Expand via SignalRoutings whose source bus is actually carrying the signal
            # (or whose gateway ECU itself is a producer ECU on an Ethernet source bus)
            for route in matching_routes:
                src_bus = graph.buses.get(route.source_bus_ref)
                tgt_bus = graph.buses.get(route.target_bus_ref)
                if src_bus is None or tgt_bus is None:
                    continue
                if route.gateway_ecu_ref not in src_bus.nodes:
                    continue
                if route.gateway_ecu_ref not in tgt_bus.nodes:
                    continue

                source_has_signal = route.source_bus_ref in reachable_buses or (
                    src_bus.bus_type == "AUTOMOTIVE_ETHERNET"
                    and bool(prod_ecus & set(src_bus.nodes))
                )
                if source_has_signal:
                    if route.gateway_ecu_ref == dst_ecu:
                        return True
                    if route.gateway_ecu_ref not in reachable_ecus:
                        reachable_ecus.add(route.gateway_ecu_ref)
                        changed = True
                    if route.target_bus_ref not in reachable_buses:
                        reachable_buses.add(route.target_bus_ref)
                        changed = True
                    if tgt_bus.bus_type == "AUTOMOTIVE_ETHERNET":
                        for node_ecu in tgt_bus.nodes:
                            if node_ecu == dst_ecu:
                                return True
                            if node_ecu not in reachable_ecus:
                                reachable_ecus.add(node_ecu)
                                changed = True
                    if route.target_frame_ref is not None:
                        for bind in graph.frame_bindings_by_frame.get(route.target_frame_ref, []):
                            fb = bind.frame_binding
                            if (
                                fb is not None
                                and fb.bus_ref == route.target_bus_ref
                                and fb.tx_ecu_ref == route.gateway_ecu_ref
                            ):
                                for rx in fb.rx_ecu_refs:
                                    if rx == dst_ecu:
                                        return True
                                    if rx not in reachable_ecus:
                                        reachable_ecus.add(rx)
                                        changed = True

        return dst_ecu in reachable_ecus


class EthernetSomeIpIsolationRule(BaseRule):
    """DRC-NET-004: Verify Ethernet / SOME/IP VLAN, IP, and UDP/TCP port isolation."""

    rule_id: ClassVar[str] = "DRC-NET-004"
    description: ClassVar[str] = (
        "Verify ServiceInterface bindings target Automotive Ethernet buses with valid VLANs, "
        "valid ECU IP addresses, and non-conflicting UDP/TCP ports."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        seen_unicast: dict[tuple[str, str, int], str] = {}
        seen_multicast: dict[tuple[int, str, str, int], str] = {}
        reported_invalid_ip: set[str] = set()
        canonical_ip_by_ecu: dict[str, str] = {}

        # Validate unique IP addresses per Ethernet bus across connected ECUs
        for bus in graph.sorted_values(graph.buses):
            if bus.bus_type != "AUTOMOTIVE_ETHERNET":
                continue
            seen_bus_ips: dict[str, str] = {}
            for ecu_id in sorted(set(bus.nodes)):
                ecu = graph.ecus.get(ecu_id)
                if ecu is None or not ecu.ip_address:
                    continue
                try:
                    ip_norm = str(ipaddress.ip_address(ecu.ip_address))
                except ValueError:
                    if ecu.id not in reported_invalid_ip:
                        reported_invalid_ip.add(ecu.id)
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=ecu.id,
                                location=graph.location_of(ecu.id),
                                field="ip_address",
                                actual_value=ecu.ip_address,
                                threshold="valid_ipv4_or_ipv6",
                                dependency_chain=[
                                    {"role": "ecu", "id": ecu.id},
                                    {"role": "bus", "id": bus.id},
                                ],
                                message=(
                                    f"ECU '{ecu.id}' has invalid ip_address '{ecu.ip_address}'"
                                ),
                            )
                        )
                    continue
                canonical_ip_by_ecu[ecu.id] = ip_norm
                if ip_norm in seen_bus_ips:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=ecu.id,
                            location=graph.location_of(ecu.id),
                            field="ip_address",
                            actual_value=ip_norm,
                            threshold="unique_ip_on_bus",
                            dependency_chain=[
                                {"role": "ecu", "id": ecu.id},
                                {"role": "conflicting_ecu", "id": seen_bus_ips[ip_norm]},
                                {"role": "bus", "id": bus.id},
                            ],
                            quick_fixes=[
                                {
                                    "fix_id": "assign_ecu_ip",
                                    "label": f"Assign unique IP to {ecu.id}",
                                    "summary": (
                                        f"Assign an unused private IPv4 address to ECU '{ecu.id}'."
                                    ),
                                    "safe": True,
                                }
                            ],
                            message=(
                                f"ECU '{ecu.id}' duplicates ip_address '{ip_norm}' on Ethernet "
                                f"bus '{bus.id}' (already assigned to '{seen_bus_ips[ip_norm]}')"
                            ),
                        )
                    )
                else:
                    seen_bus_ips[ip_norm] = ecu.id

        for bind in graph.sorted_values(graph.comm_bindings):
            sb = bind.service_binding
            if sb is None:
                continue
            loc = graph.location_of(bind.id)
            svc_bus = graph.buses.get(sb.bus_ref)
            if svc_bus is not None and svc_bus.bus_type != "AUTOMOTIVE_ETHERNET":
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bind.id,
                        location=loc,
                        message=(
                            f"ServiceBinding '{bind.id}' binds '{sb.service_ref}' to non-Ethernet "
                            f"bus '{svc_bus.id}' (bus_type={svc_bus.bus_type})"
                        ),
                    )
                )

            if svc_bus is not None and svc_bus.bus_type == "AUTOMOTIVE_ETHERNET":
                if svc_bus.vlan_id is None:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.WARNING,
                            entity_id=bind.id,
                            location=loc,
                            message=(
                                f"ServiceBinding '{bind.id}' targets Ethernet bus '{svc_bus.id}' "
                                f"which has no vlan_id configured for VLAN isolation"
                            ),
                            hint="Declare vlan_id on the AUTOMOTIVE_ETHERNET NetworkBus.",
                        )
                    )
                elif sb.vlan_id != svc_bus.vlan_id:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=bind.id,
                            location=loc,
                            field="service_binding.vlan_id",
                            actual_value=sb.vlan_id,
                            threshold=svc_bus.vlan_id,
                            dependency_chain=[
                                {"role": "service_binding", "id": bind.id},
                                {"role": "bus", "id": svc_bus.id},
                            ],
                            quick_fixes=[
                                {
                                    "fix_id": "sync_binding_vlan",
                                    "label": f"Match bus VLAN ({svc_bus.vlan_id})",
                                    "summary": (
                                        f"Set service_binding.vlan_id={svc_bus.vlan_id} "
                                        f"on '{bind.id}'."
                                    ),
                                    "safe": True,
                                }
                            ],
                            message=(
                                f"ServiceBinding '{bind.id}' vlan_id={sb.vlan_id} does not match "
                                f"bus '{svc_bus.id}' vlan_id={svc_bus.vlan_id}"
                            ),
                        )
                    )

            for role_label, ecu_id in (
                ("provider", sb.provider_ecu_ref),
                *[("consumer", cid) for cid in sb.consumer_ecu_refs],
            ):
                if svc_bus is not None and ecu_id not in svc_bus.nodes:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=bind.id,
                            location=loc,
                            message=(
                                f"ServiceBinding '{bind.id}' {role_label} ECU '{ecu_id}' "
                                f"is not connected to bus '{svc_bus.id}'"
                            ),
                        )
                    )
                ecu = graph.ecus.get(ecu_id)
                if ecu is None:
                    continue
                if not ecu.ip_address:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=bind.id,
                            location=loc,
                            field="ip_address",
                            actual_value="missing",
                            threshold="valid_ipv4_or_ipv6",
                            dependency_chain=[
                                {"role": "service_binding", "id": bind.id},
                                {"role": f"{role_label}_ecu", "id": ecu.id},
                                *([{"role": "bus", "id": svc_bus.id}] if svc_bus else []),
                            ],
                            quick_fixes=[
                                {
                                    "fix_id": "assign_ecu_ip",
                                    "label": f"Assign private IP to {ecu.id}",
                                    "summary": (
                                        f"Assign an unused private IPv4 address to ECU '{ecu.id}'."
                                    ),
                                    "safe": True,
                                }
                            ],
                            message=(
                                f"ServiceBinding '{bind.id}' {role_label} ECU '{ecu.id}' "
                                f"is missing an ip_address"
                            ),
                        )
                    )
                elif ecu.id not in canonical_ip_by_ecu:
                    try:
                        canonical_ip_by_ecu[ecu.id] = str(ipaddress.ip_address(ecu.ip_address))
                    except ValueError:
                        if ecu.id not in reported_invalid_ip:
                            reported_invalid_ip.add(ecu.id)
                            findings.append(
                                Finding(
                                    rule_id=self.rule_id,
                                    severity=Severity.ERROR,
                                    entity_id=ecu.id,
                                    location=graph.location_of(ecu.id),
                                    message=(
                                        f"ECU '{ecu.id}' has invalid ip_address "
                                        f"'{ecu.ip_address}'"
                                    ),
                                )
                            )

            endpoint_host = canonical_ip_by_ecu.get(sb.provider_ecu_ref, sb.provider_ecu_ref)
            uni_key = (endpoint_host, sb.protocol, sb.port)
            if uni_key in seen_unicast:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bind.id,
                        location=loc,
                        message=(
                            f"ServiceBinding '{bind.id}' conflicts on {sb.protocol} port "
                            f"{sb.port} of provider ECU '{sb.provider_ecu_ref}' ({endpoint_host}) "
                            f"(already used by '{seen_unicast[uni_key]}')"
                        ),
                    )
                )
            else:
                seen_unicast[uni_key] = bind.id

            if sb.multicast_ip is not None:
                if sb.protocol == "TCP":
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=bind.id,
                            location=loc,
                            message=(
                                f"ServiceBinding '{bind.id}' cannot combine protocol=TCP "
                                f"with multicast_ip '{sb.multicast_ip}'"
                            ),
                        )
                    )
                try:
                    mcast_addr = ipaddress.ip_address(sb.multicast_ip)
                except ValueError:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=bind.id,
                            location=loc,
                            message=(
                                f"ServiceBinding '{bind.id}' has invalid multicast_ip "
                                f"'{sb.multicast_ip}'"
                            ),
                        )
                    )
                else:
                    if not mcast_addr.is_multicast:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=bind.id,
                                location=loc,
                                message=(
                                    f"ServiceBinding '{bind.id}' multicast_ip '{sb.multicast_ip}' "
                                    f"is not in a multicast range"
                                ),
                            )
                        )
                    mcast_norm = str(mcast_addr)
                    mkey = (sb.vlan_id, mcast_norm, sb.protocol, sb.port)
                    if mkey in seen_multicast:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=bind.id,
                                location=loc,
                                message=(
                                    f"ServiceBinding '{bind.id}' collides on multicast endpoint "
                                    f"VLAN {sb.vlan_id} {mcast_norm}:{sb.port}/{sb.protocol} "
                                    f"with '{seen_multicast[mkey]}'"
                                ),
                            )
                        )
                    else:
                        seen_multicast[mkey] = bind.id

        # ISO/SAE 21434 Cybersecurity Zoning & Cross-Zone Communication Checks
        untrusted_zones = {"external", "untrusted", "dmz", "diag_external", "public"}
        authorized_gw_types = {"CENTRAL_COMPUTE", "ZONAL", "DOMAIN"}

        for route in graph.sorted_values(graph.routings):
            src_bus = graph.buses.get(route.source_bus_ref)
            tgt_bus = graph.buses.get(route.target_bus_ref)
            if (
                src_bus is None
                or tgt_bus is None
                or not src_bus.security_zone
                or not tgt_bus.security_zone
                or src_bus.security_zone == tgt_bus.security_zone
            ):
                continue
            gw = graph.ecus.get(route.gateway_ecu_ref)
            if gw is None:
                continue
            gw_tags = {t.lower() for t in gw.tags}
            route_tags = {t.lower() for t in route.tags}
            crosses_untrusted = (
                src_bus.security_zone.lower() in untrusted_zones
                or tgt_bus.security_zone.lower() in untrusted_zones
            )
            if crosses_untrusted:
                if "firewall" not in gw_tags and "cross-zone-approved" not in route_tags:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=route.id,
                            location=graph.location_of(route.id),
                            message=(
                                f"SignalRouting '{route.id}' bridges untrusted security zone "
                                f"'{src_bus.security_zone}' -> '{tgt_bus.security_zone}' via "
                                f"ECU '{gw.id}' without 'firewall' tag or 'cross-zone-approved'"
                            ),
                            hint=(
                                "Route untrusted-zone traffic through a firewall-tagged gateway "
                                "ECU or mark the routing with tag 'cross-zone-approved'."
                            ),
                        )
                    )
            elif (
                gw.ecu_type not in authorized_gw_types
                and "firewall" not in gw_tags
                and "gateway" not in gw_tags
            ):
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=route.id,
                        location=graph.location_of(route.id),
                        message=(
                            f"SignalRouting '{route.id}' crosses security zones "
                            f"'{src_bus.security_zone}' -> '{tgt_bus.security_zone}' via "
                            f"non-gateway ECU '{gw.id}' (ecu_type={gw.ecu_type})"
                        ),
                        hint=(
                            "Use a CENTRAL_COMPUTE/ZONAL/DOMAIN gateway ECU or add a "
                            "'firewall'/'gateway' tag to the bridging ECU."
                        ),
                    )
                )

        for bind in graph.sorted_values(graph.comm_bindings):
            sb = bind.service_binding
            if sb is None:
                continue
            svc_bus = graph.buses.get(sb.bus_ref)
            svc = graph.services.get(sb.service_ref)
            if (
                svc_bus is None
                or svc is None
                or not svc_bus.security_zone
                or svc_bus.security_zone.lower() not in untrusted_zones
            ):
                continue
            if svc.asil != ASIL.QM and "cross-zone-approved" not in {t.lower() for t in bind.tags}:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bind.id,
                        location=graph.location_of(bind.id),
                        message=(
                            f"ServiceBinding '{bind.id}' exposes safety-relevant service "
                            f"'{svc.id}' ({svc.asil.value}) on untrusted security zone "
                            f"'{svc_bus.security_zone}' without 'cross-zone-approved'"
                        ),
                        hint=(
                            "Move safety-relevant services onto an internal security zone or "
                            "isolate behind an approved firewall gateway."
                        ),
                    )
                )

        return findings


class PhysicalNetworkRule(BaseRule):
    """Report partial physical mappings without affecting legacy logical-only projects."""

    rule_id: ClassVar[str] = "DRC-NET-005"
    description: ClassVar[str] = "Ethernet port usage, harness mapping and service paths."

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []

        def report(owner: str, message: str, severity: Severity = Severity.WARNING) -> None:
            findings.append(Finding(
                rule_id=self.rule_id,
                severity=severity,
                entity_id=owner,
                location=graph.location_of(owner),
                message=message,
            ))

        occupied: set[tuple[str, str]] = set()
        is_native = is_native_architecture_schema(graph.config.schema_version)
        if is_native:
            for finding in ethernet_design_findings(graph):
                message = f"{finding.code}: {finding.message}"
                report(finding.entity_id or "", message, Severity.ERROR)
        for link in graph.sorted_values(graph.ethernet_links):
            occupied.update((end.ecu_ref, end.port) for end in (link.a, link.b))
            if is_native:
                continue
            if link.harness_ref is None:
                report(link.id, f"'{link.name}' has no harness assignment.")
            elif (h := graph.harnesses.get(link.harness_ref)) is not None and not h.wires:
                report(link.id, f"'{link.name}' has no harness wires yet.")
        for ecu in graph.sorted_values(graph.ecus):
            for port in ecu.ethernet_ports:
                owner = f"{ecu.name} · {port.name}"
                if (ecu.id, port.name) not in occupied:
                    report(ecu.id, f"'{owner}' is unused.")
                elif not port.pins and not is_native:
                    report(ecu.id, f"Map connector pins for '{owner}' when available.")

        # A domain without a fixed VLAN can still carry VLAN-specific services.
        for binding in graph.sorted_values(graph.comm_bindings):
            service = binding.service_binding
            if service is None:
                continue
            bus = graph.buses.get(service.bus_ref)
            if bus is None or bus.vlan_id is not None:
                continue
            if not has_physical_members(graph, bus):
                continue
            for consumer in service.consumer_ecu_refs:
                path = physical_path(
                    graph, service.vlan_id, service.provider_ecu_ref, consumer,
                    excluded=set(bus.standby_link_refs),
                )
                if path is None:
                    report(
                        binding.id,
                        f"No path from '{service.provider_ecu_ref}' to '{consumer}' on VLAN "
                        f"{service.vlan_id}. Review switch and port VLAN filters.",
                        Severity.ERROR,
                    )
        return findings


_CLASSICAL_CAN_TRANSCEIVERS: frozenset[str] = frozenset(
    {"classical_can", "can_2_0", "can20", "high_speed_can", "can_hs", "tja1050", "tja1051"}
)


def interface_compatible_with_bus(iface: BusInterface, bus: NetworkBus) -> tuple[bool, str]:
    """Check protocol, transceiver, bitrate, and reservation compatibility (SSOT for NET02)."""
    if iface.reserved:
        return False, f"interface '{iface.id}' is marked reserved"

    if bus.bus_type == "CAN_FD":
        if iface.protocol != "CAN_FD":
            return (
                False,
                f"interface '{iface.id}' protocol '{iface.protocol}' does not support CAN_FD",
            )
        xcvr = iface.transceiver.strip().lower()
        if xcvr in _CLASSICAL_CAN_TRANSCEIVERS or (
            "classical" in xcvr and "fd" not in xcvr
        ):
            return (
                False,
                f"transceiver '{iface.transceiver}' on '{iface.id}' is classical CAN "
                "and incompatible with CAN_FD data phase",
            )
        if iface.max_bitrate_bps is not None and bus.effective_bitrate_bps > iface.max_bitrate_bps:
            return (
                False,
                f"bus arbitration rate {bus.effective_bitrate_bps} bit/s exceeds "
                f"'{iface.id}' max_bitrate_bps {iface.max_bitrate_bps}",
            )
        data_bps = bus.effective_data_bitrate_bps or bus.effective_bitrate_bps
        if iface.max_data_bitrate_bps is not None and data_bps > iface.max_data_bitrate_bps:
            return (
                False,
                f"bus data rate {data_bps} bit/s exceeds "
                f"'{iface.id}' max_data_bitrate_bps {iface.max_data_bitrate_bps}",
            )
        return True, ""

    if bus.bus_type == "CAN":
        if iface.protocol not in {"CAN", "CAN_FD"}:
            return (
                False,
                f"interface '{iface.id}' protocol '{iface.protocol}' is incompatible with CAN",
            )
    elif iface.protocol != bus.bus_type:
        return (
            False,
            f"interface '{iface.id}' protocol '{iface.protocol}' is incompatible with "
            f"{bus.bus_type}",
        )

    if iface.max_bitrate_bps is not None and bus.effective_bitrate_bps > iface.max_bitrate_bps:
        return (
            False,
            f"bus bitrate {bus.effective_bitrate_bps} bit/s exceeds "
            f"'{iface.id}' max_bitrate_bps {iface.max_bitrate_bps}",
        )
    return True, ""


class EcuBusInterfaceRule(BaseRule):
    """DRC-NET-006: Validate ECU controller/transceiver port limits and shared groups (NET02)."""

    rule_id: ClassVar[str] = "DRC-NET-006"
    description: ClassVar[str] = (
        "Verify ECUs declaring bus_interfaces have compatible, non-reserved, non-exhausted "
        "controller/transceiver ports and respect shared_group mutual exclusion."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        buses_by_ecu: dict[str, list[NetworkBus]] = {}
        for bus in graph.sorted_values(graph.buses):
            for ecu_id in sorted(set(bus.nodes)):
                buses_by_ecu.setdefault(ecu_id, []).append(bus)

        for ecu in graph.sorted_values(graph.ecus):
            if not ecu.bus_interfaces:
                continue
            loc = graph.location_of(ecu.id)
            connected = buses_by_ecu.get(ecu.id, [])
            connected_by_id = {b.id: b for b in connected}

            assigned: dict[str, BusInterface] = {}
            used_ifaces: dict[str, str] = {}
            used_shared_groups: dict[str, tuple[str, str]] = {}

            # 1. Validate explicit assigned_bus_ref bindings first
            for iface in ecu.bus_interfaces:
                if iface.assigned_bus_ref is None:
                    continue
                assigned_bus = graph.buses.get(iface.assigned_bus_ref)
                if assigned_bus is None:
                    continue
                ok, reason = interface_compatible_with_bus(iface, assigned_bus)
                if not ok:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=ecu.id,
                            location=loc,
                            field="bus_interfaces",
                            dependency_chain=[
                                {"role": "ecu", "id": ecu.id},
                                {"role": "bus", "id": assigned_bus.id},
                            ],
                            message=(
                                f"ECU '{ecu.id}' bus_interface '{iface.id}' cannot serve "
                                f"bus '{assigned_bus.id}': {reason}"
                            ),
                            hint="Assign a compatible controller/transceiver or adjust bus rate.",
                        )
                    )
                if iface.shared_group is not None:
                    prev_group = used_shared_groups.get(iface.shared_group)
                    if prev_group is not None and prev_group[0] != iface.id:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=ecu.id,
                                location=loc,
                                field="bus_interfaces",
                                message=(
                                    f"ECU '{ecu.id}' bus_interfaces '{prev_group[0]}' "
                                    f"(bus '{prev_group[1]}') and '{iface.id}' "
                                    f"(bus '{assigned_bus.id}') conflict on mutually exclusive "
                                    f"shared_group '{iface.shared_group}'"
                                ),
                                hint=(
                                    "Use a non-conflicting interface outside the shared_group."
                                ),
                            )
                        )
                    else:
                        used_shared_groups[iface.shared_group] = (iface.id, assigned_bus.id)
                assigned[assigned_bus.id] = iface
                used_ifaces[iface.id] = assigned_bus.id

            # 2. Match remaining connected buses to free compatible interfaces
            for bus in connected:
                if bus.id in assigned:
                    continue
                # Prefer exact protocol match over fallback (e.g., CAN on CAN before CAN on CAN_FD)
                free_candidates = [
                    iface
                    for iface in ecu.bus_interfaces
                    if iface.id not in used_ifaces and iface.assigned_bus_ref is None
                ]
                compatible = []
                incompat_reasons: list[str] = []
                for iface in free_candidates:
                    ok, reason = interface_compatible_with_bus(iface, bus)
                    if ok:
                        if (
                            iface.shared_group is not None
                            and iface.shared_group in used_shared_groups
                        ):
                            prev_if, prev_bus = used_shared_groups[iface.shared_group]
                            incompat_reasons.append(
                                f"{iface.id}: shared_group '{iface.shared_group}' occupied by "
                                f"{prev_if} ({prev_bus})"
                            )
                        else:
                            compatible.append(iface)
                    else:
                        incompat_reasons.append(f"{iface.id}: {reason}")

                if compatible:
                    compatible.sort(key=lambda x: (0 if x.protocol == bus.bus_type else 1, x.id))
                    chosen = compatible[0]
                    assigned[bus.id] = chosen
                    used_ifaces[chosen.id] = bus.id
                    if chosen.shared_group is not None:
                        used_shared_groups[chosen.shared_group] = (chosen.id, bus.id)
                    continue

                occupancies = [
                    f"{if_id} -> {bid}" for if_id, bid in sorted(used_ifaces.items())
                ]
                occ_str = ", ".join(occupancies) if occupancies else "none"
                detail = (
                    f" Incompatible free ports: {'; '.join(incompat_reasons)}."
                    if incompat_reasons
                    else ""
                )
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=ecu.id,
                        location=loc,
                        field="bus_interfaces",
                        actual_value=len(used_ifaces) + 1,
                        threshold=len(ecu.bus_interfaces),
                        dependency_chain=[
                            {"role": "ecu", "id": ecu.id},
                            {"role": "bus", "id": bus.id},
                            *[
                                {"role": "occupied_bus", "id": bid}
                                for bid in sorted(set(used_ifaces.values()))
                                if bid in connected_by_id
                            ],
                        ],
                        message=(
                            f"ECU '{ecu.id}' has no available compatible bus_interface for "
                            f"{bus.bus_type} bus '{bus.id}' "
                            f"({bus.effective_bitrate_kbps:g} kbps). "
                            f"Current occupancy: [{occ_str}].{detail}"
                        ),
                        hint=(
                            "Add a compatible BusInterface, migrate an existing bus, or adjust "
                            "transceiver/bitrate specifications."
                        ),
                    )
                )
        return findings


class LinScheduleConsistencyRule(BaseRule):
    """DRC-NET-007: Validate LIN master membership, schedule overruns, load, and polling (NET06)."""

    rule_id: ClassVar[str] = "DRC-NET-007"
    description: ClassVar[str] = (
        "Validate LIN master node assignment, schedule table slot timing against worst-case "
        "airtime, schedule bus utilization, and frame polling periods."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        stuffing = graph.config.analysis.can_stuffing

        for bus in graph.sorted_values(graph.buses):
            if bus.bus_type != "LIN":
                continue
            if bus.lin_master_ref is None and not bus.lin_schedule_tables:
                continue
            loc = graph.location_of(bus.id)
            bound_frames = {
                b.frame_binding.frame_ref
                for b in graph.frame_bindings_by_bus.get(bus.id, [])
                if b.frame_binding is not None
            }

            if bus.lin_master_ref is None:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bus.id,
                        location=loc,
                        field="lin_master_ref",
                        message=(
                            f"LIN bus '{bus.id}' declares schedule table(s) without "
                            "lin_master_ref"
                        ),
                        hint="Set lin_master_ref to the LIN master ECU connected to this bus.",
                    )
                )
            elif bus.lin_master_ref not in bus.nodes:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bus.id,
                        location=loc,
                        field="lin_master_ref",
                        dependency_chain=[
                            {"role": "bus", "id": bus.id},
                            {"role": "master_ecu", "id": bus.lin_master_ref},
                        ],
                        message=(
                            f"LIN bus '{bus.id}' lin_master_ref '{bus.lin_master_ref}' is not a "
                            "member of bus.nodes"
                        ),
                        hint="Add the master ECU to bus.nodes or select an attached master ECU.",
                    )
                )

            warn_t = (
                bus.max_bus_load_warn
                if bus.max_bus_load_warn is not None
                else graph.config.drc.default_bus_load_warn
            )
            err_t = (
                bus.max_bus_load_error
                if bus.max_bus_load_error is not None
                else graph.config.drc.default_bus_load_error
            )

            metrics_list = compute_lin_schedule_metrics(graph, bus, can_stuffing=stuffing)
            for tbl, metrics in zip(bus.lin_schedule_tables, metrics_list, strict=True):
                if not tbl.slots:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.WARNING,
                            entity_id=bus.id,
                            location=loc,
                            field="lin_schedule_tables",
                            message=(
                                f"LIN bus '{bus.id}' schedule table '{tbl.id}' has no slots"
                            ),
                        )
                    )
                    continue

                for slot_m, slot in zip(metrics.slots, tbl.slots, strict=True):
                    if slot.slot_type != "diagnostic" and slot.frame_ref is None:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=bus.id,
                                location=loc,
                                field="lin_schedule_tables",
                                message=(
                                    f"LIN bus '{bus.id}' schedule '{tbl.id}' slot {slot_m.index} "
                                    f"({slot.slot_type}) is missing frame_ref"
                                ),
                            )
                        )
                    elif slot.frame_ref is not None and slot.frame_ref not in bound_frames:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=bus.id,
                                location=loc,
                                field="lin_schedule_tables",
                                dependency_chain=[
                                    {"role": "bus", "id": bus.id},
                                    {"role": "frame", "id": slot.frame_ref},
                                ],
                                message=(
                                    f"LIN bus '{bus.id}' schedule '{tbl.id}' slot {slot_m.index} "
                                    f"references frame '{slot.frame_ref}' not bound to '{bus.id}'"
                                ),
                            )
                        )
                    if slot_m.overrun:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=bus.id,
                                location=loc,
                                field="lin_schedule_tables",
                                actual_value=slot_m.delay_ms,
                                threshold=round(slot_m.c_worst_ms, 3),
                                message=(
                                    f"LIN bus '{bus.id}' schedule '{tbl.id}' slot {slot_m.index} "
                                    f"delay_ms={slot_m.delay_ms:g} ms is shorter than worst-case "
                                    f"frame airtime {slot_m.c_worst_ms:.3f} ms"
                                ),
                                hint="Increase slot delay_ms above worst-case frame airtime.",
                            )
                        )

                if metrics.utilization_worst > err_t:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=bus.id,
                            location=loc,
                            field="lin_schedule_tables",
                            actual_value=round(metrics.utilization_worst * 100.0, 2),
                            threshold=round(err_t * 100.0, 2),
                            message=(
                                f"LIN bus '{bus.id}' schedule '{tbl.id}' worst-case utilization "
                                f"{metrics.utilization_worst * 100:.1f}% exceeds error threshold "
                                f"{err_t * 100:.1f}%"
                            ),
                            hint="Increase slot delays or move frames to a lower-rate table.",
                        )
                    )
                elif metrics.utilization_worst > warn_t:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.WARNING,
                            entity_id=bus.id,
                            location=loc,
                            field="lin_schedule_tables",
                            actual_value=round(metrics.utilization_worst * 100.0, 2),
                            threshold=round(warn_t * 100.0, 2),
                            message=(
                                f"LIN bus '{bus.id}' schedule '{tbl.id}' worst-case utilization "
                                f"{metrics.utilization_worst * 100:.1f}% exceeds warning threshold "
                                f"{warn_t * 100:.1f}%"
                            ),
                        )
                    )

                for fid, polling_ms in sorted(metrics.frame_polling_ms.items()):
                    frm = graph.frames.get(fid)
                    if frm is None or frm.cycle_time_ms is None:
                        continue
                    if polling_ms > frm.cycle_time_ms + 1e-6:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=bus.id,
                                location=loc,
                                field="lin_schedule_tables",
                                actual_value=round(polling_ms, 3),
                                threshold=round(frm.cycle_time_ms, 3),
                                dependency_chain=[
                                    {"role": "bus", "id": bus.id},
                                    {"role": "frame", "id": fid},
                                ],
                                message=(
                                    f"LIN bus '{bus.id}' schedule '{tbl.id}' polls frame '{fid}' "
                                    f"every {polling_ms:g} ms, exceeding frame target cycle_time_ms"
                                    f" ({frm.cycle_time_ms:g} ms)"
                                ),
                                hint=(
                                    "Insert additional slot occurrences for this frame or relax "
                                    "its cycle_time_ms."
                                ),
                            )
                        )
        return findings


class GatewayRoutingIntegrityRule(BaseRule):
    """DRC-NET-008: Validate gateway reachability, loops, duplicate senders, and conversions."""

    rule_id: ClassVar[str] = "DRC-NET-008"
    description: ClassVar[str] = (
        "Detect gateway routing loops, unreachable source/target buses, duplicate senders on "
        "the target bus, and undefined conversion rules when signal representations differ."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        if not graph.routings:
            return findings

        # Map (bus_id, signal_id) -> list of non-gateway TX frame binding IDs
        tx_by_bus_sig: dict[tuple[str, str], list[tuple[str, str]]] = {}
        for bind in graph.sorted_values(graph.comm_bindings):
            fb = bind.frame_binding
            if fb is None:
                continue
            frm = graph.frames.get(fb.frame_ref)
            if frm is None:
                continue
            for m in frm.signals:
                tx_by_bus_sig.setdefault((fb.bus_ref, m.signal_ref), []).append(
                    (fb.tx_ecu_ref, bind.id)
                )

        # Build per-signal directed routing graphs to detect cycles (loops)
        route_graphs: dict[str, nx.DiGraph[str]] = {}
        routes_by_target: dict[tuple[str, str], list[str]] = {}

        for route in graph.sorted_values(graph.routings):
            loc = graph.location_of(route.id)
            src_bus = graph.buses.get(route.source_bus_ref)
            tgt_bus = graph.buses.get(route.target_bus_ref)
            gw_id = route.gateway_ecu_ref

            if src_bus is not None and gw_id not in src_bus.nodes:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=route.id,
                        location=loc,
                        field="source_bus_ref",
                        dependency_chain=[
                            {"role": "routing", "id": route.id},
                            {"role": "gateway_ecu", "id": gw_id},
                            {"role": "source_bus", "id": src_bus.id},
                        ],
                        message=(
                            f"SignalRouting '{route.id}' gateway ECU '{gw_id}' is not connected "
                            f"to source bus '{src_bus.id}'"
                        ),
                    )
                )
            if tgt_bus is not None and gw_id not in tgt_bus.nodes:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=route.id,
                        location=loc,
                        field="target_bus_ref",
                        dependency_chain=[
                            {"role": "routing", "id": route.id},
                            {"role": "gateway_ecu", "id": gw_id},
                            {"role": "target_bus", "id": tgt_bus.id},
                        ],
                        message=(
                            f"SignalRouting '{route.id}' gateway ECU '{gw_id}' cannot reach "
                            f"target bus '{tgt_bus.id}' (gateway not attached)"
                        ),
                    )
                )

            sig_keys: list[str] = []
            if route.signal_ref is not None:
                sig_keys.append(route.signal_ref)
            elif route.frame_ref is not None and route.frame_ref in graph.frames:
                sig_keys.extend(m.signal_ref for m in graph.frames[route.frame_ref].signals)

            for sig_id in sig_keys:
                dg = route_graphs.setdefault(sig_id, nx.DiGraph())
                dg.add_edge(route.source_bus_ref, route.target_bus_ref, route_id=route.id)
                routes_by_target.setdefault((route.target_bus_ref, sig_id), []).append(route.id)

                # Check duplicate sender on target bus: non-gateway TX ECU already sending sig_id
                existing_tx = [
                    (tx_ecu, bid)
                    for tx_ecu, bid in tx_by_bus_sig.get((route.target_bus_ref, sig_id), [])
                    if tx_ecu != gw_id
                ]
                if existing_tx:
                    other_ecu, other_bind = existing_tx[0]
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=route.id,
                            location=loc,
                            field="target_bus_ref",
                            dependency_chain=[
                                {"role": "routing", "id": route.id},
                                {"role": "conflicting_binding", "id": other_bind},
                                {"role": "target_bus", "id": route.target_bus_ref},
                            ],
                            message=(
                                f"SignalRouting '{route.id}' duplicates signal '{sig_id}' on "
                                f"target bus '{route.target_bus_ref}' (already transmitted by "
                                f"ECU '{other_ecu}' via '{other_bind}')"
                            ),
                            hint="Remove duplicate sender or route to a distinct target bus.",
                        )
                    )

            # Check undefined conversion when target frame transforms signal or crosses DLC bounds
            if not (route.conversion and route.conversion.strip()):
                src_frm = graph.frames.get(route.frame_ref) if route.frame_ref else None
                tgt_frm = (
                    graph.frames.get(route.target_frame_ref) if route.target_frame_ref else None
                )
                if (
                    route.signal_ref is not None
                    and tgt_frm is not None
                    and tgt_frm.signals
                    and all(m.signal_ref != route.signal_ref for m in tgt_frm.signals)
                ):
                    src_sig = graph.signals.get(route.signal_ref)
                    tgt_sigs = [
                        graph.signals[m.signal_ref]
                        for m in tgt_frm.signals
                        if m.signal_ref in graph.signals
                    ]
                    if src_sig is not None and any(
                        ts.datatype != src_sig.datatype
                        or ts.scale != src_sig.scale
                        or ts.offset != src_sig.offset
                        or ts.bit_length != src_sig.bit_length
                        for ts in tgt_sigs
                    ):
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=route.id,
                                location=loc,
                                field="conversion",
                                message=(
                                    f"SignalRouting '{route.id}' forwards '{route.signal_ref}' "
                                    f"into '{tgt_frm.id}' with differing signal representation "
                                    "but omits 'conversion'"
                                ),
                                hint=(
                                    "Specify a conversion descriptor (e.g., scale/offset/enum "
                                    "mapping) on the SignalRouting."
                                ),
                            )
                        )
                elif (
                    src_frm is not None
                    and tgt_frm is not None
                    and src_frm.dlc > tgt_frm.dlc
                ):
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=route.id,
                            location=loc,
                            field="conversion",
                            message=(
                                f"SignalRouting '{route.id}' maps '{src_frm.id}' "
                                f"(dlc={src_frm.dlc}) to smaller '{tgt_frm.id}' "
                                f"(dlc={tgt_frm.dlc}) without an explicit 'conversion' rule"
                            ),
                            hint="Define a conversion/truncation mapping on SignalRouting.",
                        )
                    )

        # Duplicate routes targeting the same (target_bus_ref, signal_id)
        for (tgt_bus_id, sig_id), rids in sorted(routes_by_target.items()):
            if len(rids) > 1:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=rids[1],
                        location=graph.location_of(rids[1]),
                        field="target_bus_ref",
                        dependency_chain=[
                            {"role": "routing", "id": rid} for rid in rids
                        ],
                        message=(
                            f"Duplicate gateway routes {rids} forward signal '{sig_id}' onto "
                            f"target bus '{tgt_bus_id}'"
                        ),
                        hint="Keep at most one active gateway sender per signal on a target bus.",
                    )
                )

        # Routing loops per signal
        for sig_id, dg in sorted(route_graphs.items()):
            for cycle in sorted(nx.simple_cycles(dg)):
                cycle_edges = [
                    dg[cycle[i]][cycle[(i + 1) % len(cycle)]]["route_id"]
                    for i in range(len(cycle))
                ]
                first_route = sorted(cycle_edges)[0]
                loop_path = " -> ".join([*cycle, cycle[0]])
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=first_route,
                        location=graph.location_of(first_route),
                        field="target_bus_ref",
                        dependency_chain=[
                            {"role": "routing", "id": rid} for rid in sorted(cycle_edges)
                        ],
                        message=(
                            f"Gateway routing loop detected for signal '{sig_id}': {loop_path} "
                            f"(routes: {', '.join(sorted(cycle_edges))})"
                        ),
                        hint="Break the forwarding cycle so messages cannot loop across buses.",
                    )
                )

        return findings
