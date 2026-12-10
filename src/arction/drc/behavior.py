"""Behavioral & timing Design Rule Checks (DRC-BEH-001/002, DRC-TIM-001)."""

from __future__ import annotations

from collections import deque
from typing import ClassVar

from arction.analysis.latency import analyze_latency
from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.common import parse_state_ref


class StateMachineWellFormednessRule(BaseRule):
    """DRC-BEH-001: Verify state reachability, dead-ends, determinism, and SYSTEM_POWER presence."""

    rule_id: ClassVar[str] = "DRC-BEH-001"
    description: ClassVar[str] = (
        "Check every StateMachine for unreachable states (ERROR), dead-end states (WARNING), "
        "non-deterministic unguarded transitions (WARNING), and SYSTEM_POWER uniqueness."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        system_power_sms = [
            sm for sm in graph.sorted_values(graph.state_machines) if sm.kind == "SYSTEM_POWER"
        ]
        if len(system_power_sms) > 1:
            ids = ", ".join(sm.id for sm in system_power_sms)
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.WARNING,
                    entity_id=system_power_sms[0].id,
                    location=graph.location_of(system_power_sms[0].id),
                    message=(
                        f"Multiple SYSTEM_POWER state machines declared in active variant ({ids}); "
                        "expected exactly one canonical vehicle power-mode machine"
                    ),
                )
            )
        elif (
            graph.state_machines
            and not system_power_sms
            and any(c.active_in_standby for c in graph.chains.values())
        ):
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.WARNING,
                    message=(
                        "Standby-active chains exist alongside behavioral state machines, "
                        "but no kind='SYSTEM_POWER' StateMachine is declared"
                    ),
                )
            )

        for sm in graph.sorted_values(graph.state_machines):
            loc = graph.location_of(sm.id)
            state_names = [s.name for s in sm.states]
            adj: dict[str, list[str]] = {s: [] for s in state_names}
            for tr in sm.transitions:
                if tr.from_state in adj and tr.to_state in adj:
                    adj[tr.from_state].append(tr.to_state)

            # 1. Reachability BFS from initial_state
            reachable: set[str] = set()
            if sm.initial_state in adj:
                queue: deque[str] = deque([sm.initial_state])
                reachable.add(sm.initial_state)
                while queue:
                    cur = queue.popleft()
                    for nxt in adj[cur]:
                        if nxt not in reachable:
                            reachable.add(nxt)
                            queue.append(nxt)

            for s_name in state_names:
                if s_name not in reachable:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=sm.id,
                            location=loc,
                            message=(
                                f"State '{s_name}' in StateMachine '{sm.id}' is unreachable "
                                f"from initial_state '{sm.initial_state}'"
                            ),
                            hint="Add a transition path from initial_state or remove unused state.",
                        )
                    )

            # 2. Dead-end states (no outgoing transitions when >1 state)
            if len(state_names) > 1:
                for s_name in state_names:
                    if not adj[s_name]:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.WARNING,
                                entity_id=sm.id,
                                location=loc,
                                message=(
                                    f"State '{s_name}' in StateMachine '{sm.id}' is a dead-end "
                                    "state with no outgoing transitions"
                                ),
                            )
                        )

            # 3. Non-deterministic unguarded transitions (same from + trigger -> multiple targets)
            unguarded_targets: dict[tuple[str, str | None], set[str]] = {}
            for tr in sm.transitions:
                if not tr.guard.strip():
                    unguarded_targets.setdefault((tr.from_state, tr.trigger), set()).add(
                        tr.to_state
                    )
            for (from_st, trig), targets in sorted(
                unguarded_targets.items(), key=lambda kv: (kv[0][0], kv[0][1] or "")
            ):
                if len(targets) > 1:
                    trig_label = trig or "<untriggered>"
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.WARNING,
                            entity_id=sm.id,
                            location=loc,
                            message=(
                                f"StateMachine '{sm.id}' has non-deterministic unguarded "
                                f"transitions from '{from_st}' on '{trig_label}' to "
                                f"{sorted(targets)}"
                            ),
                            hint="Add mutually exclusive guards or distinct triggers.",
                        )
                    )

        return findings


