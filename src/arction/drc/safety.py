"""Functional Safety (ISO 26262) & architecture Design Rule Checks (DRC-SAF-001..004)."""

from __future__ import annotations

from typing import ClassVar

from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import ASIL, E2EProfile, parse_port_ref


class AsilCapabilityRule(BaseRule):
    """DRC-SAF-001: Verify LogicalComponent ASIL does not exceed ECU or partition capability."""

    rule_id: ClassVar[str] = "DRC-SAF-001"
    description: ClassVar[str] = (
        "ERROR if a LogicalComponent ASIL exceeds its allocated ECU asil_capability, "
        "or if partition_asil violates component.asil <= partition_asil <= ecu.asil_capability."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        for alloc in graph.sorted_values(graph.allocations):
            comp = graph.components.get(alloc.component_ref)
            ecu = graph.ecus.get(alloc.ecu_ref)
            if comp is None or ecu is None:
                continue
            loc = graph.location_of(alloc.id)

            if comp.asil > ecu.asil_capability:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=alloc.id,
                        location=loc,
                        message=(
                            f"Component '{comp.id}' ({comp.asil.value}) allocated to ECU "
                            f"'{ecu.id}' with insufficient asil_capability "
                            f"({ecu.asil_capability.value})"
                        ),
                    )
                )

            if alloc.partition_asil is not None:
                if alloc.partition_asil > ecu.asil_capability:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=alloc.id,
                            location=loc,
                            message=(
                                f"SoftwareAllocation '{alloc.id}' declares partition_asil="
                                f"{alloc.partition_asil.value} exceeding ECU '{ecu.id}' "
                                f"asil_capability ({ecu.asil_capability.value})"
                            ),
                        )
                    )
                if comp.asil > alloc.partition_asil:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=alloc.id,
                            location=loc,
                            message=(
                                f"Component '{comp.id}' ({comp.asil.value}) exceeds its "
                                f"allocated partition_asil ({alloc.partition_asil.value}) "
                                f"in '{alloc.id}'"
                            ),
                        )
                    )

        return findings


class SafetySignalProtectionRule(BaseRule):
    """DRC-SAF-002: Verify safety-relevant bus signals have E2E profile + CRC/Counter signals."""

    rule_id: ClassVar[str] = "DRC-SAF-002"
    description: ClassVar[str] = (
        "ERROR if a signal with asil != QM is transmitted in a bus Frame without "
        "e2e_profile != NONE or without a matching Frame e2e_protection block (CRC & Counter)."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        for frame in graph.sorted_values(graph.frames):
            frame_loc = graph.location_of(frame.id)
            packed_ids = {m.signal_ref for m in frame.signals}

            for mapping in frame.signals:
                sig = graph.signals.get(mapping.signal_ref)
                if sig is None or sig.asil == ASIL.QM:
                    continue

                if sig.e2e_profile == E2EProfile.NONE:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=sig.id,
                            location=graph.location_of(sig.id),
                            message=(
                                f"Safety signal '{sig.id}' ({sig.asil.value}) packed in frame "
                                f"'{frame.id}' has e2e_profile=NONE"
                            ),
                            hint="Assign an AUTOSAR E2E profile (e.g., PROFILE_01) to this signal.",
                        )
                    )
                    continue

                if frame.e2e_protection is None:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=frame.id,
                            location=frame_loc,
                            message=(
                                f"Frame '{frame.id}' carries safety signal '{sig.id}' "
                                f"({sig.asil.value}, {sig.e2e_profile.value}) but lacks an "
                                f"e2e_protection block with CRC and Counter signals"
                            ),
                        )
                    )
                    continue

                if frame.e2e_protection.profile != sig.e2e_profile:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=frame.id,
                            location=frame_loc,
                            message=(
                                f"Frame '{frame.id}' e2e_protection.profile="
                                f"{frame.e2e_protection.profile.value} does not match safety "
                                f"signal '{sig.id}' e2e_profile={sig.e2e_profile.value}"
                            ),
                        )
                    )

                if (
                    frame.e2e_protection.crc_signal_ref not in packed_ids
                    or frame.e2e_protection.counter_signal_ref not in packed_ids
                ):
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=frame.id,
                            location=frame_loc,
                            message=(
                                f"Frame '{frame.id}' e2e_protection CRC/Counter signals must both "
                                f"be packed in frame.signals"
                            ),
                        )
                    )

        return findings


