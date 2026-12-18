"""Functional Safety (ISO 26262) & architecture Design Rule Checks (DRC-SAF-001..004)."""

from __future__ import annotations

from typing import Any, ClassVar

from arction.analysis.latency import (
    analyze_chain_latency,
    analyze_latency,
    chain_latency_as_legacy_items,
)
from arction.analysis.safety import analyze_safety
from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import ASIL, E2EProfile, parse_port_ref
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
                            field="e2e_profile",
                            actual_value=sig.e2e_profile.value,
                            threshold="PROFILE_01",
                            dependency_chain=[
                                {"role": "signal", "id": sig.id},
                                {"role": "frame", "id": frame.id},
                            ],
                            quick_fixes=[
                                {
                                    "fix_id": "set_signal_e2e_profile",
                                    "label": "Assign E2E Profile 01",
                                    "summary": f"Set e2e_profile=PROFILE_01 on '{sig.id}'.",
                                    "safe": True,
                                }
                            ],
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
                                field="e2e_protection",
                                actual_value="none",
                                threshold=sig.e2e_profile.value,
                                dependency_chain=[
                                    {"role": "frame", "id": frame.id},
                                    {"role": "signal", "id": sig.id},
                                ],
                                quick_fixes=[
                                    {
                                        "fix_id": "add_frame_e2e_protection",
                                        "label": "Scaffold E2E CRC & Counter",
                                        "summary": (
                                            f"Add CRC/Counter signals and e2e_protection "
                                            f"({sig.e2e_profile.value}) to '{frame.id}'."
                                        ),
                                        "safe": True,
                                    }
                                ],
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
                            field="e2e_protection.profile",
                            actual_value=frame.e2e_protection.profile.value,
                            threshold=sig.e2e_profile.value,
                            dependency_chain=[
                                {"role": "frame", "id": frame.id},
                                {"role": "signal", "id": sig.id},
                            ],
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
                            field="signals",
                            actual_value="unpacked_e2e_helpers",
                            threshold="crc_and_counter_packed",
                            dependency_chain=[
                                {"role": "frame", "id": frame.id},
                                {"role": "crc_signal", "id": frame.e2e_protection.crc_signal_ref},
                                {
                                    "role": "counter_signal",
                                    "id": frame.e2e_protection.counter_signal_ref,
                                },
                            ],
                            quick_fixes=[
                                {
                                    "fix_id": "pack_frame_e2e_signals",
                                    "label": "Pack missing E2E CRC/Counter signals",
                                    "summary": (
                                        f"Pack CRC/Counter helper signals into '{frame.id}'."
                                    ),
                                    "safe": True,
                                }
                            ],
                            message=(
                                f"Frame '{frame.id}' e2e_protection CRC/Counter signals must both "
                                f"be packed in frame.signals"
                            ),
                        )
                    )

                # Verify AUTOSAR E2E Profile minimum CRC and Counter bit widths
                min_widths = {
                    E2EProfile.PROFILE_01: (8, 4),
                    E2EProfile.PROFILE_04: (32, 16),
                    E2EProfile.PROFILE_05: (16, 8),
                    E2EProfile.PROFILE_11: (8, 4),
                }.get(frame.e2e_protection.profile)
                if min_widths is not None and not reported_unpacked_e2e:
                    min_crc_bits, min_cnt_bits = min_widths
                    crc_sig = graph.signals.get(frame.e2e_protection.crc_signal_ref)
                    cnt_sig = graph.signals.get(frame.e2e_protection.counter_signal_ref)
                    if crc_sig is not None and crc_sig.bit_length < min_crc_bits:
                        reported_unpacked_e2e = True
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=frame.id,
                                location=frame_loc,
                                message=(
                                    f"Frame '{frame.id}' E2E CRC signal '{crc_sig.id}' has "
                                    f"bit_length={crc_sig.bit_length}, below minimum "
                                    f"{min_crc_bits} bits required for "
                                    f"{frame.e2e_protection.profile.value}"
                                ),
                            )
                        )
                    if cnt_sig is not None and cnt_sig.bit_length < min_cnt_bits:
                        reported_unpacked_e2e = True
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=frame.id,
                                location=frame_loc,
                                message=(
                                    f"Frame '{frame.id}' E2E Counter signal '{cnt_sig.id}' has "
                                    f"bit_length={cnt_sig.bit_length}, below minimum "
                                    f"{min_cnt_bits} bits required for "
                                    f"{frame.e2e_protection.profile.value}"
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
                            field="partition",
                            actual_value="",
                            threshold=f"segregated_{asil.value.lower()}_partition",
                            dependency_chain=[
                                {"role": "allocation", "id": alloc.id},
                                {"role": "component", "id": alloc.component_ref},
                                {"role": "ecu", "id": ecu_id},
                            ],
                            quick_fixes=[
                                {
                                    "fix_id": "assign_asil_partition",
                                    "label": f"Assign segregated {asil.value} partition",
                                    "summary": (
                                        f"Assign partition='part_{asil.value.lower()}' and "
                                        f"partition_asil='{asil.value}' on '{alloc.id}'."
                                    ),
                                    "safe": True,
                                }
                            ],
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
                            field="partition",
                            actual_value=part,
                            threshold="distinct_partition_per_asil",
                            dependency_chain=[
                                {"role": "ecu", "id": ecu_id},
                                *[
                                    {"role": "allocation", "id": aid}
                                    for aid in sorted(part_allocs[part])
                                ],
                            ],
                            quick_fixes=[
                                {
                                    "fix_id": "segregate_ecu_partitions",
                                    "label": "Segregate mixed-ASIL partitions on ECU",
                                    "summary": (
                                        f"Assign distinct ASIL-specific partitions to conflicting "
                                        f"allocations sharing '{part}' on '{ecu_id}'."
                                    ),
                                    "safe": True,
                                }
                            ],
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
                        field="e2e_latency_budget_ms",
                        actual_value="unbounded",
                        threshold=chain.e2e_latency_budget_ms,
                        dependency_chain=[
                            {"role": "chain", "id": chain.id},
                            *[
                                {"role": "frame", "id": fid}
                                for fid in res.unschedulable_frames
                            ],
                        ],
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
                        field="e2e_latency_budget_ms",
                        actual_value=round(res.wcrt_ms, 3),
                        threshold=chain.e2e_latency_budget_ms,
                        dependency_chain=[
                            {"role": "chain", "id": chain.id},
                            *[
                                {"role": h.kind, "id": h.entity_id}
                                for h in res.critical_path
                                if h.entity_id
                            ],
                        ],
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
                        field="e2e_latency_budget_ms",
                        dependency_chain=[
                            {"role": "chain", "id": chain.id},
                            *[
                                {"role": "component", "id": cid}
                                for cid in res.assumed_wcet_components
                            ],
                        ],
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


class RedundancyIndependenceRule(BaseRule):
    """DRC-SAF-005: Verify redundant power feeds, allocations, and chain steps are independent."""

    rule_id: ClassVar[str] = "DRC-SAF-005"
    description: ClassVar[str] = (
        "For dual ECU power inputs, allocation redundancy_groups, and FunctionalChain step "
        "redundancy_groups, ERROR if all redundant branches share a common-cause dependency "
        "(same PowerDomain, FuseChannel, ECU, NetworkBus, or Gateway). Also warns on unmatched "
        "safety/fmea_ratings.yaml entries (SAF-FMEA-001)."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []

        def _power_feed_deps(fuse_id: str) -> set[str]:
            deps: set[str] = {fuse_id}
            pdom = graph.power_domain_of_fuse(fuse_id)
            if pdom is not None:
                deps.add(pdom.id)
                if pdom.host_ecu_ref is not None:
                    deps.add(pdom.host_ecu_ref)
            return deps

        # 1. Dual ECU power inputs must not share a common PowerDomain / host ECU / FuseChannel
        for ecu in graph.sorted_values(graph.ecus):
            if ecu.power_in is None or ecu.power_in_redundant is None:
                continue
            d1 = _power_feed_deps(ecu.power_in.source_ref)
            d2 = _power_feed_deps(ecu.power_in_redundant.source_ref)
            shared = sorted(d1 & d2)
            if shared:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.ERROR,
                        entity_id=ecu.id,
                        location=graph.location_of(ecu.id),
                        message=(
                            f"ECU '{ecu.id}' primary power_in ('{ecu.power_in.source_ref}') and "
                            f"power_in_redundant ('{ecu.power_in_redundant.source_ref}') share "
                            f"common-cause dependency: {', '.join(shared)}"
                        ),
                        hint=(
                            "Feed power_in_redundant from a separate independent PowerDomain "
                            "(e.g., pwr:pdc_backup)."
                        ),
                    )
                )

        # 2. SoftwareAllocation redundancy_groups per component
        for comp in graph.sorted_values(graph.components):
            allocs = graph.allocations_by_component.get(comp.id, [])
            by_grp: dict[str, list[str]] = {}
            for a in allocs:
                if a.redundancy_group:
                    by_grp.setdefault(a.redundancy_group, []).append(a.ecu_ref)
            for grp_name, ecu_refs in sorted(by_grp.items()):
                if len(ecu_refs) < 2:
                    continue
                branch_sets: list[set[str]] = []
                for eid in ecu_refs:
                    deps: set[str] = {eid}
                    ecu_obj = graph.ecus.get(eid)
                    if ecu_obj is not None and ecu_obj.power_in is not None:
                        if ecu_obj.power_in_redundant is None:
                            deps |= _power_feed_deps(ecu_obj.power_in.source_ref)
                        else:
                            # Only elements common to BOTH feeds are single points of failure
                            deps |= (
                                _power_feed_deps(ecu_obj.power_in.source_ref)
                                & _power_feed_deps(ecu_obj.power_in_redundant.source_ref)
                            )
                    branch_sets.append(deps)
                common = sorted(set.intersection(*branch_sets))
                if common:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=comp.id,
                            location=graph.location_of(comp.id),
                            message=(
                                f"Component '{comp.id}' allocation redundancy_group '{grp_name}' "
                                f"shares common-cause dependency across all branches: "
                                f"{', '.join(common)}"
                            ),
                            hint="Allocate redundant instances to distinct ECUs and power domains.",
                        )
                    )

        # 3. FunctionalChainStep redundancy_groups
        frames_by_sig: dict[str, list[str]] = {}
        for frm in graph.sorted_values(graph.frames):
            for m in frm.signals:
                frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)

        for chain in graph.sorted_values(graph.chains):
            step_groups: dict[str, list[int]] = {}
            for idx, st in enumerate(chain.steps):
                if st.redundancy_group:
                    step_groups.setdefault(st.redundancy_group, []).append(idx)
            for grp_name, indices in sorted(step_groups.items()):
                if len(indices) < 2:
                    continue
                transport_sets: list[set[str]] = []
                for idx in indices:
                    step = chain.steps[idx]
                    src_c, _, _ = parse_port_ref(step.from_port)
                    dst_c, _, _ = parse_port_ref(step.to_port)
                    src_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(src_c, [])}
                    dst_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(dst_c, [])}
                    deps_s: set[str] = set()
                    if step.interface.startswith("sig:"):
                        step_fids = set(frames_by_sig.get(step.interface, []))
                        for fid in sorted(step_fids):
                            for b in graph.frame_bindings_by_frame.get(fid, []):
                                fb = b.frame_binding
                                if fb is not None and (
                                    not src_ecus
                                    or fb.tx_ecu_ref in src_ecus
                                    or bool(dst_ecus & set(fb.rx_ecu_refs))
                                ):
                                    deps_s.add(fb.bus_ref)
                                    deps_s.add(fid)
                        for r in graph.routings.values():
                            if r.signal_ref == step.interface or (
                                r.signal_ref is None
                                and r.frame_ref is not None
                                and r.frame_ref in step_fids
                            ):
                                deps_s.add(r.gateway_ecu_ref)
                                deps_s.add(r.source_bus_ref)
                                deps_s.add(r.target_bus_ref)
                    elif step.interface.startswith("svc:"):
                        for b in graph.comm_bindings.values():
                            sb = b.service_binding
                            if sb is not None and sb.service_ref == step.interface:
                                deps_s.add(sb.bus_ref)
                    transport_sets.append(deps_s)
                if transport_sets and all(transport_sets):
                    common = sorted(set.intersection(*transport_sets))
                    if common:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=chain.id,
                                location=graph.location_of(chain.id),
                                message=(
                                    f"FunctionalChain '{chain.id}' step redundancy_group "
                                    f"'{grp_name}' shares common transport dependency: "
                                    f"{', '.join(common)}"
                                ),
                                hint=(
                                    "Route redundant chain paths over distinct "
                                    "buses/frames/gateways."
                                ),
                            )
                        )

        # 4. Warn on unmatched safety/fmea_ratings.yaml entries (SAF-FMEA-001)
        if graph.fmea_ratings:
            report = analyze_safety(graph, include_unaffected=True)
            for fm_id in report.unmatched_rating_ids:
                findings.append(
                    Finding(
                        rule_id="SAF-FMEA-001",
                        severity=Severity.WARNING,
                        entity_id=fm_id,
                        location=graph.location_of(fm_id),
                        message=(
                            f"FMEA rating overlay references unknown failure_mode_id '{fm_id}'"
                        ),
                        hint=(
                            "Verify entity ID and failure mode suffix in "
                            "safety/fmea_ratings.yaml."
                        ),
                    )
                )

        return findings