class SequenceConsistencyRule(BaseRule):
    """DRC-BEH-002: Verify Sequence messages stay consistent with referenced FunctionalChain."""

    rule_id: ClassVar[str] = "DRC-BEH-002"
    description: ClassVar[str] = (
        "Warn if a Sequence referencing a FunctionalChain includes messages not present in "
        "chain steps or omits declared chain steps."
    )
    default_severity: ClassVar[Severity] = Severity.WARNING

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        for seq in graph.sorted_values(graph.sequences):
            if seq.chain_ref is None:
                continue
            chain = graph.chains.get(seq.chain_ref)
            if chain is None:
                continue
            loc = graph.location_of(seq.id)

            chain_steps = {(s.from_port, s.to_port, s.interface) for s in chain.steps}
            seq_steps = {
                (m.from_port, m.to_port, m.interface) for m in seq.messages if m.kind != "reply"
            }

            for extra in sorted(seq_steps - chain_steps):
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=seq.id,
                        location=loc,
                        message=(
                            f"Sequence '{seq.id}' message ({extra[0]} -> {extra[1]} via "
                            f"{extra[2]}) does not match any step in FunctionalChain '{chain.id}'"
                        ),
                    )
                )

            for missing in sorted(chain_steps - seq_steps):
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=seq.id,
                        location=loc,
                        message=(
                            f"Sequence '{seq.id}' omits step ({missing[0]} -> {missing[1]} via "
                            f"{missing[2]}) from FunctionalChain '{chain.id}'"
                        ),
                    )
                )

        return findings


class TimingConstraintRule(BaseRule):
    """DRC-TIM-001: Verify explicit TimingConstraints against WCRT latency & mode transitions."""

    rule_id: ClassVar[str] = "DRC-TIM-001"
    description: ClassVar[str] = (
        "Check E2E_LATENCY / REACTION constraints against WCRT (ERROR) and max_jitter_ms "
        "(WARNING), and MODE_TRANSITION constraints against transition max_duration_ms (ERROR)."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.timing_constraints:
            return []

        findings: list[Finding] = []
        report = analyze_latency(graph)
        chain_results = {c.chain_id: c for c in report.chains}

        for tc in graph.sorted_values(graph.timing_constraints):
            loc = graph.location_of(tc.id)
            if tc.kind in {"E2E_LATENCY", "REACTION"} and tc.chain_ref is not None:
                res = chain_results.get(tc.chain_ref)
                if res is None:
                    continue
                if res.wcrt_ms is None or res.unschedulable_frames:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=tc.id,
                            location=loc,
                            message=(
                                f"TimingConstraint '{tc.id}' ({tc.kind}, max {tc.max_ms:g}ms) "
                                f"failed: chain '{tc.chain_ref}' has unschedulable frame(s) "
                                f"{res.unschedulable_frames}"
                            ),
                        )
                    )
                elif res.wcrt_ms > tc.max_ms:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=tc.id,
                            location=loc,
                            message=(
                                f"TimingConstraint '{tc.id}' ({tc.kind}) violated: chain "
                                f"'{tc.chain_ref}' WCRT {res.wcrt_ms:g}ms exceeds max_ms "
                                f"{tc.max_ms:g}ms"
                            ),
                        )
                    )
                if (
                    tc.max_jitter_ms is not None
                    and res.jitter_ms is not None
                    and res.jitter_ms > tc.max_jitter_ms
                ):
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.WARNING,
                            entity_id=tc.id,
                            location=loc,
                            message=(
                                f"TimingConstraint '{tc.id}' jitter bound {res.jitter_ms:g}ms "
                                f"exceeds max_jitter_ms {tc.max_jitter_ms:g}ms on chain "
                                f"'{tc.chain_ref}'"
                            ),
                        )
                    )
            elif (
                tc.kind == "MODE_TRANSITION"
                and tc.transition_from is not None
                and tc.transition_to is not None
            ):
                sm_id, from_st = parse_state_ref(tc.transition_from)
                _, to_st = parse_state_ref(tc.transition_to)
                sm = graph.state_machines.get(sm_id)
                if sm is None:
                    continue
                matching = [
                    tr
                    for tr in sm.transitions
                    if tr.from_state == from_st and tr.to_state == to_st
                ]
                if not matching:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.WARNING,
                            entity_id=tc.id,
                            location=loc,
                            message=(
                                f"TimingConstraint '{tc.id}' has no direct transition from "
                                f"'{from_st}' to '{to_st}' in StateMachine '{sm_id}'"
                            ),
                        )
                    )
                    continue
                for tr in matching:
                    if tr.max_duration_ms is not None and tr.max_duration_ms > tc.max_ms:
                        findings.append(
                            Finding(
                                rule_id=self.rule_id,
                                severity=Severity.ERROR,
                                entity_id=tc.id,
                                location=loc,
                                message=(
                                    f"TimingConstraint '{tc.id}' (MODE_TRANSITION) violated: "
                                    f"transition '{from_st} -> {to_st}' in '{sm_id}' declares "
                                    f"max_duration_ms={tr.max_duration_ms:g}ms > {tc.max_ms:g}ms"
                                ),
                            )
                        )

        return findings
