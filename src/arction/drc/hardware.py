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

_PORT_DIRECTION_ALLOWED_PIN_ROLES: dict[str, frozenset[str]] = {
    "in": frozenset({"GPIO_IN", "ADC_IN"}),
    "out": frozenset({"HSD_OUT", "LSD_OUT", "GPIO_OUT", "PWM_OUT"}),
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
                    if pin.role == "ETH_100BASE_T1" and bus.bitrate_kbps > 100_000:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=pinout.id,
                                location=loc,
                                message=(
                                    f"PinoutMapping '{pinout.id}' binds {bus.bitrate_kbps} kbps "
                                    f"Ethernet bus '{bus.id}' to 100 Mbps pin role 'ETH_100BASE_T1'"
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
            else:
                comp_id, direction, _ = parse_port_ref(pinout.logical_ref)
                comp_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(comp_id, [])}
                if comp_ecus and pinout.ecu_ref not in comp_ecus:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=pinout.id,
                            location=loc,
                            message=(
                                f"PinoutMapping '{pinout.id}' binds port '{pinout.logical_ref}' "
                                f"on ECU '{pinout.ecu_ref}', but '{comp_id}' is allocated to "
                                f"{sorted(comp_ecus)}"
                            ),
                        )
                    )
                allowed_io = _PORT_DIRECTION_ALLOWED_PIN_ROLES.get(direction, frozenset())
                if pin.role not in allowed_io:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=pinout.id,
                            location=loc,
                            message=(
                                f"PinoutMapping '{pinout.id}' binds '{direction}' port "
                                f"'{pinout.logical_ref}' to incompatible pin role '{pin.role}' "
                                f"(allowed: {sorted(allowed_io)})"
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
            for pwr in (ecu.power_in, ecu.power_in_redundant):
                if pwr is not None:
                    loads.setdefault(pwr.source_ref, []).append((ecu.id, pwr.max_current_a))

        default_derating = graph.config.drc.default_fuse_derating
        ch_to_domain = {
            ch.id: pdom
            for pdom in graph.sorted_values(graph.power_domains)
            for ch in pdom.channels
        }

        for ecu in graph.sorted_values(graph.ecus):
            for pwr in (ecu.power_in, ecu.power_in_redundant):
                if pwr is None:
                    continue
                parent_dom = ch_to_domain.get(pwr.source_ref)
                if (
                    parent_dom is not None
                    and abs(pwr.nominal_voltage_v - parent_dom.supply_voltage_v) > 1e-6
                ):
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=ecu.id,
                            location=graph.location_of(ecu.id),
                            message=(
                                f"ECU '{ecu.id}' nominal_voltage_v={pwr.nominal_voltage_v:g}V "
                                f"does not match PowerDomain '{parent_dom.id}' "
                                f"supply_voltage_v={parent_dom.supply_voltage_v:g}V"
                            ),
                        )
                    )

        for ch in graph.sorted_values(graph.fuse_channels):
            consumers = loads.get(ch.id, [])
            total_a = sum(curr for _, curr in consumers)
            derating = ch.derating_factor if ch.derating_factor is not None else default_derating
            max_allowed = ch.rated_current_a * derating
            if total_a > max_allowed + 1e-9:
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

        for pdom in graph.sorted_values(graph.power_domains):
            if pdom.host_ecu_ref is None:
                continue
            host_ecu = graph.ecus.get(pdom.host_ecu_ref)
            if host_ecu is None or host_ecu.power_in is None:
                continue
            dom_total = sum(
                curr
                for ch in pdom.channels
                for _, curr in loads.get(ch.id, [])
            )
            if dom_total > host_ecu.power_in.max_current_a + 1e-9:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=pdom.id,
                        location=graph.location_of(pdom.id),
                        message=(
                            f"PowerDomain '{pdom.id}' aggregate downstream load {dom_total:g}A "
                            f"exceeds host ECU '{host_ecu.id}' power_in.max_current_a "
                            f"({host_ecu.power_in.max_current_a:g}A)"
                        ),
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

        ch_to_domain = {
            ch.id: pdom
            for pdom in graph.sorted_values(graph.power_domains)
            for ch in pdom.channels
        }

        standby_triggers = graph.standby_active_chains()
        for chain in graph.sorted_values(graph.chains):
            reasons = standby_triggers.get(chain.id)
            if not reasons:
                continue
            trigger_note = f" (active via {', '.join(reasons)})"

            chain_loc = graph.location_of(chain.id)
            ecu_ids: set[str] = set()
            bus_ids: set[str] = set()

            for step in chain.steps:
                src_comp, _, _ = parse_port_ref(step.from_port)
                dst_comp, _, _ = parse_port_ref(step.to_port)
                src_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(src_comp, [])}
                dst_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(dst_comp, [])}
                ecu_ids.update(src_ecus)
                ecu_ids.update(dst_ecus)

                # Intra-ECU step does not require external bus wakeup
                if src_ecus and dst_ecus and (src_ecus & dst_ecus):
                    continue

                iface = step.interface
                if iface.startswith("sig:"):
                    step_fids = frames_by_sig.get(iface, set())
                    for fid in step_fids:
                        for bind in graph.frame_bindings_by_frame.get(fid, []):
                            fb = bind.frame_binding
                            if fb is None:
                                continue
                            if (
                                not src_ecus
                                or not dst_ecus
                                or fb.tx_ecu_ref in src_ecus
                                or bool(dst_ecus & set(fb.rx_ecu_refs))
                            ):
                                bus_ids.add(fb.bus_ref)
                    for route in graph.sorted_values(graph.routings):
                        if route.signal_ref == iface or (
                            route.frame_ref is not None and route.frame_ref in step_fids
                        ):
                            src_b = graph.buses.get(route.source_bus_ref)
                            tgt_b = graph.buses.get(route.target_bus_ref)
                            touches_chain = (
                                not src_ecus
                                or not dst_ecus
                                or (src_b is not None and bool(src_ecus & set(src_b.nodes)))
                                or (tgt_b is not None and bool(dst_ecus & set(tgt_b.nodes)))
                                or route.gateway_ecu_ref in (src_ecus | dst_ecus)
                            )
                            if touches_chain:
                                bus_ids.add(route.source_bus_ref)
                                bus_ids.add(route.target_bus_ref)
                                ecu_ids.add(route.gateway_ecu_ref)
                elif iface.startswith("svc:"):
                    for bind in graph.sorted_values(graph.comm_bindings):
                        sb = bind.service_binding
                        if sb is None or sb.service_ref != iface:
                            continue
                        participants = {sb.provider_ecu_ref, *sb.consumer_ecu_refs}
                        if not src_ecus or not dst_ecus or (participants & (src_ecus | dst_ecus)):
                            bus_ids.add(sb.bus_ref)

            # Traverse upstream PowerDomain.host_ecu_ref chain for power-tree wakeup
            frontier = list(ecu_ids)
            while frontier:
                cur_id = frontier.pop()
                cur_ecu = graph.ecus.get(cur_id)
                if cur_ecu is None:
                    continue
                for pwr in (cur_ecu.power_in, cur_ecu.power_in_redundant):
                    if pwr is None:
                        continue
                    parent_dom = ch_to_domain.get(pwr.source_ref)
                    if (
                        parent_dom is not None
                        and parent_dom.host_ecu_ref is not None
                        and parent_dom.host_ecu_ref not in ecu_ids
                    ):
                        ecu_ids.add(parent_dom.host_ecu_ref)
                        frontier.append(parent_dom.host_ecu_ref)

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
                                f"Standby-active chain '{chain.id}'{trigger_note} depends on "
                                f"ECU '{ecu.id}', which has wake_capable=false"
                            ),
                        )
                    )
                pwr_feeds = [
                    graph.fuse_channels[p.source_ref]
                    for p in (ecu.power_in, ecu.power_in_redundant)
                    if p is not None and p.source_ref in graph.fuse_channels
                ]
                if pwr_feeds and not any(ch.wake_capable for ch in pwr_feeds):
                    ch_ids = ", ".join(ch.id for ch in pwr_feeds)
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=chain.id,
                            location=chain_loc,
                            message=(
                                f"Standby-active chain '{chain.id}'{trigger_note} ECU '{ecu.id}' "
                                f"is powered by FuseChannel '{ch_ids}', "
                                "which has wake_capable=false"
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
                                f"Standby-active chain '{chain.id}'{trigger_note} communicates "
                                f"over bus '{bus.id}', which has wake_capable=false"
                            ),
                        )
                    )

        return findings
