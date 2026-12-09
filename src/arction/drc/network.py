"""Network & communication Design Rule Checks (DRC-NET-001..004)."""

from __future__ import annotations

import ipaddress
from dataclasses import dataclass
from typing import ClassVar, Literal

from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity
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
    """Computed bus utilization metrics for a CAN / CAN-FD / LIN bus."""

    bus_id: str
    bus_name: str
    bus_type: str
    frame_count: int
    load_ratio: float
    warn_threshold: float
    error_threshold: float

    @property
    def load_percent(self) -> float:
        return self.load_ratio * 100.0


def _frame_airtime_ms(frame: Frame, bus: NetworkBus) -> float:
    """Estimate worst-case frame airtime in ms including ~1.2x bit-stuffing overhead."""
    if bus.bus_type == "CAN":
        overhead = 67 if frame.is_extended else 47
        stuffed_bits = (overhead + 8 * frame.dlc) * 1.2
        return stuffed_bits / float(bus.bitrate_kbps)
    if bus.bus_type == "CAN_FD":
        arb_bits = 49 if frame.is_extended else 29
        data_bits = (27 + 8 * frame.dlc) * 1.2
        data_kbps = float(bus.data_bitrate_kbps or bus.bitrate_kbps)
        return (arb_bits + 3) / float(bus.bitrate_kbps) + data_bits / data_kbps
    # LIN
    return ((44 + 10 * frame.dlc) * 1.4) / float(bus.bitrate_kbps)


def compute_bus_loads(graph: ArchitectureGraph) -> dict[str, BusLoadResult]:
    """Compute bus load ratios for all CAN / CAN-FD / LIN buses in `graph`."""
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
        total_ratio = 0.0
        count = 0
        for bind in bindings:
            fb = bind.frame_binding
            if fb is None:
                continue
            frame = graph.frames.get(fb.frame_ref)
            if frame is None:
                continue
            airtime = _frame_airtime_ms(frame, bus)
            total_ratio += airtime / frame.effective_period_ms()
            count += 1
        results[bus.id] = BusLoadResult(
            bus_id=bus.id,
            bus_name=bus.name,
            bus_type=bus.bus_type,
            frame_count=count,
            load_ratio=total_ratio,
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
            if res.load_ratio > res.error_threshold:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bus_id,
                        location=loc,
                        message=(
                            f"Bus '{bus_id}' ({res.bus_type}) load is {res.load_percent:.1f}%, "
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
                        message=(
                            f"Bus '{bus_id}' ({res.bus_type}) load is {res.load_percent:.1f}%, "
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
        "requires a signal with no deployed producer or bus/gateway routing path."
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
        for comp in graph.sorted_values(graph.components):
            for port in comp.outputs:
                if port.interface_ref.startswith("sig:"):
                    producers.setdefault(port.interface_ref, []).append(comp.id)
            for port in comp.inputs:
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
        # 1. Direct frame binding from a producer ECU to dst_ecu
        tx_buses: set[str] = set()
        for fid in sig_frames:
            for bind in graph.frame_bindings_by_frame.get(fid, []):
                fb = bind.frame_binding
                if fb is None:
                    continue
                if fb.tx_ecu_ref in prod_ecus:
                    tx_buses.add(fb.bus_ref)
                    if dst_ecu in fb.rx_ecu_refs:
                        return True

        # 2. Gateway SignalRouting from producer's bus(es) to dst_ecu's bus(es) (or gateway itself)
        dst_buses = buses_by_ecu.get(dst_ecu, set())
        prod_buses = set(tx_buses)
        for p_ecu in prod_ecus:
            prod_buses.update(buses_by_ecu.get(p_ecu, set()))

        for route in graph.sorted_values(graph.routings):
            matches_sig = route.signal_ref == sig_id or (
                route.frame_ref is not None and route.frame_ref in sig_frames
            )
            if not matches_sig:
                continue
            src_ok = route.source_bus_ref in prod_buses or route.gateway_ecu_ref in prod_ecus
            dst_ok = route.target_bus_ref in dst_buses or route.gateway_ecu_ref == dst_ecu
            if src_ok and dst_ok:
                return True
        return False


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

        for bind in graph.sorted_values(graph.comm_bindings):
            sb = bind.service_binding
            if sb is None:
                continue
            loc = graph.location_of(bind.id)
            bus = graph.buses.get(sb.bus_ref)
            if bus is not None and bus.bus_type != "AUTOMOTIVE_ETHERNET":
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bind.id,
                        location=loc,
                        message=(
                            f"ServiceBinding '{bind.id}' binds '{sb.service_ref}' to non-Ethernet "
                            f"bus '{bus.id}' (bus_type={bus.bus_type})"
                        ),
                    )
                )

            if bus is not None and bus.vlan_id is not None and sb.vlan_id != bus.vlan_id:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bind.id,
                        location=loc,
                        message=(
                            f"ServiceBinding '{bind.id}' vlan_id={sb.vlan_id} does not match "
                            f"bus '{bus.id}' vlan_id={bus.vlan_id}"
                        ),
                    )
                )

            for role_label, ecu_id in (
                ("provider", sb.provider_ecu_ref),
                *[("consumer", cid) for cid in sb.consumer_ecu_refs],
            ):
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
                            message=(
                                f"ServiceBinding '{bind.id}' {role_label} ECU '{ecu.id}' "
                                f"is missing an ip_address"
                            ),
                        )
                    )
                else:
                    try:
                        ipaddress.ip_address(ecu.ip_address)
                    except ValueError:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=ecu.id,
                                location=graph.location_of(ecu.id),
                                message=(
                                    f"ECU '{ecu.id}' has invalid ip_address '{ecu.ip_address}'"
                                ),
                            )
                        )

            uni_key = (sb.provider_ecu_ref, sb.protocol, sb.port)
            if uni_key in seen_unicast:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=bind.id,
                        location=loc,
                        message=(
                            f"ServiceBinding '{bind.id}' conflicts on {sb.protocol} port "
                            f"{sb.port} of provider ECU '{sb.provider_ecu_ref}' "
                            f"(already used by '{seen_unicast[uni_key]}')"
                        ),
                    )
                )
            else:
                seen_unicast[uni_key] = bind.id

            if sb.multicast_ip is not None:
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
                    mkey = (sb.vlan_id, sb.multicast_ip, sb.protocol, sb.port)
                    if mkey in seen_multicast:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=bind.id,
                                location=loc,
                                message=(
                                    f"ServiceBinding '{bind.id}' collides on multicast endpoint "
                                    f"VLAN {sb.vlan_id} {sb.multicast_ip}:{sb.port}/{sb.protocol} "
                                    f"with '{seen_multicast[mkey]}'"
                                ),
                            )
                        )
                    else:
                        seen_multicast[mkey] = bind.id

        return findings
