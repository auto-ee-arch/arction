"""Common validation coverage, five-dimension health, and maturity release policy."""

from __future__ import annotations

from collections.abc import Collection
from dataclasses import asdict, dataclass, field
from datetime import date
from typing import TYPE_CHECKING, Any, Literal

from arction.analysis.safety import SafetyAnalysisReport, analyze_safety
from arction.analysis.traceability import build_requirement_trace_index
from arction.core.network_analysis import EthernetAnalysis, analyze_ethernet_network
from arction.schema.common import ASIL
from arction.schema.project import (
    ArchitectureScope,
    MaturityStage,
    ReleasePolicy,
    ReleaseWaiver,
)

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema

Status = Literal["passed", "warning", "failed", "not_assessed", "not_applicable", "blocked"]


@dataclass(frozen=True)
class Coverage:
    key: str
    status: Status
    scope: str
    detail: str
    refs: tuple[str, ...] = ()
    variant: str = ""

    def as_record(self) -> dict[str, object]:
        return asdict(self)


@dataclass(frozen=True)
class HealthDimension:
    """Single health dimension with explicit numerator/denominator and gap links."""

    key: str
    label: str
    status: Status
    numerator: int | None
    denominator: int | None
    display: str
    detail: str
    not_assessed: int = 0
    waived: int = 0
    affected_ids: tuple[str, ...] = ()
    metrics: dict[str, dict[str, Any]] = field(default_factory=dict)

    def as_record(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "label": self.label,
            "status": self.status,
            "numerator": self.numerator,
            "denominator": self.denominator,
            "display": self.display,
            "detail": self.detail,
            "not_assessed": self.not_assessed,
            "waived": self.waived,
            "affected_ids": list(self.affected_ids),
            "metrics": self.metrics,
        }


@dataclass(frozen=True)
class HealthSummary:
    """Five-dimension architecture health shared by Studio, CLI, and Web Explorer."""

    analyzed_revision: int
    maturity_stage: str
    policy_version: str
    variant: str
    dimensions: dict[str, HealthDimension]
    active_waivers: tuple[dict[str, Any], ...] = ()
    waiver_diagnostics: tuple[dict[str, Any], ...] = ()
    not_assessed_scopes: tuple[str, ...] = ()

    def as_record(self) -> dict[str, Any]:
        return {
            "analyzed_revision": self.analyzed_revision,
            "maturity_stage": self.maturity_stage,
            "policy_version": self.policy_version,
            "variant": self.variant,
            "dimensions": {k: v.as_record() for k, v in self.dimensions.items()},
            "active_waivers": list(self.active_waivers),
            "waiver_diagnostics": list(self.waiver_diagnostics),
            "not_assessed_scopes": list(self.not_assessed_scopes),
        }


