"""Hardware, topology, and power distribution Design Rule Checks (DRC-HW-*, DRC-PWR-*)."""

from __future__ import annotations

from typing import ClassVar

from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import parse_port_ref

_BUS_TYPE_ALLOWED_PIN_ROLES: dict[str, frozenset[str]] = {
    "CAN": frozenset({"CAN_H", "CAN_L"}),
    "CAN_FD": frozenset({"CAN_H", "CAN_L"}),
    "LIN": frozenset({"LIN"}),
    "AUTOMOTIVE_ETHERNET": frozenset({"ETH_100BASE_T1", "ETH_1000BASE_T1"}),
}


class PinCapabilityMatchRule(BaseRule):
    """DRC-HW-001: Verify ECU pin electrical capability and current limits match bindings."""

    rule_id: ClassVar[str] = "DRC-HW-001"
    description: ClassVar[str] = (
        "Verify PinoutMapping roles match physical pin capabilities, bus bindings use "
        "compatible transceiver pin roles, and load currents stay within pin.max_current_a."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        for pinout in graph.sorted_values(graph.pinouts):
            loc = graph.location_of(pinout.id)
            pin = graph.get_pin(pinout.ecu_ref, pinout.connector_id, pinout.pin)
            if pin is None:
                continue

            if pin.role != pinout.expected_role:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=pinout.id,
                        location=loc,
                        message=(
                            f"PinoutMapping '{pinout.id}' expects role '{pinout.expected_role}', "
                            f"but '{pinout.ecu_ref}.{pinout.connector_id}.{pinout.pin}' "
                            f"has physical role '{pin.role}'"
                        ),
                    )
                )

            if pinout.logical_ref.startswith("bus:"):
                bus = graph.buses.get(pinout.logical_ref)
                if bus is not None:
                    allowed = _BUS_TYPE_ALLOWED_PIN_ROLES.get(bus.bus_type, frozenset())
                    if pin.role not in allowed:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=pinout.id,
                                location=loc,
                                message=(
                                    f"PinoutMapping '{pinout.id}' binds {bus.bus_type} bus "
                                    f"'{bus.id}' to incompatible pin role '{pin.role}' "
                                    f"(allowed: {sorted(allowed)})"
                                ),
                            )
                        )
                    if pinout.ecu_ref not in bus.nodes:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=pinout.id,
                                location=loc,
                                message=(
                                    f"PinoutMapping '{pinout.id}' binds ECU '{pinout.ecu_ref}' "
                                    f"to bus '{bus.id}', but '{pinout.ecu_ref}' is not listed "
                                    f"in '{bus.id}.nodes'"
                                ),
                            )
                        )

            if pinout.load_current_a is not None and pinout.load_current_a > 0.0:
                if pin.max_current_a is None:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=pinout.id,
                            location=loc,
                            message=(
                                f"PinoutMapping '{pinout.id}' specifies load_current_a="
                                f"{pinout.load_current_a:g}A, but physical pin "
                                f"'{pinout.ecu_ref}.{pinout.connector_id}.{pinout.pin}' "
                                f"has no max_current_a declared"
                            ),
                        )
                    )
                elif pinout.load_current_a > pin.max_current_a:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=pinout.id,
                            location=loc,
                            message=(
                                f"PinoutMapping '{pinout.id}' load {pinout.load_current_a:g}A "
                                f"exceeds pin '{pinout.ecu_ref}.{pinout.connector_id}."
                                f"{pinout.pin}' rating of {pin.max_current_a:g}A"
                            ),
                        )
                    )

        return findings