class FreedomFromInterferenceRule(BaseRule):
    """DRC-SAF-003: Verify mixed-ASIL components on the same ECU declare distinct partitions."""

    rule_id: ClassVar[str] = "DRC-SAF-003"
    description: ClassVar[str] = (
        "ERROR if mixed-ASIL components are deployed on the same ECU without explicit, "
        "non-empty, ASIL-segregated partition isolation in SoftwareAllocation."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        for ecu_id, allocs in sorted(graph.allocations_by_ecu.items()):
            comp_asils = [
                (alloc, graph.components[alloc.component_ref].asil)
                for alloc in allocs
                if alloc.component_ref in graph.components
            ]
            distinct_asils = {asil for _, asil in comp_asils}
            if len(distinct_asils) <= 1:
                continue

            by_partition: dict[str, set[ASIL]] = {}
            for alloc, asil in comp_asils:
                part = (alloc.partition or "").strip()
                if not part:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=alloc.id,
                            location=graph.location_of(alloc.id),
                            message=(
                                f"Mixed-ASIL ECU '{ecu_id}' hosts '{alloc.component_ref}' "
                                f"({asil.value}) without an explicit partition for FFI isolation"
                            ),
                            hint="Declare a non-empty 'partition' on every allocation on this ECU.",
                        )
                    )
                else:
                    by_partition.setdefault(part, set()).add(asil)

            for part, asils in sorted(by_partition.items()):
                if len(asils) > 1:
                    levels = ", ".join(a.value for a in sorted(asils))
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=ecu_id,
                            location=graph.location_of(ecu_id),
                            message=(
                                f"Mixed-ASIL ECU '{ecu_id}' shares partition '{part}' across "
                                f"differing ASIL levels ({levels}), violating FFI"
                            ),
                            hint="Isolate differing ASIL components into separate partitions.",
                        )
                    )

        return findings


class LatencyBudgetRule(BaseRule):
    """DRC-SAF-004: Verify worst-case E2E latency along each FunctionalChain."""

    rule_id: ClassVar[str] = "DRC-SAF-004"
    description: ClassVar[str] = (
        "Sum component periods, CAN/CAN-FD frame periods, SOME/IP RPC latencies, and "
        "gateway routing hops along each FunctionalChain; ERROR if > e2e_latency_budget_ms."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []

        frames_by_sig: dict[str, list[str]] = {}
        for frm in graph.sorted_values(graph.frames):
            for m in frm.signals:
                frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)

        for chain in graph.sorted_values(graph.chains):
            total_ms = 0.0
            seen_comps: set[str] = set()
            seen_step_frames: set[tuple[str, str, str]] = set()
            seen_routes: set[str] = set()
            breakdown: list[str] = []

            for step in chain.steps:
                src_comp, _, _ = parse_port_ref(step.from_port)
                dst_comp, _, _ = parse_port_ref(step.to_port)

                for cid in (src_comp, dst_comp):
                    if cid in seen_comps:
                        continue
                    seen_comps.add(cid)
                    comp = graph.components.get(cid)
                    if comp is not None and comp.period_ms is not None:
                        total_ms += comp.period_ms
                        breakdown.append(f"{cid}:{comp.period_ms:g}ms")

                if step.interface.startswith("sig:"):
                    fids = frames_by_sig.get(step.interface, [])
                    uncounted_fids = [
                        fid
                        for fid in fids
                        if (src_comp, dst_comp, fid) not in seen_step_frames
                        and fid in graph.frames
                    ]
                    if uncounted_fids:
                        chosen_fid = max(
                            uncounted_fids,
                            key=lambda fid: graph.frames[fid].effective_period_ms(),
                        )
                        max_frame_ms = graph.frames[chosen_fid].effective_period_ms()
                        for fid in uncounted_fids:
                            seen_step_frames.add((src_comp, dst_comp, fid))
                        total_ms += max_frame_ms
                        breakdown.append(f"frame({chosen_fid}):{max_frame_ms:g}ms")

                    # Add gateway routing hops matching this signal (or whole-frame route)
                    fid_set = set(fids)
                    for route in graph.sorted_values(graph.routings):
                        if route.id in seen_routes:
                            continue
                        matches_sig = route.signal_ref == step.interface
                        matches_whole_frame = (
                            route.signal_ref is None
                            and route.frame_ref is not None
                            and route.frame_ref in fid_set
                        )
                        if matches_sig or matches_whole_frame:
                            seen_routes.add(route.id)
                            total_ms += route.latency_ms
                            breakdown.append(f"{route.id}:{route.latency_ms:g}ms")

                elif step.interface.startswith("svc:"):
                    rpc_latencies = [
                        b.service_binding.max_rpc_latency_ms
                        for b in graph.sorted_values(graph.comm_bindings)
                        if b.service_binding is not None
                        and b.service_binding.service_ref == step.interface
                    ]
                    if rpc_latencies:
                        max_rpc = max(rpc_latencies)
                        if max_rpc > 0.0:
                            total_ms += max_rpc
                            breakdown.append(f"rpc({step.interface}):{max_rpc:g}ms")

            if total_ms > chain.e2e_latency_budget_ms:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=chain.id,
                        location=graph.location_of(chain.id),
                        message=(
                            f"FunctionalChain '{chain.id}' worst-case E2E latency {total_ms:g}ms "
                            f"exceeds budget {chain.e2e_latency_budget_ms:g}ms "
                            f"({' + '.join(breakdown)})"
                        ),
                        hint="Reduce component periods, frame cycle times, or gateway hops.",
                    )
                )

        return findings