@dataclass(frozen=True)
class Readiness:
    coverage: tuple[Coverage, ...]
    blockers: tuple[Coverage, ...]
    networks: dict[str, EthernetAnalysis]
    waived_blockers: tuple[Coverage, ...] = ()
    active_waivers: tuple[dict[str, Any], ...] = ()
    waiver_diagnostics: tuple[dict[str, Any], ...] = ()
    maturity_stage: str = "architecture"
    policy_version: str = "1.0"
    health_summary: HealthSummary | None = None

    def network_report(self) -> dict[str, dict[str, object]]:
        return {key: asdict(value) for key, value in self.networks.items()}

    def release_metadata(
        self,
        variant: str = "",
        *,
        arction_version: str = "",
        schema_version: str = "",
        parent_baseline: str | None = None,
        managed_file_count: int | None = None,
        manifest_sha256: str | None = None,
        github_provenance: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        from arction import __version__

        approver_set = {
            str(w["approver"])
            for w in self.active_waivers
            if isinstance(w.get("approver"), str) and w["approver"]
        }
        prov_clean: dict[str, Any] = {}
        if isinstance(github_provenance, dict):
            for key in ("git_sha", "git_ref", "pr_number", "workflow_run_id"):
                val = github_provenance.get(key)
                if val is not None and str(val).strip():
                    text_val = str(val).strip()
                    prov_clean[key] = (
                        int(text_val) if key == "pr_number" and text_val.isdigit() else text_val
                    )
            raw_approvers = github_provenance.get("approvers")
            if isinstance(raw_approvers, (list, tuple)):
                clean_prov_approvers = sorted(
                    {str(a).strip() for a in raw_approvers if str(a).strip()}
                )
                if clean_prov_approvers:
                    prov_clean["approvers"] = clean_prov_approvers
                    approver_set.update(clean_prov_approvers)
        approvers = sorted(approver_set)
        not_assessed = sorted(
            {
                f"{item.key}:{item.scope}"
                for item in self.coverage
                if item.status == "not_assessed"
            }
        )
        meta: dict[str, Any] = {
            "arction_version": arction_version or __version__,
            "schema_version": schema_version,
            "policy_version": self.policy_version,
            "maturity_stage": self.maturity_stage,
            "variant": variant or "default",
            "parent_baseline": parent_baseline,
            "approvers": approvers,
            "waived_items": [
                {
                    "code": "RELEASE-" + b.key.upper().replace("_", "-"),
                    "scope": b.scope,
                    "detail": b.detail,
                    "refs": list(b.refs),
                }
                for b in self.waived_blockers
            ],
            "active_waivers": list(self.active_waivers),
            "not_assessed": not_assessed,
            "health_summary": (
                self.health_summary.as_record() if self.health_summary is not None else None
            ),
            "verification_boundaries": {
                "file_integrity": (
                    "Verified via SHA-256 checksums in manifest.sha256 and recursive check "
                    "for zero unregistered files."
                ),
                "authenticity": (
                    "Not asserted by SHA-256 checksums alone; requires external cryptographic "
                    "signature or trusted provenance chain."
                ),
                "engineering_validation": (
                    f"Built-in DRC rules and maturity stage '{self.maturity_stage}' "
                    f"(policy {self.policy_version}) evaluated for variant "
                    f"'{variant or 'default'}' at build time; does not replace HIL, EMC, "
                    "or ISO 26262 vehicle-level certification."
                ),
            },
        }
        if managed_file_count is not None:
            meta["managed_file_count"] = managed_file_count
        if manifest_sha256 is not None:
            meta["manifest_sha256"] = manifest_sha256
        if prov_clean:
            meta["github_provenance"] = prov_clean
        return meta


def blocked_coverage(reason: str, *, schema: bool = True, variant: str = "") -> list[Coverage]:
    """Explain which pipeline stage prevented assessment instead of showing an empty pass."""
    return [
        Coverage(
            "schema",
            "failed" if schema else "passed",
            "project sources",
            reason if schema else "Project sources conform to the declared schema.",
            variant=variant,
        ),
        Coverage(
            "architecture",
            "blocked",
            "graph and design rules",
            reason,
            variant=variant,
        ),
    ]


def blocked_health_summary(
    reason: str,
    *,
    schema: bool = True,
    variant: str = "",
    analyzed_revision: int = 0,
    affected_ids: Collection[str] = (),
) -> HealthSummary:
    """Build a five-dimension HealthSummary when schema or graph loading failed."""
    ids = tuple(sorted({i for i in affected_ids if i}))
    dims: dict[str, HealthDimension] = {
        "model_validity": HealthDimension(
            key="model_validity",
            label="Model Validity",
            status="failed",
            numerator=0,
            denominator=1,
            display="0/1",
            detail=reason,
            affected_ids=ids,
        ),
        "design_completeness": HealthDimension(
            key="design_completeness",
            label="Design Completeness",
            status="blocked",
            numerator=None,
            denominator=None,
            display="N/A",
            detail="Blocked until model validity errors are resolved.",
            not_assessed=1,
        ),
        "engineering_rules": HealthDimension(
            key="engineering_rules",
            label="Engineering Rules",
            status="blocked",
            numerator=None,
            denominator=None,
            display="N/A",
            detail="Blocked until model validity errors are resolved.",
            not_assessed=1,
        ),
        "safety_review": HealthDimension(
            key="safety_review",
            label="Safety Review",
            status="blocked",
            numerator=None,
            denominator=None,
            display="N/A",
            detail="Blocked until model validity errors are resolved.",
            not_assessed=1,
        ),
        "release_readiness": HealthDimension(
            key="release_readiness",
            label="Release Readiness",
            status="blocked",
            numerator=0,
            denominator=1,
            display="Blocked",
            detail=reason,
            affected_ids=ids,
        ),
    }
    return HealthSummary(
        analyzed_revision=analyzed_revision,
        maturity_stage="unknown",
        policy_version="1.0",
        variant=variant,
        dimensions=dims,
        not_assessed_scopes=("schema" if schema else "graph",),
    )


def _evaluate_waivers(
    policy: ReleasePolicy | None,
    variant: str,
    check_date: date,
) -> tuple[list[ReleaseWaiver], list[dict[str, Any]]]:
    """Separate valid active waivers from unapproved, revoked, or expired deviations."""
    if policy is None or not policy.waivers:
        return [], []
    valid: list[ReleaseWaiver] = []
    diagnostics: list[dict[str, Any]] = []
    for waiver in policy.waivers:
        if waiver.variant and variant and waiver.variant != variant:
            continue
        if waiver.status == "revoked":
            diagnostics.append(
                {
                    "code": "WAIVER-REVOKED",
                    "severity": "WARNING",
                    "id": waiver.entity_id or "@project",
                    "field": "release_policy.waivers",
                    "variant": variant,
                    "waiver_id": waiver.id,
                    "message": (
                        f"Waiver '{waiver.id}' for rule '{waiver.rule_id}' is revoked "
                        "and cannot unblock release."
                    ),
                }
            )
            continue
        if waiver.status != "approved" or not waiver.approver.strip():
            diagnostics.append(
                {
                    "code": "WAIVER-UNAPPROVED",
                    "severity": "WARNING",
                    "id": waiver.entity_id or "@project",
                    "field": "release_policy.waivers",
                    "variant": variant,
                    "waiver_id": waiver.id,
                    "message": (
                        f"Waiver '{waiver.id}' for rule '{waiver.rule_id}' is not approved "
                        "with an approver and cannot unblock release."
                    ),
                }
            )
            continue
        if not waiver.expires_at:
            diagnostics.append(
                {
                    "code": "WAIVER-EXPIRED",
                    "severity": "WARNING",
                    "id": waiver.entity_id or "@project",
                    "field": "release_policy.waivers",
                    "variant": variant,
                    "waiver_id": waiver.id,
                    "message": (
                        f"Waiver '{waiver.id}' for rule '{waiver.rule_id}' has no expiration date "
                        "and cannot unblock release."
                    ),
                }
            )
            continue
        try:
            exp_date = date.fromisoformat(waiver.expires_at)
        except ValueError:
            diagnostics.append(
                {
                    "code": "WAIVER-EXPIRED",
                    "severity": "WARNING",
                    "id": waiver.entity_id or "@project",
                    "field": "release_policy.waivers",
                    "variant": variant,
                    "waiver_id": waiver.id,
                    "message": (
                        f"Waiver '{waiver.id}' has invalid expires_at '{waiver.expires_at}' "
                        "and cannot unblock release."
                    ),
                }
            )
            continue
        if exp_date < check_date:
            diagnostics.append(
                {
                    "code": "WAIVER-EXPIRED",
                    "severity": "WARNING",
                    "id": waiver.entity_id or "@project",
                    "field": "release_policy.waivers",
                    "variant": variant,
                    "waiver_id": waiver.id,
                    "message": (
                        f"Waiver '{waiver.id}' for rule '{waiver.rule_id}' expired on "
                        f"{waiver.expires_at} and cannot unblock release."
                    ),
                }
            )
            continue
        valid.append(waiver)
    return valid, diagnostics


def _blocker_code(item: Coverage) -> str:
    return "RELEASE-" + item.key.upper().replace("_", "-")


def _waiver_matches_blocker(waiver: ReleaseWaiver, item: Coverage, variant: str) -> bool:
    if waiver.variant and variant and waiver.variant != variant:
        return False
    code = _blocker_code(item)
    if waiver.rule_id not in {code, item.key}:
        return False
    if waiver.entity_id:
        return waiver.entity_id in item.refs
    return True


def _pending_ffi_allocations(graph: ArchitectureGraph) -> list[str]:
    """Find mixed-ASIL ECU allocations that have segregated partitions but lack approved FFI."""
    pending: list[str] = []
    for _ecu_id, allocs in sorted(graph.allocations_by_ecu.items()):
        comp_asils = [
            (alloc, graph.components[alloc.component_ref].asil)
            for alloc in allocs
            if alloc.component_ref in graph.components
        ]
        if len({asil for _, asil in comp_asils}) <= 1:
            continue
        # Check whether partitions are non-empty and ASIL-segregated (DRC-SAF-003 passing)
        by_part: dict[str, set[ASIL]] = {}
        for alloc, asil in comp_asils:
            part = (alloc.partition or "").strip()
            if part:
                by_part.setdefault(part, set()).add(asil)
        for alloc, _asil in comp_asils:
            part = (alloc.partition or "").strip()
            if not part or len(by_part.get(part, set())) > 1:
                continue
            has_evidence = bool((alloc.ffi_evidence or "").strip())
            if alloc.ffi_review_status != "approved" or not has_evidence:
                pending.append(alloc.id)
    return sorted(set(pending))


def _ratio_display(num: int, den: int) -> str:
    if den == 0:
        return "N/A"
    pct = round((num / den) * 100.0, 1)
    return f"{num}/{den} ({pct:g}%)"


def build_health_summary(
    graph: ArchitectureGraph,
    variant: str,
    *,
    coverage: tuple[Coverage, ...],
    blockers: tuple[Coverage, ...],
    waived_blockers: tuple[Coverage, ...],
    active_waivers: tuple[dict[str, Any], ...],
    waiver_diagnostics: tuple[dict[str, Any], ...],
    drc_error_refs: tuple[str, ...],
    drc_warning_count: int = 0,
    safety_report: SafetyAnalysisReport | None = None,
    analyzed_revision: int = 0,
    maturity_stage: str = "architecture",
    policy_version: str = "1.0",
) -> HealthSummary:
    """Compute the deterministic five-dimension HealthSummary from the shared graph."""
    # 1. Model validity (if we have a compiled graph, schema & references passed)
    model_validity = HealthDimension(
        key="model_validity",
        label="Model Validity",
        status="passed",
        numerator=1,
        denominator=1,
        display="Passed",
        detail="Schema syntax, unique IDs, and cross-references validated.",
    )

    # 2. Design completeness (explicitly separate direct req links from full E2E trace!)
    trace_index = build_requirement_trace_index(graph)
    total_reqs = len(graph.requirements)
    direct_linked_reqs = [rid for rid, row in trace_index.items() if row.direct]
    unlinked_reqs = sorted(rid for rid, row in trace_index.items() if not row.direct)
    e2e_traced_reqs = [
        rid for rid, row in trace_index.items() if row.direct and row.deployment
    ]
    partial_e2e_reqs = sorted(
        rid for rid, row in trace_index.items() if row.direct and not row.deployment
    )

    total_comps = len(graph.components)
    deployed_comps = [
        cid for cid in graph.components if graph.allocations_by_component.get(cid)
    ]
    undeployed_comps = sorted(
        cid for cid in graph.components if not graph.allocations_by_component.get(cid)
    )

    e2e_helpers: set[str] = set()
    bound_signals: set[str] = set()
    for frm in graph.frames.values():
        if frm.e2e_protection is not None:
            e2e_helpers.add(frm.e2e_protection.crc_signal_ref)
            e2e_helpers.add(frm.e2e_protection.counter_signal_ref)
        for m in frm.signals:
            bound_signals.add(m.signal_ref)
    for route in graph.routings.values():
        if route.signal_ref:
            bound_signals.add(route.signal_ref)
    # Include signals bound exclusively via local hardware I/O or intra-ECU communication
    for comp in graph.components.values():
        for p in (*comp.inputs, *comp.outputs):
            if p.hardware_io is not None and p.interface_ref.startswith("sig:"):
                bound_signals.add(p.interface_ref)
    applicable_signals = [sid for sid in graph.signals if sid not in e2e_helpers]
    total_sigs = len(applicable_signals)
    bound_sig_count = sum(1 for sid in applicable_signals if sid in bound_signals)
    unbound_sigs = sorted(sid for sid in applicable_signals if sid not in bound_signals)

    domain_rows = [
        c
        for c in coverage
        if c.key
        in {
            "requirements",
            "functional_architecture",
            "software_deployment",
            "logical_networks",
            "physical_network",
            "power_architecture",
            "hardware_io",
        }
        and c.status != "not_applicable"
    ]
    domains_passed = sum(1 for c in domain_rows if c.status == "passed")
    domains_total = len(domain_rows)
    not_assessed_count = sum(1 for c in domain_rows if c.status == "not_assessed")

    completeness_gaps = sorted(
        set(unlinked_reqs + partial_e2e_reqs + undeployed_comps + unbound_sigs)
    )
    if domains_total == 0 and total_reqs == 0 and total_comps == 0 and total_sigs == 0:
        comp_status: Status = "not_applicable"
        comp_num: int | None = None
        comp_den: int | None = None
        comp_display = "N/A"
    else:
        # Never report 100% if any applicable domain is not_assessed or failed (VAL01-AC1)
        comp_num = domains_passed
        comp_den = domains_total
        comp_display = _ratio_display(comp_num, comp_den)
        if any(c.status == "failed" for c in domain_rows):
            comp_status = "failed"
        elif not_assessed_count > 0 or completeness_gaps:
            comp_status = "warning"
        else:
            comp_status = "passed"

    completeness_metrics: dict[str, dict[str, Any]] = {
        "direct_requirement_links": {
            "numerator": len(direct_linked_reqs),
            "denominator": total_reqs,
            "display": _ratio_display(len(direct_linked_reqs), total_reqs),
            "affected_ids": unlinked_reqs[:50],
        },
        "full_e2e_requirement_trace": {
            "numerator": len(e2e_traced_reqs),
            "denominator": total_reqs,
            "display": _ratio_display(len(e2e_traced_reqs), total_reqs),
            "affected_ids": (unlinked_reqs + partial_e2e_reqs)[:50],
        },
        "component_deployment": {
            "numerator": len(deployed_comps),
            "denominator": total_comps,
            "display": _ratio_display(len(deployed_comps), total_comps),
            "affected_ids": undeployed_comps[:50],
        },
        "signal_binding": {
            "numerator": bound_sig_count,
            "denominator": total_sigs,
            "display": _ratio_display(bound_sig_count, total_sigs),
            "affected_ids": unbound_sigs[:50],
        },
        "applicable_domains": {
            "numerator": domains_passed,
            "denominator": domains_total,
            "display": _ratio_display(domains_passed, domains_total),
            "not_assessed": not_assessed_count,
        },
    }

    design_completeness = HealthDimension(
        key="design_completeness",
        label="Design Completeness",
        status=comp_status,
        numerator=comp_num,
        denominator=comp_den,
        display=comp_display,
        detail=(
            f"Direct req links {len(direct_linked_reqs)}/{total_reqs}; "
            f"full E2E trace {len(e2e_traced_reqs)}/{total_reqs}; "
            f"deployed components {len(deployed_comps)}/{total_comps}."
            if total_reqs or total_comps
            else "No requirements or components authored yet."
        ),
        not_assessed=not_assessed_count,
        affected_ids=tuple(completeness_gaps[:50]),
        metrics=completeness_metrics,
    )

    # 3. Engineering rules (DRC errors, warnings, waivers)
    drc_err_count = len(drc_error_refs)
    drc_affected = tuple(sorted({ref for ref in drc_error_refs if ":" in ref})[:50])
    drc_waived = sum(1 for w in waived_blockers if w.key == "design_rules")
    if drc_err_count > 0:
        eng_status: Status = "failed"
    elif drc_warning_count > 0:
        eng_status = "warning"
    else:
        eng_status = "passed"
    engineering_rules = HealthDimension(
        key="engineering_rules",
        label="Engineering Rules",
        status=eng_status,
        numerator=0 if drc_err_count else 1,
        denominator=1,
        display=f"{drc_err_count} errors, {drc_warning_count} warnings",
        detail=(
            f"{drc_err_count} DRC error(s), {drc_warning_count} warning(s), "
            f"{len(active_waivers)} active waiver(s)."
        ),
        waived=drc_waived,
        affected_ids=drc_affected,
        metrics={
            "errors": {"count": drc_err_count},
            "warnings": {"count": drc_warning_count},
            "active_waivers": {"count": len(active_waivers)},
        },
    )

    # 4. Safety review (deduplicated SPF, unreviewed FMEA, pending FFI evidence)
    safety_chains = [
        ch
        for ch in graph.chains.values()
        if ch.asil != ASIL.QM or ch.safety_goal_ref is not None
    ]
    pending_ffi = _pending_ffi_allocations(graph)
    has_safety_scope = bool(safety_chains or pending_ffi)

    if not has_safety_scope:
        safety_review = HealthDimension(
            key="safety_review",
            label="Safety Review",
            status="not_applicable",
            numerator=None,
            denominator=None,
            display="N/A",
            detail="No ASIL A-D chains or mixed-ASIL partitions in scope.",
            metrics={
                "all_asil_spf_records": {"count": 0},
                "asil_b_to_d_spf_records": {"count": 0},
                "unique_failure_modes": {"count": 0},
                "multi_point_cut_sets": {"count": 0},
                "pending_ffi_allocations": {"count": 0, "affected_ids": []},
            },
        )
    else:
        s_rep = safety_report or analyze_safety(
            graph,
            variant=variant or None,
            include_unaffected=False,
            max_cut_set_order=3,
            max_cut_sets_per_chain=50,
            fta_safety_only=True,
        )
        s_sum = s_rep.summary
        unreviewed_fmea = s_sum.unreviewed_fmea_count
        safety_affected = tuple(
            sorted(
                {
                    *pending_ffi,
                    *(item.key for item in s_sum.by_element[:20]),
                }
            )[:50]
        )
        if s_sum.asil_b_to_d_spf_records > 0 or pending_ffi or unreviewed_fmea > 0:
            saf_status: Status = "warning"
        else:
            saf_status = "passed"
        safety_review = HealthDimension(
            key="safety_review",
            label="Safety Review",
            status=saf_status,
            numerator=s_sum.unique_failure_mode_count,
            denominator=s_sum.total_fault_trees,
            display=(
                f"{s_sum.unique_failure_mode_count} unique SPFs "
                f"({s_sum.asil_b_to_d_spf_records} ASIL B-D / {s_sum.all_asil_spf_records} all)"
            ),
            detail=(
                f"{s_sum.total_fault_trees} safety fault trees; "
                f"{s_sum.multi_point_cut_set_count} multi-point cut sets; "
                f"{unreviewed_fmea} unreviewed FMEA rows; "
                f"{len(pending_ffi)} allocation(s) pending FFI evidence review."
            ),
            affected_ids=safety_affected,
            metrics={
                "total_fault_trees": {"count": s_sum.total_fault_trees},
                "all_asil_spf_records": {"count": s_sum.all_asil_spf_records},
                "asil_b_to_d_spf_records": {"count": s_sum.asil_b_to_d_spf_records},
                "unique_failure_modes": {"count": s_sum.unique_failure_mode_count},
                "unique_asil_b_to_d": {"count": s_sum.unique_asil_b_to_d_count},
                "multi_point_cut_sets": {"count": s_sum.multi_point_cut_set_count},
                "unreviewed_fmea": {"count": unreviewed_fmea},
                "pending_ffi_allocations": {
                    "count": len(pending_ffi),
                    "affected_ids": pending_ffi,
                },
            },
        )

    # 5. Release readiness
    blocker_refs = tuple(
        sorted({ref for b in blockers for ref in b.refs if ref})[:50]
    )
    rel_status: Status = "blocked" if blockers else "passed"
    release_readiness = HealthDimension(
        key="release_readiness",
        label="Release Readiness",
        status=rel_status,
        numerator=0 if blockers else 1,
        denominator=1,
        display="Ready" if not blockers else f"{len(blockers)} blocker(s)",
        detail=(
            f"Stage '{maturity_stage}' (policy v{policy_version}): "
            + (
                "ready for release."
                if not blockers
                else f"{len(blockers)} active release blocker(s)."
            )
        ),
        not_assessed=not_assessed_count,
        waived=len(waived_blockers),
        affected_ids=blocker_refs,
        metrics={
            "blocker_count": {"count": len(blockers)},
            "waived_count": {"count": len(waived_blockers)},
            "maturity_stage": {"value": maturity_stage},
            "policy_version": {"value": policy_version},
        },
    )

    not_assessed_scopes = tuple(
        sorted({c.key for c in coverage if c.status == "not_assessed"})
    )

    return HealthSummary(
        analyzed_revision=analyzed_revision,
        maturity_stage=maturity_stage,
        policy_version=policy_version,
        variant=variant,
        dimensions={
            "model_validity": model_validity,
            "design_completeness": design_completeness,
            "engineering_rules": engineering_rules,
            "safety_review": safety_review,
            "release_readiness": release_readiness,
        },
        active_waivers=active_waivers,
        waiver_diagnostics=waiver_diagnostics,
        not_assessed_scopes=not_assessed_scopes,
    )


def assess_architecture(
    graph: ArchitectureGraph,
    variant: str = "",
    *,
    findings: tuple[str, ...] = (),
    warning_count: int = 0,
    resources: dict[str, object] | None = None,
    safety_report: SafetyAnalysisReport | None = None,
    analyzed_revision: int = 0,
    check_date: date | None = None,
) -> Readiness:
    policy = graph.config.release_policy
    maturity_stage: MaturityStage = policy.maturity_stage if policy else "architecture"
    policy_version = policy.policy_version if policy else "1.0"
    if policy is not None:
        scope = policy.effective_scope(graph.config.architecture_scope)
    else:
        scope = graph.config.architecture_scope or ArchitectureScope.for_design_scope(
            graph.config.design_scope,
        )

    today = check_date or date.today()
    valid_waivers, waiver_diags = _evaluate_waivers(policy, variant, today)

    rows: list[Coverage] = []
    raw_blockers: list[Coverage] = []
    networks: dict[str, EthernetAnalysis] = {}
    new_policy = is_native_architecture_schema(graph.config.schema_version) or policy is not None

    def record(
        key: str,
        status: Status,
        label: str,
        detail: str,
        refs: tuple[str, ...] = (),
        *,
        mandatory: bool = False,
    ) -> None:
        row = Coverage(key, status, label, detail, refs, variant)
        rows.append(row)
        if new_policy and (status == "failed" or (mandatory and status != "passed")):
            raw_blockers.append(row)

    record("schema", "passed", "project sources", "Project schema and references checked.")
    for key, items, label, application in (
        ("requirements", graph.requirements, "requirements", scope.requirements),
        (
            "functional_architecture",
            graph.functions or graph.components,
            "functions and components",
            scope.functional_architecture,
        ),
        (
            "software_deployment",
            graph.allocations,
            "software allocations",
            scope.software_deployment,
        ),
        (
            "logical_networks",
            graph.buses,
            "logical network definitions",
            scope.communication_architecture,
        ),
    ):
        status: Status = (
            "passed"
            if items
            else ("not_applicable" if application == "not_applicable" else "not_assessed")
        )
        record(
            key,
            status,
            label,
            f"{len(items)} present." if items else f"No {label} authored.",
            tuple(sorted(items)),
            mandatory=application == "required",
        )

    if not graph.buses:
        record(
            "physical_network",
            "not_applicable" if scope.physical_network == "not_applicable" else "not_assessed",
            "network connectivity",
            "No networks to assess.",
            mandatory=scope.physical_network == "required",
        )

    physical_required = scope.physical_network == "required"
    for bus in graph.sorted_values(graph.buses):
        if bus.bus_type != "AUTOMOTIVE_ETHERNET":
            stage_assessed = bus.modeling_stage != "logical"
            status = "passed" if stage_assessed and bus.nodes else "not_assessed"
            record(
                "physical_network",
                status,
                bus.name,
                f"{len(bus.nodes)} modeled shared-bus attachment(s)."
                if stage_assessed
                else "Shared-bus connectivity is not assessed in the logical stage.",
                (bus.id,),
                mandatory=physical_required,
            )
            continue
        result = analyze_ethernet_network(graph, bus)
        networks[bus.id] = result
        if not result.assessed:
            record(
                "physical_network",
                "not_assessed",
                bus.name,
                "Physical Ethernet reachability is not assessed in the logical stage.",
                (bus.id,),
                mandatory=physical_required,
            )
            continue
        failed = result.scenarios[0].disconnected_members if result.scenarios else ()
        detail = (
            "Disconnected members: " + ", ".join(failed)
            if failed
            else "Normal Ethernet reachability checked for all members in this VLAN."
        )
        if result.configuration_errors:
            detail += " " + " ".join(result.configuration_errors)
        if result.loop_links:
            detail += " Uncontrolled forwarding loop: " + ", ".join(result.loop_links)
        record(
            "physical_network",
            "failed" if failed or result.configuration_errors or result.loop_links else "passed",
            bus.name,
            detail,
            (bus.id, *failed),
            mandatory=physical_required,
        )
        if bus.redundancy_requirement != "none":
            failures = [
                scenario for scenario in result.scenarios[1:] if scenario.disconnected_members
            ]
            blocked = not failed and (bool(result.loop_links) or len(result.scenarios) <= 1)
            record(
                "redundancy",
                "failed" if failed or failures else "blocked" if blocked else "passed",
                bus.name,
                "Failed scenarios: "
                + ", ".join(s.failed_link or "normal operation" for s in failures)
                if failures
                else "Single-link tolerance requires a connected normal forwarding topology and "
                "at least one relevant modeled link."
                if failed or blocked
                else "All modeled single-link failure scenarios preserve connectivity.",
                (bus.id, *(s.failed_link for s in failures if s.failed_link)),
                mandatory=physical_required,
            )

    for key, label, application in (
        ("power_architecture", "power architecture", scope.power_architecture),
        ("hardware_io", "hardware I/O", scope.hardware_io),
    ):
        source_key = "power" if key == "power_architecture" else "hardware_io"
        data = (resources or {}).get(source_key)
        status_value = data.get("status") if isinstance(data, dict) else None
        if status_value == "failed":
            status = "failed"
        elif status_value == "passed":
            status = "passed"
        else:
            status = "not_applicable" if application == "not_applicable" else "not_assessed"
        detail = "See the resource report for supply and allocation findings."
        record(key, status, label, detail, mandatory=application == "required")

    design_scope = {
        "DESIGN-REQUIREMENT": scope.functional_architecture,
        "DESIGN-FUNCTION": scope.functional_architecture,
        "DESIGN-TRACE": scope.requirements,
        "DESIGN-DEPLOYMENT": scope.software_deployment,
    }
    for issue in graph.design_findings:
        mandatory = (
            design_scope.get(issue.code) == "required"
            or maturity_stage == "production_baseline"
        )
        record(
            "design_completeness",
            "failed" if mandatory else "not_assessed",
            "design completeness",
            issue.message,
            (issue.entity_id,) if issue.entity_id else (),
            mandatory=mandatory,
        )

    if maturity_stage in {"safety_review", "production_baseline"}:
        pending_ffi = _pending_ffi_allocations(graph)
        if pending_ffi:
            record(
                "safety_ffi_review",
                "failed" if maturity_stage == "production_baseline" else "not_assessed",
                "FFI evidence review",
                f"{len(pending_ffi)} mixed-ASIL allocation(s) require approved FFI evidence.",
                tuple(pending_ffi),
                mandatory=(maturity_stage == "production_baseline"),
            )

    record(
        "design_rules",
        "failed" if findings else "passed",
        "built-in design rules",
        f"{len(findings)} error finding(s)." if findings else "No error findings.",
        tuple(ref for ref in findings if ":" in ref),
    )

    # Apply valid, approved, non-expired waivers to matching blockers
    active_blockers: list[Coverage] = []
    waived_blockers: list[Coverage] = []
    used_waivers: dict[str, dict[str, Any]] = {}
    for blocker in raw_blockers:
        matched = next(
            (w for w in valid_waivers if _waiver_matches_blocker(w, blocker, variant)),
            None,
        )
        if matched is not None:
            waived_blockers.append(blocker)
            used_waivers[matched.id] = matched.model_dump(mode="json")
        else:
            active_blockers.append(blocker)

    active_waivers_tuple = tuple(used_waivers[k] for k in sorted(used_waivers))
    waiver_diags_tuple = tuple(waiver_diags)
    coverage_tuple = tuple(rows)
    blockers_tuple = tuple(active_blockers)
    waived_tuple = tuple(waived_blockers)

    health = build_health_summary(
        graph,
        variant,
        coverage=coverage_tuple,
        blockers=blockers_tuple,
        waived_blockers=waived_tuple,
        active_waivers=active_waivers_tuple,
        waiver_diagnostics=waiver_diags_tuple,
        drc_error_refs=findings,
        drc_warning_count=warning_count,
        safety_report=safety_report,
        analyzed_revision=analyzed_revision,
        maturity_stage=maturity_stage,
        policy_version=policy_version,
    )

    return Readiness(
        coverage=coverage_tuple,
        blockers=blockers_tuple,
        networks=networks,
        waived_blockers=waived_tuple,
        active_waivers=active_waivers_tuple,
        waiver_diagnostics=waiver_diags_tuple,
        maturity_stage=maturity_stage,
        policy_version=policy_version,
        health_summary=health,
    )


def require_release_ready(
    graph: ArchitectureGraph,
    variant: str = "",
    *,
    check_date: date | None = None,
) -> Readiness | None:
    """Apply the same policy after structural validation and DRC at either entry point."""
    if (
        not is_native_architecture_schema(graph.config.schema_version)
        and graph.config.release_policy is None
    ):
        return None
    from arction.core.resource_reports import build_resource_report

    readiness = assess_architecture(
        graph,
        variant,
        resources=build_resource_report(graph),
        check_date=check_date,
    )
    if readiness.blockers:
        first = readiness.blockers[0]
        raise ValueError(f"Release blocked ({first.scope}): {first.detail}")
    return readiness
