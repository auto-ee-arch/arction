"""Offline OTA orchestration analyzer, cycle detector, and interlock simulator (SEC02, ADR 0053).

Strictly offline model verification — NEVER transmits flashing or diagnostic commands to real
vehicles (SEC02-AC4).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from arction.core.graph import ArchitectureGraph
from arction.schema.security import OtaCampaign


@dataclass(frozen=True)
class OtaFinding:
    """Single offline OTA orchestration or interlock verification finding."""

    code: str
    severity: str  # "ERROR" | "WARNING"
    campaign_id: str
    message: str
    hint: str
    field: str | None = None
    cycle_path: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "severity": self.severity,
            "campaign_id": self.campaign_id,
            "message": self.message,
            "hint": self.hint,
            "field": self.field,
            "cycle_path": list(self.cycle_path),
        }


@dataclass
class OtaCampaignReport:
    """Offline analysis summary for a single OTA campaign."""

    campaign_id: str
    name: str
    master_ecu_ref: str
    downloader_ecu_ref: str
    state_machine_ref: str
    sequence_ref: str | None
    diagnostic_interlock_path_refs: list[str]
    flashing_order: list[str]
    dependency_cycles: list[list[str]]
    interlock_matrix: list[dict[str, Any]]
    power_loss_traces: list[dict[str, Any]]
    packages: list[dict[str, Any]]
    findings: list[OtaFinding]
    offline_only: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "campaign_id": self.campaign_id,
            "name": self.name,
            "master_ecu_ref": self.master_ecu_ref,
            "downloader_ecu_ref": self.downloader_ecu_ref,
            "state_machine_ref": self.state_machine_ref,
            "sequence_ref": self.sequence_ref,
            "diagnostic_interlock_path_refs": list(self.diagnostic_interlock_path_refs),
            "flashing_order": list(self.flashing_order),
            "dependency_cycles": [list(c) for c in self.dependency_cycles],
            "interlock_matrix": list(self.interlock_matrix),
            "power_loss_traces": list(self.power_loss_traces),
            "packages": list(self.packages),
            "findings": [f.to_dict() for f in self.findings],
            "offline_only": self.offline_only,
        }


@dataclass
class OtaAnalysisReport:
    """Aggregate offline OTA verification payload for DRC, Studio, and Web Explorer 2.6.0."""

    campaigns: list[OtaCampaignReport] = field(default_factory=list)
    findings: list[OtaFinding] = field(default_factory=list)
    offline_only: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "offline_only": self.offline_only,
            "campaign_count": len(self.campaigns),
            "error_count": sum(1 for f in self.findings if f.severity == "ERROR"),
            "warning_count": sum(1 for f in self.findings if f.severity == "WARNING"),
            "campaigns": [c.to_dict() for c in self.campaigns],
            "findings": [f.to_dict() for f in self.findings],
        }


def _find_dependency_cycles(
    adj: dict[str, list[str]],
) -> tuple[list[list[str]], list[str]]:
    """Return `(cycles, topological_order)` for package dependency graph `ecu -> depends_on`."""
    # Edge u -> dep means `dep` must flash before `u`.
    cycles: list[list[str]] = []
    seen_cycle_sigs: set[tuple[str, ...]] = set()
    state: dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=done
    stack: list[str] = []

    def _dfs(node: str) -> None:
        state[node] = 1
        stack.append(node)
        for nxt in sorted(adj.get(node, [])):
            st = state.get(nxt, 0)
            if st == 1:
                idx = stack.index(nxt)
                cycle = [*stack[idx:], nxt]
                # Canonicalize rotation so duplicate reports of the same loop are avoided
                core = cycle[:-1]
                min_i = min(range(len(core)), key=lambda i: core[i])
                sig = tuple(core[min_i:] + core[:min_i])
                if sig not in seen_cycle_sigs:
                    seen_cycle_sigs.add(sig)
                    cycles.append(cycle)
            elif st == 0 and nxt in adj:
                _dfs(nxt)
        stack.pop()
        state[node] = 2

    for node in sorted(adj):
        if state.get(node, 0) == 0:
            _dfs(node)

    if cycles:
        return cycles, []

    # Kahn topological sort (prerequisites first)
    in_degree: dict[str, int] = dict.fromkeys(adj, 0)
    dependents: dict[str, list[str]] = {n: [] for n in adj}
    for ecu, deps in adj.items():
        for dep in deps:
            if dep in adj:
                dependents[dep].append(ecu)
                in_degree[ecu] += 1

    ready = sorted(n for n, deg in in_degree.items() if deg == 0)
    order: list[str] = []
    while ready:
        cur = ready.pop(0)
        order.append(cur)
        for nxt in sorted(dependents[cur]):
            in_degree[nxt] -= 1
            if in_degree[nxt] == 0:
                ready.append(nxt)
                ready.sort()
    return [], order


def _evaluate_flashing_guard(
    campaign: OtaCampaign,
    *,
    park_confirmed: bool,
    driver_consent: bool,
    diag_active: bool,
    has_diag_paths: bool,
) -> tuple[bool, list[str]]:
    """Simulate whether `campaign` permits entering `flashing` under the given offline inputs."""
    flashing_conds = [c for c in campaign.transition_conditions if c.to_state == "flashing"]
    if not flashing_conds:
        # Without an explicit guard condition, a campaign would fail to block unsafe states!
        return True, []

    blocked_reasons: list[str] = []
    # Every transition condition targeting `flashing` must be satisfied (fail-closed)
    for cond in flashing_conds:
        if cond.requires_park_confirmed and not park_confirmed:
            blocked_reasons.append(
                f"Transition {cond.from_state} -> flashing blocked: parking not confirmed."
            )
        if cond.requires_driver_consent and not driver_consent:
            blocked_reasons.append(
                f"Transition {cond.from_state} -> flashing blocked: driver consent missing."
            )
        if cond.blocks_if_diag_active and diag_active:
            blocked_reasons.append(
                f"Transition {cond.from_state} -> flashing blocked: active diagnostic session."
            )
    if diag_active and not has_diag_paths and all(c.blocks_if_diag_active for c in flashing_conds):
        # Guard still blocks in simulation, though missing interlock path is reported separately.
        pass
    return (len(blocked_reasons) == 0), blocked_reasons


def analyze_ota_campaign(graph: ArchitectureGraph, campaign: OtaCampaign) -> OtaCampaignReport:
    """Analyze one OtaCampaign offline for DAG cycles, interlocks, and power-loss rollback."""
    findings: list[OtaFinding] = []
    sm = graph.state_machines.get(campaign.state_machine_ref)
    sm_states = {st.name for st in sm.states} if sm is not None else set()

    # 1. Dependency DAG & cycle detection (SEC02-AC2)
    adj: dict[str, list[str]] = {}
    for pkg in campaign.packages:
        adj[pkg.target_ecu_ref] = list(pkg.depends_on_ecu_refs)
    cycles, flashing_order = _find_dependency_cycles(adj)
    for cycle in cycles:
        path_str = " -> ".join(cycle)
        findings.append(
            OtaFinding(
                code="DRC-SEC-002",
                severity="ERROR",
                campaign_id=campaign.id,
                field="packages",
                cycle_path=tuple(cycle),
                message=(
                    f"OTA campaign '{campaign.id}' has circular package dependency: {path_str}."
                ),
                hint="Break the circular depends_on_ecu_refs chain so flashing order is a DAG.",
            )
        )

    # 2. Flashing precondition & diagnostic interlock matrix (SEC02-AC1)
    flashing_conds = [c for c in campaign.transition_conditions if c.to_state == "flashing"]
    if not flashing_conds:
        findings.append(
            OtaFinding(
                code="DRC-SEC-002",
                severity="ERROR",
                campaign_id=campaign.id,
                field="transition_conditions",
                message=(
                    f"OTA campaign '{campaign.id}' has no transition_conditions guarding entry "
                    "into 'flashing'."
                ),
                hint=(
                    "Add an OtaTransitionCondition for to_state='flashing' with "
                    "requires_park_confirmed=true, requires_driver_consent=true, "
                    "and blocks_if_diag_active=true."
                ),
            )
        )
    else:
        for cond in flashing_conds:
            if not cond.requires_park_confirmed:
                findings.append(
                    OtaFinding(
                        code="DRC-SEC-002",
                        severity="ERROR",
                        campaign_id=campaign.id,
                        field="transition_conditions",
                        message=(
                            f"OTA campaign '{campaign.id}' transition "
                            f"{cond.from_state}->{cond.to_state} lacks parking confirmation "
                            "(requires_park_confirmed=true)."
                        ),
                        hint="Set requires_park_confirmed: true on transitions into 'flashing'.",
                    )
                )
            if not cond.requires_driver_consent:
                findings.append(
                    OtaFinding(
                        code="DRC-SEC-002",
                        severity="ERROR",
                        campaign_id=campaign.id,
                        field="transition_conditions",
                        message=(
                            f"OTA campaign '{campaign.id}' transition "
                            f"{cond.from_state}->{cond.to_state} lacks driver consent "
                            "(requires_driver_consent=true)."
                        ),
                        hint="Set requires_driver_consent: true on transitions into 'flashing'.",
                    )
                )
            if not cond.blocks_if_diag_active:
                findings.append(
                    OtaFinding(
                        code="DRC-SEC-002",
                        severity="ERROR",
                        campaign_id=campaign.id,
                        field="transition_conditions",
                        message=(
                            f"OTA campaign '{campaign.id}' transition "
                            f"{cond.from_state}->{cond.to_state} lacks diagnostic busy interlock "
                            "(blocks_if_diag_active=true)."
                        ),
                        hint="Set blocks_if_diag_active: true on transitions into 'flashing'.",
                    )
                )
            if sm is not None:
                if cond.from_state not in sm_states:
                    findings.append(
                        OtaFinding(
                            code="DRC-SEC-002",
                            severity="ERROR",
                            campaign_id=campaign.id,
                            field="transition_conditions",
                            message=(
                                f"OTA campaign '{campaign.id}' references unknown state "
                                f"'{cond.from_state}' not in '{sm.id}'."
                            ),
                            hint=f"Declare state '{cond.from_state}' in StateMachine '{sm.id}'.",
                        )
                    )
                if cond.to_state not in sm_states:
                    findings.append(
                        OtaFinding(
                            code="DRC-SEC-002",
                            severity="ERROR",
                            campaign_id=campaign.id,
                            field="transition_conditions",
                            message=(
                                f"OTA campaign '{campaign.id}' references unknown state "
                                f"'{cond.to_state}' not in '{sm.id}'."
                            ),
                            hint=f"Declare state '{cond.to_state}' in StateMachine '{sm.id}'.",
                        )
                    )

    if graph.diagnostic_paths and not campaign.diagnostic_interlock_path_refs:
        findings.append(
            OtaFinding(
                code="DRC-SEC-002",
                severity="WARNING",
                campaign_id=campaign.id,
                field="diagnostic_interlock_path_refs",
                message=(
                    f"OTA campaign '{campaign.id}' declares no diagnostic_interlock_path_refs "
                    "even though diagnostic paths exist in this architecture."
                ),
                hint="Link relevant UDS DiagnosticPath IDs into diagnostic_interlock_path_refs.",
            )
        )

    # Evaluate standard offline interlock matrix scenarios
    scenarios = [
        ("park_missing", False, True, False, False),
        ("consent_missing", True, False, False, False),
        ("diag_busy", True, True, True, False),
        ("all_clear", True, True, False, True),
    ]
    interlock_matrix: list[dict[str, Any]] = []
    for label, park, consent, diag, expected_allow in scenarios:
        allowed, reasons = _evaluate_flashing_guard(
            campaign,
            park_confirmed=park,
            driver_consent=consent,
            diag_active=diag,
            has_diag_paths=bool(campaign.diagnostic_interlock_path_refs),
        )
        interlock_matrix.append(
            {
                "scenario": label,
                "park_confirmed": park,
                "driver_consent": consent,
                "diag_active": diag,
                "expected_allowed": expected_allow,
                "actual_allowed": allowed,
                "passed": allowed == expected_allow,
                "reasons": reasons,
            }
        )

    # 3. Power-loss & reboot recovery/rollback tracing (SEC02-AC3)
    power_loss_traces: list[dict[str, Any]] = []
    pkg_rows: list[dict[str, Any]] = []
    for pkg in campaign.packages:
        rec_state = pkg.power_loss_recovery_state
        valid_recovery = bool(rec_state and (not sm_states or rec_state in sm_states))
        if not rec_state:
            findings.append(
                OtaFinding(
                    code="DRC-SEC-002",
                    severity="ERROR",
                    campaign_id=campaign.id,
                    field="packages",
                    message=(
                        f"OTA package for '{pkg.target_ecu_ref}' in '{campaign.id}' lacks a "
                        "power_loss_recovery_state."
                    ),
                    hint=(
                        "Specify power_loss_recovery_state (e.g. 'rollback' or 'recovered') "
                        "matching a state in the campaign StateMachine."
                    ),
                )
            )
        elif sm_states and rec_state not in sm_states:
            findings.append(
                OtaFinding(
                    code="DRC-SEC-002",
                    severity="ERROR",
                    campaign_id=campaign.id,
                    field="packages",
                    message=(
                        f"OTA package for '{pkg.target_ecu_ref}' declares unknown "
                        f"power_loss_recovery_state '{rec_state}' not in "
                        f"'{campaign.state_machine_ref}'."
                    ),
                    hint="Use a state defined in the referenced StateMachine.",
                )
            )
        if not pkg.rollback_supported and rec_state == "rollback":
            findings.append(
                OtaFinding(
                    code="DRC-SEC-002",
                    severity="ERROR",
                    campaign_id=campaign.id,
                    field="packages",
                    message=(
                        f"OTA package for '{pkg.target_ecu_ref}' sets rollback_supported=false "
                        "but expects power_loss_recovery_state='rollback'."
                    ),
                    hint=(
                        "Enable rollback_supported or specify an explicit non-rollback "
                        "recovery state."
                    ),
                )
            )
        if pkg.signature_control_ref is None:
            findings.append(
                OtaFinding(
                    code="DRC-SEC-002",
                    severity="WARNING",
                    campaign_id=campaign.id,
                    field="packages",
                    message=(
                        f"OTA package for '{pkg.target_ecu_ref}' in '{campaign.id}' has no "
                        "signature_control_ref linking cryptographic package verification."
                    ),
                    hint=(
                        "Link an authentication SecurityControl (`sctrl:*`) for OTA "
                        "signature verification."
                    ),
                )
            )

        trace_steps = [
            "ready_to_flash",
            f"flashing({pkg.target_ecu_ref}@{pkg.target_version})",
            "power_loss_event",
            "ecu_reboot",
            rec_state or "UNDEFINED_RECOVERY",
        ]
        power_loss_traces.append(
            {
                "target_ecu_ref": pkg.target_ecu_ref,
                "target_version": pkg.target_version,
                "rollback_supported": pkg.rollback_supported,
                "recovery_state": rec_state,
                "traceable": valid_recovery and (pkg.rollback_supported or rec_state != "rollback"),
                "state_trace": trace_steps,
            }
        )
        pkg_rows.append(
            {
                "target_ecu_ref": pkg.target_ecu_ref,
                "target_version": pkg.target_version,
                "depends_on_ecu_refs": list(pkg.depends_on_ecu_refs),
                "rollback_supported": pkg.rollback_supported,
                "power_loss_recovery_state": pkg.power_loss_recovery_state,
                "signature_control_ref": pkg.signature_control_ref,
            }
        )

    return OtaCampaignReport(
        campaign_id=campaign.id,
        name=campaign.name,
        master_ecu_ref=campaign.master_ecu_ref,
        downloader_ecu_ref=campaign.downloader_ecu_ref,
        state_machine_ref=campaign.state_machine_ref,
        sequence_ref=campaign.sequence_ref,
        diagnostic_interlock_path_refs=list(campaign.diagnostic_interlock_path_refs),
        flashing_order=flashing_order,
        dependency_cycles=cycles,
        interlock_matrix=interlock_matrix,
        power_loss_traces=power_loss_traces,
        packages=pkg_rows,
        findings=findings,
        offline_only=True,
    )


def analyze_ota(graph: ArchitectureGraph) -> OtaAnalysisReport:
    """Run offline OTA orchestration & interlock analysis across all campaigns in `graph`."""
    campaigns: list[OtaCampaignReport] = []
    all_findings: list[OtaFinding] = []
    for campaign in graph.sorted_values(graph.ota_campaigns):
        rep = analyze_ota_campaign(graph, campaign)
        campaigns.append(rep)
        all_findings.extend(rep.findings)
    return OtaAnalysisReport(campaigns=campaigns, findings=all_findings, offline_only=True)


def simulate_ota_campaign(
    graph: ArchitectureGraph,
    campaign_id: str,
    *,
    park_confirmed: bool = True,
    driver_consent: bool = True,
    diag_active: bool = False,
    inject_power_loss_ecu: str | None = None,
) -> dict[str, Any]:
    """Run an interactive offline OTA interlock & power-loss simulation (SEC02-AC1..AC4)."""
    campaign = graph.ota_campaigns.get(campaign_id)
    if campaign is None:
        raise ValueError(f"Unknown OTA campaign: {campaign_id!r}")

    rep = analyze_ota_campaign(graph, campaign)
    allowed_by_guards, guard_reasons = _evaluate_flashing_guard(
        campaign,
        park_confirmed=park_confirmed,
        driver_consent=driver_consent,
        diag_active=diag_active,
        has_diag_paths=bool(campaign.diagnostic_interlock_path_refs),
    )

    blocked_reasons = list(guard_reasons)
    # Fail-closed if campaign itself is missing required guards when negative inputs are passed
    if not park_confirmed and not any(
        c.requires_park_confirmed
        for c in campaign.transition_conditions
        if c.to_state == "flashing"
    ):
        blocked_reasons.append(
            "Campaign transition_conditions missing requires_park_confirmed guard (DRC-SEC-002)."
        )
        allowed_by_guards = False
    if not driver_consent and not any(
        c.requires_driver_consent
        for c in campaign.transition_conditions
        if c.to_state == "flashing"
    ):
        blocked_reasons.append(
            "Campaign transition_conditions missing requires_driver_consent guard (DRC-SEC-002)."
        )
        allowed_by_guards = False
    if diag_active and not any(
        c.blocks_if_diag_active
        for c in campaign.transition_conditions
        if c.to_state == "flashing"
    ):
        blocked_reasons.append(
            "Campaign transition_conditions missing blocks_if_diag_active guard (DRC-SEC-002)."
        )
        allowed_by_guards = False
    if rep.dependency_cycles:
        blocked_reasons.append(
            f"Circular dependency blocks flashing: {' -> '.join(rep.dependency_cycles[0])}"
        )
        allowed_by_guards = False

    state_trace = ["idle", "downloading", "consent_pending", "ready_to_flash"]
    recovery_state: str | None = None
    final_state = "ready_to_flash"

    if not allowed_by_guards:
        state_trace.append("aborted")
        final_state = "aborted"
    else:
        state_trace.append("flashing")
        if inject_power_loss_ecu is not None:
            pkg = next(
                (p for p in campaign.packages if p.target_ecu_ref == inject_power_loss_ecu),
                None,
            )
            if pkg is None:
                raise ValueError(
                    f"Target ECU '{inject_power_loss_ecu}' is not in campaign '{campaign_id}'."
                )
            state_trace.extend([f"power_loss_during:{pkg.target_ecu_ref}", "ecu_reboot"])
            recovery_state = pkg.power_loss_recovery_state or "UNDEFINED_RECOVERY"
            state_trace.append(recovery_state)
            final_state = recovery_state
        else:
            for ecu_id in rep.flashing_order:
                state_trace.append(f"flashed:{ecu_id}")
            state_trace.append("verifying")
            final_state = "verifying"

    return {
        "campaign_id": campaign.id,
        "offline_only": True,
        "inputs": {
            "park_confirmed": park_confirmed,
            "driver_consent": driver_consent,
            "diag_active": diag_active,
            "inject_power_loss_ecu": inject_power_loss_ecu,
        },
        "allowed_to_flash": allowed_by_guards,
        "blocked_reasons": blocked_reasons,
        "flashing_order": rep.flashing_order,
        "dependency_cycles": rep.dependency_cycles,
        "state_trace": state_trace,
        "recovery_state": recovery_state,
        "final_state": final_state,
    }
