"""Functional Safety (ISO 26262) & architecture Design Rule Checks (DRC-SAF-001..004)."""

from __future__ import annotations

from typing import Any, ClassVar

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
) -> tuple[float, list[dict[str, Any]]]:
    """Compute worst-case E2E latency and itemized breakdown for a FunctionalChain.

    Shared by `DRC-SAF-004` (`LatencyBudgetRule`) and `graph_json.py`:
    - Skips bus frame & gateway routing latency for intra-ECU steps.
    - Sums distinct bus frames across multi-hop routed signals (no undercounting).
    - Scopes gateway routings to the step's source/target ECU neighborhood.
    - Computes the critical (longest) path when a chain has parallel branches.
    """
    if frames_by_sig is None:
        frames_by_sig = {}
        for frm in graph.sorted_values(graph.frames):
            for m in frm.signals:
                frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)

    # Evaluate per-step transport cost (keyed by step index) and component execution costs
    step_costs: list[tuple[str, str, float, list[dict[str, Any]]]] = []
    seen_step_frames: set[tuple[str, str, str]] = set()
    seen_step_routes: set[tuple[str, str, str]] = set()

    for step in chain.steps:
        src_comp, _, _ = parse_port_ref(step.from_port)
        dst_comp, _, _ = parse_port_ref(step.to_port)
        src_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(src_comp, [])}
        dst_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(dst_comp, [])}
        is_intra_ecu = bool(src_ecus and dst_ecus and (src_ecus & dst_ecus))

        step_ms = 0.0
        items: list[dict[str, Any]] = []

        if not is_intra_ecu and step.interface.startswith("sig:"):
            fids = [fid for fid in frames_by_sig.get(step.interface, []) if fid in graph.frames]
            fid_set = set(fids)

            # Determine relevant frames along this step (TX on src_ecus, RX on dst_ecus, or routed)
            relevant_fids: list[str] = []
            for fid in fids:
                if (src_comp, dst_comp, fid) in seen_step_frames:
                    continue
                bindings = graph.frame_bindings_by_frame.get(fid, [])
                if not bindings or not src_ecus or not dst_ecus:
                    relevant_fids.append(fid)
                    continue
                matched_binding = False
                for bind in bindings:
                    fb = bind.frame_binding
                    if fb is None:
                        continue
                    if fb.tx_ecu_ref in src_ecus or bool(dst_ecus & set(fb.rx_ecu_refs)):
                        matched_binding = True
                        break
                if matched_binding:
                    relevant_fids.append(fid)

            # Group relevant frames by bus: multi-hop buses sum, redundant frames on one bus max
            frames_by_bus: dict[str, list[str]] = {}
            for fid in relevant_fids:
                bindings = graph.frame_bindings_by_frame.get(fid, [])
                bus_key = (
                    bindings[0].frame_binding.bus_ref
                    if bindings and bindings[0].frame_binding is not None
                    else f"__unbound__:{fid}"
                )
                frames_by_bus.setdefault(bus_key, []).append(fid)

            for _bus_key, bus_fids in sorted(frames_by_bus.items()):
                chosen_fid = max(
                    bus_fids,
                    key=lambda fid: graph.frames[fid].effective_period_ms(),
                )
                hop_ms = graph.frames[chosen_fid].effective_period_ms()
                for fid in bus_fids:
                    seen_step_frames.add((src_comp, dst_comp, fid))
                step_ms += hop_ms
                items.append(
                    {
                        "kind": "frame",
                        "entity_id": chosen_fid,
                        "label": f"frame({chosen_fid})",
                        "latency_ms": round(hop_ms, 3),
                    }
                )

            # Add matching gateway routing hops scoped to this step's ECUs/buses
            for route in graph.sorted_values(graph.routings):
                if (src_comp, dst_comp, route.id) in seen_step_routes:
                    continue
                matches_sig = route.signal_ref == step.interface
                matches_whole_frame = (
                    route.signal_ref is None
                    and route.frame_ref is not None
                    and route.frame_ref in fid_set
                )
                if not (matches_sig or matches_whole_frame):
                    continue
                src_bus = graph.buses.get(route.source_bus_ref)
                tgt_bus = graph.buses.get(route.target_bus_ref)
                touches_step = (
                    not src_ecus
                    or not dst_ecus
                    or route.gateway_ecu_ref in (src_ecus | dst_ecus)
                    or (src_bus is not None and bool(src_ecus & set(src_bus.nodes)))
                    or (tgt_bus is not None and bool(dst_ecus & set(tgt_bus.nodes)))
                )
                if touches_step:
                    seen_step_routes.add((src_comp, dst_comp, route.id))
                    step_ms += route.latency_ms
                    items.append(
                        {
                            "kind": "routing",
                            "entity_id": route.id,
                            "label": route.id,
                            "latency_ms": round(route.latency_ms, 3),
                        }
                    )

        elif not is_intra_ecu and step.interface.startswith("svc:"):
            rpc_latencies = [
                b.service_binding.max_rpc_latency_ms
                for b in graph.sorted_values(graph.comm_bindings)
                if b.service_binding is not None
                and b.service_binding.service_ref == step.interface
                and (
                    not src_ecus
                    or not dst_ecus
                    or (
                        {b.service_binding.provider_ecu_ref, *b.service_binding.consumer_ecu_refs}
                        & (src_ecus | dst_ecus)
                    )
                )
            ]
            if rpc_latencies:
                max_rpc = max(rpc_latencies)
                if max_rpc > 0.0:
                    step_ms += max_rpc
                    items.append(
                        {
                            "kind": "rpc",
                            "entity_id": step.interface,
                            "label": f"rpc({step.interface})",
                            "latency_ms": round(max_rpc, 3),
                        }
                    )

        step_costs.append((src_comp, dst_comp, step_ms, items))

    # Build component DAG to find critical (longest) path when parallel branches exist
    adj: dict[str, list[tuple[str, float, list[dict[str, Any]]]]] = {}
    in_degree: dict[str, int] = {}
    all_comps: set[str] = set()
    for src_c, dst_c, s_ms, s_items in step_costs:
        all_comps.add(src_c)
        all_comps.add(dst_c)
        in_degree.setdefault(src_c, 0)
        in_degree[dst_c] = in_degree.get(dst_c, 0) + 1
        adj.setdefault(src_c, []).append((dst_c, s_ms, s_items))

    # Kahn topological sort
    queue = sorted(c for c in all_comps if in_degree.get(c, 0) == 0)
    topo: list[str] = []
    deg = dict(in_degree)
    while queue:
        u = queue.pop(0)
        topo.append(u)
        for v, _, _ in adj.get(u, ()):
            deg[v] -= 1
            if deg[v] == 0:
                queue.append(v)
                queue.sort()

    def _comp_item(cid: str) -> tuple[float, list[dict[str, Any]]]:
        comp = graph.components.get(cid)
        if comp is not None and comp.period_ms is not None:
            return comp.period_ms, [
                {
                    "kind": "component",
                    "entity_id": cid,
                    "label": cid,
                    "latency_ms": round(comp.period_ms, 3),
                }
            ]
        return 0.0, []

    if len(topo) == len(all_comps) and all_comps:
        # Acyclic chain: compute exact critical path (handles parallel edges & fan-out/fan-in)
        best_ms: dict[str, float] = {}
        best_items: dict[str, list[dict[str, Any]]] = {}
        for cid in topo:
            c_ms, c_it = _comp_item(cid)
            if cid not in best_ms:
                best_ms[cid] = c_ms
                best_items[cid] = list(c_it)
            for nxt, e_ms, e_items in adj.get(cid, ()):
                nxt_c_ms, nxt_c_it = _comp_item(nxt)
                cand_ms = best_ms[cid] + e_ms + nxt_c_ms
                if nxt not in best_ms or cand_ms > best_ms[nxt]:
                    best_ms[nxt] = cand_ms
                    best_items[nxt] = [*best_items[cid], *e_items, *nxt_c_it]
        best_end = max(topo, key=lambda c: best_ms.get(c, 0.0))
        return round(best_ms[best_end], 3), best_items[best_end]

    # Fallback for cyclic chains: sum unique components + step transport costs
    total_ms = 0.0
    breakdown_items: list[dict[str, Any]] = []
    seen_c: set[str] = set()
    for src_c, dst_c, s_ms, s_items in step_costs:
        for cid in (src_c, dst_c):
            if cid not in seen_c:
                seen_c.add(cid)
                c_ms, c_it = _comp_item(cid)
                total_ms += c_ms
                breakdown_items.extend(c_it)
        total_ms += s_ms
        breakdown_items.extend(s_items)
    return round(total_ms, 3), breakdown_items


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
            total_ms, items = compute_chain_latency(
                graph, chain, frames_by_sig=frames_by_sig
            )
            if total_ms > chain.e2e_latency_budget_ms:
                breakdown = [f"{it['label']}:{float(it['latency_ms']):g}ms" for it in items]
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
