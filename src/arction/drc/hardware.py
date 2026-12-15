"""Hardware, topology, and power distribution Design Rule Checks (DRC-HW-*, DRC-PWR-*)."""

from __future__ import annotations

from typing import ClassVar

from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import parse_port_ref
from arction.schema.harness import EcuPinEndpoint, FuseEndpoint, max_ampacity_a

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
                if not comp_ecus:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=pinout.id,
                            location=loc,
                            message=(
                                f"PinoutMapping '{pinout.id}' binds port '{pinout.logical_ref}' "
                                f"on ECU '{pinout.ecu_ref}', but component '{comp_id}' has no "
                                f"SoftwareAllocation"
                            ),
                            hint=(
                                f"Allocate '{comp_id}' to '{pinout.ecu_ref}' "
                                "in sw_allocation.yaml."
                            ),
                        )
                    )
                elif pinout.ecu_ref not in comp_ecus:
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

        # Aggregate all PowerDomains hosted by the same host ECU plus direct HSD/LSD pin loads
        host_domain_totals: dict[str, tuple[float, list[str]]] = {}
        for pdom in graph.sorted_values(graph.power_domains):
            if pdom.host_ecu_ref is None:
                continue
            dom_total = sum(
                curr
                for ch in pdom.channels
                for _, curr in loads.get(ch.id, [])
            )
            prev_total, prev_doms = host_domain_totals.get(pdom.host_ecu_ref, (0.0, []))
            host_domain_totals[pdom.host_ecu_ref] = (prev_total + dom_total, [*prev_doms, pdom.id])

        # Also add direct HSD_OUT / LSD_OUT actuator loads from PinoutMappings per ECU
        direct_pin_loads: dict[str, float] = {}
        for pinout in graph.sorted_values(graph.pinouts):
            if pinout.load_current_a is None or pinout.load_current_a <= 0.0:
                continue
            pin_obj = graph.get_pin(pinout.ecu_ref, pinout.connector_id, pinout.pin)
            if pin_obj is not None and pin_obj.role in {"HSD_OUT", "LSD_OUT"}:
                direct_pin_loads[pinout.ecu_ref] = (
                    direct_pin_loads.get(pinout.ecu_ref, 0.0) + pinout.load_current_a
                )

        for host_ecu_id in sorted(set(host_domain_totals) | set(direct_pin_loads)):
            host_ecu = graph.ecus.get(host_ecu_id)
            if host_ecu is None or host_ecu.power_in is None:
                continue
            dom_total, dom_ids = host_domain_totals.get(host_ecu_id, (0.0, []))
            pin_total = direct_pin_loads.get(host_ecu_id, 0.0)
            combined_total = dom_total + pin_total
            if combined_total > host_ecu.power_in.max_current_a + 1e-9:
                entity_ref = dom_ids[0] if len(dom_ids) == 1 and pin_total == 0.0 else host_ecu.id
                detail_parts: list[str] = []
                if dom_ids:
                    detail_parts.append(f"PowerDomain(s) {', '.join(dom_ids)} ({dom_total:g}A)")
                if pin_total > 0.0:
                    detail_parts.append(f"direct HSD/LSD pin loads ({pin_total:g}A)")
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=entity_ref,
                        location=graph.location_of(entity_ref),
                        message=(
                            f"Host ECU '{host_ecu.id}' aggregate downstream load "
                            f"{combined_total:g}A [{' + '.join(detail_parts)}] exceeds "
                            f"power_in.max_current_a ({host_ecu.power_in.max_current_a:g}A)"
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
                    matching_routes = [
                        route
                        for route in graph.sorted_values(graph.routings)
                        if route.signal_ref == iface
                        or (route.frame_ref is not None and route.frame_ref in step_fids)
                        or (
                            route.target_frame_ref is not None
                            and route.target_frame_ref in step_fids
                        )
                    ]
                    # Fixed-point expansion across multi-hop gateway routings
                    step_buses = set(bus_ids)
                    step_ecus = set(src_ecus) | set(dst_ecus)
                    route_changed = True
                    while route_changed:
                        route_changed = False
                        for route in matching_routes:
                            src_b = graph.buses.get(route.source_bus_ref)
                            tgt_b = graph.buses.get(route.target_bus_ref)
                            touches_chain = (
                                not src_ecus
                                or not dst_ecus
                                or route.source_bus_ref in step_buses
                                or route.target_bus_ref in step_buses
                                or (src_b is not None and bool(step_ecus & set(src_b.nodes)))
                                or (tgt_b is not None and bool(step_ecus & set(tgt_b.nodes)))
                                or route.gateway_ecu_ref in step_ecus
                            )
                            if touches_chain:
                                for b_ref in (route.source_bus_ref, route.target_bus_ref):
                                    if b_ref not in step_buses:
                                        step_buses.add(b_ref)
                                        bus_ids.add(b_ref)
                                        route_changed = True
                                if route.gateway_ecu_ref not in step_ecus:
                                    step_ecus.add(route.gateway_ecu_ref)
                                    ecu_ids.add(route.gateway_ecu_ref)
                                    route_changed = True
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


class HarnessConsistencyRule(BaseRule):
    """DRC-HW-003: Verify explicit harness wire pin compatibility, ampacity, and twisted pairs."""

    rule_id: ClassVar[str] = "DRC-HW-003"
    description: ClassVar[str] = (
        "Check explicit harness wires for pin-role compatibility (ERROR), ISO 6722 ampacity vs "
        "fuse rated_current_a (ERROR), >2 wires on non-splice pins (WARNING), and symmetric "
        "twisted_with pairs (WARNING)."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.harnesses:
            return []

        findings: list[Finding] = []
        bus_allowed_roles: dict[str, set[str]] = {
            "CAN": {"CAN_H", "CAN_L"},
            "CAN_FD": {"CAN_H", "CAN_L"},
            "LIN": {"LIN"},
            "AUTOMOTIVE_ETHERNET": {"ETH_100BASE_T1", "ETH_1000BASE_T1"},
        }
        pin_wire_counts: dict[tuple[str, str, str], list[str]] = {}

        for hrn in graph.sorted_values(graph.harnesses):
            h_loc = graph.location_of(hrn.id)
            for w in sorted(hrn.wires, key=lambda x: x.id):
                w_loc = graph.location_of(w.id) or h_loc

                # 1. Pin-role compatibility + pin fan-out count
                for ep in (w.from_end, w.to_end):
                    if not isinstance(ep, EcuPinEndpoint):
                        continue
                    pin_wire_counts.setdefault((ep.ecu_ref, ep.connector_id, ep.pin), []).append(
                        w.id
                    )
                    pin_obj = graph.get_pin(ep.ecu_ref, ep.connector_id, ep.pin)
                    if pin_obj is None:
                        continue
                    if w.bus_ref is not None and w.bus_ref in graph.buses:
                        bus = graph.buses[w.bus_ref]
                        allowed = bus_allowed_roles.get(bus.bus_type, set())
                        if allowed and pin_obj.role not in allowed:
                            findings.append(
                                Finding(
                                    rule_id=self.rule_id,
                                    severity=Severity.ERROR,
                                    entity_id=w.id,
                                    location=w_loc,
                                    message=(
                                        f"Wire '{w.id}' for {bus.bus_type} bus '{bus.id}' "
                                        f"terminates on pin '{ep.ecu_ref}.{ep.connector_id}."
                                        f"{ep.pin}' with incompatible role '{pin_obj.role}'"
                                    ),
                                )
                            )
                    if (
                        w.fuse_ref is not None
                        or isinstance(w.from_end, FuseEndpoint)
                        or isinstance(w.to_end, FuseEndpoint)
                    ) and pin_obj.role not in {"PWR_IN", "HSD_OUT", "LSD_OUT"}:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=w.id,
                                location=w_loc,
                                message=(
                                    f"Power wire '{w.id}' terminates on pin "
                                    f"'{ep.ecu_ref}.{ep.connector_id}.{ep.pin}' with "
                                    f"incompatible role '{pin_obj.role}'"
                                ),
                            )
                        )

                # 2. ISO 6722 ampacity vs fuse rated_current_a
                fuse_id = w.fuse_ref
                if fuse_id is None:
                    if isinstance(w.from_end, FuseEndpoint):
                        fuse_id = w.from_end.fuse_ref
                    elif isinstance(w.to_end, FuseEndpoint):
                        fuse_id = w.to_end.fuse_ref
                if fuse_id is not None and fuse_id in graph.fuse_channels:
                    ch = graph.fuse_channels[fuse_id]
                    amp_limit = max_ampacity_a(w.cross_section_mm2)
                    if ch.rated_current_a > amp_limit + 1e-6:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=w.id,
                                location=w_loc,
                                message=(
                                    f"Wire '{w.id}' cross_section_mm2={w.cross_section_mm2:g}mm² "
                                    f"(ISO 6722 limit {amp_limit:g}A) is undersized for "
                                    f"FuseChannel '{ch.id}' rated {ch.rated_current_a:g}A"
                                ),
                                hint="Increase wire cross_section_mm2 or reduce fuse rating.",
                            )
                        )

                # 3. Twisted pair symmetry warning
                if w.twisted_with is not None:
                    partner = graph.wires.get(w.twisted_with)
                    if partner is not None and partner.twisted_with != w.id:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.WARNING,
                                entity_id=w.id,
                                location=w_loc,
                                message=(
                                    f"Wire '{w.id}' sets twisted_with='{w.twisted_with}', "
                                    "but partner wire does not reciprocate"
                                ),
                            )
                        )

        # 4. >2 explicit wires terminated on a single non-splice ECU pin
        for (ecu_id, conn_id, pin_name), wids in sorted(pin_wire_counts.items()):
            if len(wids) > 2:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=ecu_id,
                        location=graph.location_of(ecu_id),
                        message=(
                            f"Pin '{ecu_id}.{conn_id}.{pin_name}' has {len(wids)} wires "
                            f"({', '.join(sorted(wids))}); use a Splice for >2 conductors"
                        ),
                    )
                )

        return findings


class ArchitectureResourcesRule(BaseRule):
    """DRC-RES-001: Schema 1.2 operating-mode power architecture & hardware I/O resource checks."""

    rule_id = "DRC-RES-001"
    description = (
        "Validate Schema 1.2 operating-mode power budgets, single-fault supply redundancy, "
        "and variant-scoped hardware I/O allocations."
    )

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if graph.config.schema_version != "1.2":
            return []
        from arction.core.resource_reports import build_resource_report

        report = build_resource_report(graph)
        findings: list[Finding] = []
        for group in ("power", "hardware_io"):
            for item in report[group]["findings"]:
                code = str(item["code"])
                obj_id = str(item["object_id"])
                mode = item.get("mode")
                msg = str(item["message"])
                if mode:
                    msg = f"[{mode}] {msg}"
                findings.append(
                    Finding(
                        rule_id=code,
                        severity=Severity.WARNING if code == "POWER-UNKNOWN" else Severity.ERROR,
                        entity_id=obj_id,
                        location=graph.location_of(obj_id),
                        message=msg,
                    )
                )
        return findings
