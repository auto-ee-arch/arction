"""Network & communication Design Rule Checks (DRC-NET-001..005)."""

from __future__ import annotations

import ipaddress
from dataclasses import dataclass
from typing import ClassVar, Literal

from arction.analysis.latency import compute_frame_tx_time_ms
from arction.core.ethernet import ethernet_design_findings, has_physical_members, physical_path
from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema
from arction.core.resource_reports import assess_graph_io
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import ASIL
from arction.schema.interfaces import Frame
from arction.schema.topology import NetworkBus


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
            period = frame.effective_period_ms()
            stuffing = graph.config.analysis.can_stuffing
            worst_ratio += (
                _frame_airtime_ms(frame, bus, worst_case=True, can_stuffing=stuffing) / period
            )
            nominal_ratio += (
                _frame_airtime_ms(frame, bus, worst_case=False, can_stuffing=stuffing)
                * _nominal_frame_duty_factor(frame)
                / period
            )
            count += 1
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
            max_bits = frame.dlc * 8
            bit_owners: dict[int, list[str]] = {}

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
                    bit_owners.setdefault(bit, []).append(sig.id)

            pair_bits: dict[tuple[str, str], list[int]] = {}
            for bit, owners in sorted(bit_owners.items()):
                if len(owners) < 2:
                    continue
                unique_owners = sorted(set(owners))
                for i in range(len(unique_owners)):
                    for j in range(i + 1, len(unique_owners)):
                        pair = (unique_owners[i], unique_owners[j])
                        pair_bits.setdefault(pair, []).append(bit)

            for (sig_a, sig_b), colliding in sorted(pair_bits.items()):
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=self.default_severity,
                        entity_id=frame.id,
                        location=frame_loc,
                        message=(
                            f"Frame '{frame.id}' has overlapping signals '{sig_a}' and '{sig_b}' "
                            f"on bit(s) {sorted(colliding)}"
                        ),
                        hint="Adjust start_bit or byte_order so each bit has at most one signal.",
                    )
                )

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
        # A local hardware input supplies only its own port. It cannot source the
        # same signal for a second software input or bridge a network route.
        hardware_inputs = {}
        if is_native_architecture_schema(graph.config.schema_version) and graph.io_allocations:
            hardware_inputs = {
                alloc.port_ref: alloc.channel_type
                for alloc in assess_graph_io(graph).valid_allocations
                if alloc.channel_type.direction == "in"
            }
        for comp in graph.sorted_values(graph.components):
            for port in comp.outputs:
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
