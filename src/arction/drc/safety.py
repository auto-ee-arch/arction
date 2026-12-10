"""Functional Safety (ISO 26262) & architecture Design Rule Checks (DRC-SAF-001..004)."""

from __future__ import annotations

from typing import Any, ClassVar

from arction.analysis.latency import (
    analyze_chain_latency,
    analyze_latency,
    chain_latency_as_legacy_items,
)
from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import ASIL, E2EProfile
from arction.schema.functional import FunctionalChain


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

        # Also check gateway ECU ASIL capability for safety-critical SignalRoutings
        for route in graph.sorted_values(graph.routings):
            gw_ecu = graph.ecus.get(route.gateway_ecu_ref)
            if gw_ecu is None:
                continue
            required_asil = route.asil
            if route.signal_ref is not None and route.signal_ref in graph.signals:
                required_asil = max(required_asil, graph.signals[route.signal_ref].asil)
            if route.frame_ref is not None and route.frame_ref in graph.frames:
                frm = graph.frames[route.frame_ref]
                required_asil = max(required_asil, frm.asil)
                for m in frm.signals:
                    if m.signal_ref in graph.signals:
                        required_asil = max(required_asil, graph.signals[m.signal_ref].asil)
            if required_asil > gw_ecu.asil_capability:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=route.id,
                        location=graph.location_of(route.id),
                        message=(
                            f"SignalRouting '{route.id}' requires {required_asil.value}, "
                            f"exceeding gateway ECU '{gw_ecu.id}' asil_capability "
                            f"({gw_ecu.asil_capability.value})"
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
        checked_signals: set[str] = set()

        for frame in graph.sorted_values(graph.frames):
            frame_loc = graph.location_of(frame.id)
            packed_ids = {m.signal_ref for m in frame.signals}
            e2e_helpers: set[str] = set()
            if frame.e2e_protection is not None:
                e2e_helpers.add(frame.e2e_protection.crc_signal_ref)
                e2e_helpers.add(frame.e2e_protection.counter_signal_ref)

            reported_missing_e2e_block = False
            reported_unpacked_e2e = False

            for mapping in frame.signals:
                if mapping.signal_ref in e2e_helpers:
                    continue
                sig = graph.signals.get(mapping.signal_ref)
                if sig is None or sig.asil == ASIL.QM:
                    continue
                checked_signals.add(sig.id)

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
                    if not reported_missing_e2e_block:
                        reported_missing_e2e_block = True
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
                    not reported_unpacked_e2e
                    and (
                        frame.e2e_protection.crc_signal_ref not in packed_ids
                        or frame.e2e_protection.counter_signal_ref not in packed_ids
                    )
                ):
                    reported_unpacked_e2e = True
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

        # Also check safety signals routed across buses without any CAN/LIN Frame
        for route in graph.sorted_values(graph.routings):
            if route.signal_ref is None or route.signal_ref in checked_signals:
                continue
            sig = graph.signals.get(route.signal_ref)
            if sig is not None and sig.asil != ASIL.QM and sig.e2e_profile == E2EProfile.NONE:
                checked_signals.add(sig.id)
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=sig.id,
                        location=graph.location_of(sig.id),
                        message=(
                            f"Safety signal '{sig.id}' ({sig.asil.value}) routed via "
                            f"'{route.id}' has e2e_profile=NONE"
                        ),
                        hint="Assign an AUTOSAR E2E profile to this safety-critical signal.",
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
            part_allocs: dict[str, list[str]] = {}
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
                    part_allocs.setdefault(part, []).append(alloc.id)

            for part, asils in sorted(by_partition.items()):
                if len(asils) > 1:
                    levels = ", ".join(a.value for a in sorted(asils))
                    first_alloc_id = sorted(part_allocs[part])[0]
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=first_alloc_id,
                            location=graph.location_of(first_alloc_id) or graph.location_of(ecu_id),
                            message=(
                                f"Mixed-ASIL ECU '{ecu_id}' shares partition '{part}' across "
                                f"differing ASIL levels ({levels}), violating FFI"
                            ),
                            hint="Isolate differing ASIL components into separate partitions.",
                        )
                    )

        return findings


def compute_chain_latency(
    graph: ArchitectureGraph,
    chain: FunctionalChain,
    *,
    frames_by_sig: dict[str, list[str]] | None = None,
    latency_model: str | None = None,
) -> tuple[float, list[dict[str, Any]]]:
    """Compute worst-case E2E latency along `chain` using `config.analysis.latency_model`.

    Delegates to `arction.analysis.latency.analyze_chain_latency` (WCRT by default,
    or legacy summation when `latency_model='summation'`).
    """
    chosen = (
        latency_model
        if latency_model in {"wcrt", "summation"}
        else graph.config.analysis.latency_model
    )
    res = analyze_chain_latency(
        graph,
        chain,
        frames_by_sig=frames_by_sig,
        latency_model="summation" if chosen == "summation" else "wcrt",
    )
    return chain_latency_as_legacy_items(res)


class LatencyBudgetRule(BaseRule):
    """DRC-SAF-004: Verify worst-case E2E latency along each FunctionalChain."""

    rule_id: ClassVar[str] = "DRC-SAF-004"
    description: ClassVar[str] = (
        "Compute WCRT E2E latency (ISO 11898-1 CAN/CAN-FD RTA + task periods/WCETs + "
        "gateway/SOME/IP hops) along each FunctionalChain; ERROR if > e2e_latency_budget_ms "
        "or unschedulable."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        report = analyze_latency(graph)

        for res in report.chains:
            chain = graph.chains[res.chain_id]
            loc = graph.location_of(chain.id)

            if res.unschedulable_frames or res.wcrt_ms is None:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=chain.id,
                        location=loc,
                        message=(
                            f"FunctionalChain '{chain.id}' has unschedulable CAN/CAN-FD frame(s): "
                            f"{', '.join(res.unschedulable_frames) or 'unbounded WCRT'}"
                        ),
                        hint=(
                            "Increase bus bitrate, reduce bus load, or adjust frame "
                            "priorities/periods."
                        ),
                    )
                )
            elif res.wcrt_ms > chain.e2e_latency_budget_ms:
                breakdown = [
                    f"{h.label}:{h.latency_ms:g}ms"
                    if h.response_ms == 0.0
                    else f"{h.label}:{h.period_ms:g}+{h.response_ms:g}={h.latency_ms:g}ms"
                    for h in res.critical_path
                ]
                extra_hint = (
                    f" Set explicit wcet_ms on: {', '.join(res.assumed_wcet_components)}."
                    if res.assumed_wcet_components
                    else ""
                )
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=chain.id,
                        location=loc,
                        message=(
                            f"FunctionalChain '{chain.id}' worst-case E2E latency "
                            f"({res.model}) {res.wcrt_ms:g}ms exceeds budget "
                            f"{chain.e2e_latency_budget_ms:g}ms ({' + '.join(breakdown)})"
                        ),
                        hint=(
                            "Reduce component periods/WCETs, frame cycle times, or gateway hops."
                            + extra_hint
                        ),
                    )
                )

            if res.assumed_wcet_components and res.model == "wcrt":
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.INFO,
                        entity_id=chain.id,
                        location=loc,
                        message=(
                            f"FunctionalChain '{chain.id}' defaulted wcet_ms=period_ms for "
                            f"{', '.join(res.assumed_wcet_components)}"
                        ),
                        hint=(
                            "Declare explicit wcet_ms on LogicalComponents for tighter WCRT bounds."
                        ),
                    )
                )

        return findings