class FuseAndPowerBudgetRule(BaseRule):
    """DRC-PWR-001: Verify downstream current load stays within derated FuseChannel rating."""

    rule_id: ClassVar[str] = "DRC-PWR-001"
    description: ClassVar[str] = (
        "Sum max_current_a of all downstream ECUs fed by each FuseChannel and verify it "
        "does not exceed rated_current_a * derating_factor (default 0.8)."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        loads: dict[str, list[tuple[str, float]]] = {}

        for ecu in graph.sorted_values(graph.ecus):
            if ecu.power_in is not None:
                loads.setdefault(ecu.power_in.source_ref, []).append(
                    (ecu.id, ecu.power_in.max_current_a)
                )

        default_derating = graph.config.drc.default_fuse_derating
        for ch in graph.sorted_values(graph.fuse_channels):
            consumers = loads.get(ch.id, [])
            total_a = sum(curr for _, curr in consumers)
            derating = ch.derating_factor if ch.derating_factor is not None else default_derating
            max_allowed = ch.rated_current_a * derating
            if total_a > max_allowed:
                consumer_desc = ", ".join(f"{eid} ({c:g}A)" for eid, c in consumers)
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=ch.id,
                        location=graph.location_of(ch.id),
                        message=(
                            f"FuseChannel '{ch.id}' total load {total_a:g}A exceeds derated "
                            f"limit {max_allowed:g}A (rated {ch.rated_current_a:g}A * "
                            f"{derating:g}); consumers: {consumer_desc}"
                        ),
                        hint="Increase fuse rating/wire gauge or split loads across channels.",
                    )
                )

        return findings


class WakeupPathConsistencyRule(BaseRule):
    """DRC-HW-002: Verify standby-active FunctionalChains run over wake-capable hardware."""

    rule_id: ClassVar[str] = "DRC-HW-002"
    description: ClassVar[str] = (
        "For FunctionalChains marked active_in_standby=true, verify all participating ECUs, "
        "communication buses, and upstream fuse channels have wake_capable=true."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []

        frames_by_sig: dict[str, set[str]] = {}
        for frm in graph.sorted_values(graph.frames):
            for m in frm.signals:
                frames_by_sig.setdefault(m.signal_ref, set()).add(frm.id)

        for chain in graph.sorted_values(graph.chains):
            if not chain.active_in_standby:
                continue

            chain_loc = graph.location_of(chain.id)
            comp_ids: set[str] = set()
            iface_ids: set[str] = set()
            for step in chain.steps:
                src_comp, _, _ = parse_port_ref(step.from_port)
                dst_comp, _, _ = parse_port_ref(step.to_port)
                comp_ids.add(src_comp)
                comp_ids.add(dst_comp)
                iface_ids.add(step.interface)

            ecu_ids: set[str] = set()
            for cid in sorted(comp_ids):
                for alloc in graph.allocations_by_component.get(cid, []):
                    ecu_ids.add(alloc.ecu_ref)

            bus_ids: set[str] = set()
            for iface in sorted(iface_ids):
                if iface.startswith("sig:"):
                    for fid in frames_by_sig.get(iface, set()):
                        for bind in graph.frame_bindings_by_frame.get(fid, []):
                            if bind.frame_binding is not None:
                                bus_ids.add(bind.frame_binding.bus_ref)
                    for route in graph.sorted_values(graph.routings):
                        if route.signal_ref == iface or (
                            route.frame_ref is not None
                            and route.frame_ref in frames_by_sig.get(iface, set())
                        ):
                            bus_ids.add(route.source_bus_ref)
                            bus_ids.add(route.target_bus_ref)
                            ecu_ids.add(route.gateway_ecu_ref)
                elif iface.startswith("svc:"):
                    for bind in graph.sorted_values(graph.comm_bindings):
                        sb = bind.service_binding
                        if sb is not None and sb.service_ref == iface:
                            bus_ids.add(sb.bus_ref)

            for ecu_id in sorted(ecu_ids):
                ecu = graph.ecus.get(ecu_id)
                if ecu is None:
                    continue
                if not ecu.wake_capable:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=chain.id,
                            location=chain_loc,
                            message=(
                                f"Standby-active chain '{chain.id}' depends on ECU '{ecu.id}', "
                                f"which has wake_capable=false"
                            ),
                        )
                    )
                if ecu.power_in is not None:
                    ch = graph.fuse_channels.get(ecu.power_in.source_ref)
                    if ch is not None and not ch.wake_capable:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=chain.id,
                                location=chain_loc,
                                message=(
                                    f"Standby-active chain '{chain.id}' ECU '{ecu.id}' is powered "
                                    f"by FuseChannel '{ch.id}', which has wake_capable=false"
                                ),
                            )
                        )

            for bus_id in sorted(bus_ids):
                bus = graph.buses.get(bus_id)
                if bus is not None and not bus.wake_capable:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=chain.id,
                            location=chain_loc,
                            message=(
                                f"Standby-active chain '{chain.id}' communicates over bus "
                                f"'{bus.id}', which has wake_capable=false"
                            ),
                        )
                    )

        return findings
