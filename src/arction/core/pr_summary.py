"""GitHub Pull Request semantic architecture review pack generator (COL02-GH, ADR 0049)."""

from __future__ import annotations

import fnmatch
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from arction.analysis.latency import analyze_latency
from arction.analysis.safety import analyze_safety
from arction.core.ci_validate import redact_host_text
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.core.readiness import assess_architecture
from arction.core.slicer import slice_project_variant
from arction.editor.documents import Record
from arction.editor.persistence import Sources, read_sources
from arction.editor.session import _read_rows, compute_object_diff
from arction.editor.validation import validate

_LAYER_DOMAIN_HINTS: dict[str, tuple[str, str]] = {
    "safety": (
        "Functional Safety (ISO 26262)",
        "Verify HARA, ASIL allocation, FMEA, and SPF impact",
    ),
    "security": (
        "Cybersecurity & OTA (ISO/SAE 21434)",
        "Verify zones, access rules, crypto controls, IDPS, and OTA interlocks",
    ),
    "topology": (
        "Hardware & Physical Topology",
        "Verify ECU ports, power budgets, Ethernet links, and BOM catalog entries",
    ),
    "interfaces": (
        "Communication & Signals",
        "Verify frame packing, bitrates, PDUs, SOA services, and UDS DIDs/DTCs",
    ),
    "deployment": (
        "Deployment & Routing",
        "Verify software allocations, bus bindings, gateway routing, and diagnostic paths",
    ),
    "functional": (
        "Functional & Timing Architecture",
        "Verify function decomposition, functional chains, state machines, and WCRT budgets",
    ),
    "requirements": (
        "Requirements & Traceability",
        "Verify ReqIF updates, suspect reviews, and downward coverage",
    ),
    "variants": (
        "Product Line & Variants",
        "Verify feature constraints and per-variant slice consistency",
    ),
    "arction.yaml": (
        "Architecture Governance",
        "Verify schema version, release maturity policy, and active waivers",
    ),
}


def parse_codeowners(codeowners_path: Path) -> list[tuple[str, list[str]]]:
    """Parse a GitHub CODEOWNERS file into ordered `(pattern, owners)` rules."""
    if not codeowners_path.is_file():
        return []
    rules: list[tuple[str, list[str]]] = []
    for raw_line in codeowners_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        pattern = parts[0].lstrip("/")
        owners = [p for p in parts[1:] if p.startswith("@") or "@" in p]
        if owners:
            rules.append((pattern, owners))
    return rules


def match_codeowners(
    changed_files: list[str], rules: list[tuple[str, list[str]]]
) -> dict[str, list[str]]:
    """Return `{owner: [matched_files...]}` following GitHub last-match-wins precedence."""
    owner_files: dict[str, list[str]] = {}
    for rel_path in sorted(set(changed_files)):
        matched_owners: list[str] = []
        for pattern, owners in rules:
            norm_pat = pattern.rstrip("/")
            if (
                rel_path == norm_pat
                or rel_path.startswith(norm_pat + "/")
                or fnmatch.fnmatch(rel_path, pattern)
                or fnmatch.fnmatch(rel_path, pattern + "*")
                or pattern == "*"
            ):
                matched_owners = owners
        for owner in matched_owners:
            owner_files.setdefault(owner, []).append(rel_path)
    return {owner: sorted(set(files)) for owner, files in sorted(owner_files.items())}


def _build_primary_graph(root: Path, sources: Sources) -> ArchitectureGraph | None:
    loaded = load_project(root, sources=sources)
    if loaded.errors:
        return None
    target = loaded
    if loaded.variants:
        vid = loaded.config.default_variant or loaded.variants[0].id
        try:
            target = slice_project_variant(loaded, vid)
        except ValueError:
            target = loaded
    graph, _diags = build_graph(target)
    return graph


def _summarize_metrics(graph: ArchitectureGraph | None) -> dict[str, Any]:
    if graph is None:
        return {}
    safety_rep = analyze_safety(graph)
    latency_rep = analyze_latency(graph)
    chain_wcrt = {
        ch.chain_id: {
            "wcrt_ms": round(ch.wcrt_ms, 3) if ch.wcrt_ms is not None else None,
            "budget_ms": ch.budget_ms,
            "within_budget": ch.within_budget,
        }
        for ch in latency_rep.chains
    }
    bus_loads = {
        b.bus_id: round(b.utilization * 100.0, 2)
        for b in latency_rep.buses
    }
    # Count known BOM cost items if present
    bom_items = len(graph.bom_catalog)
    bom_known_items = sum(1 for b in graph.bom_catalog.values() if b.unit_cost is not None)
    bom_unknown_items = bom_items - bom_known_items
    bom_known_sum = round(
        sum(float(b.unit_cost) for b in graph.bom_catalog.values() if b.unit_cost is not None), 2
    )
    return {
        "spf_count": int(safety_rep.summary.all_asil_spf_records),
        "safety_goals": len(graph.safety_goals),
        "safety_mechanisms": len(graph.safety_mechanisms),
        "security_zones": len(graph.security_zones),
        "security_controls": len(graph.security_controls),
        "ota_campaigns": len(graph.ota_campaigns),
        "e2e_only_flows": sum(1 for f in graph.security_data_flows.values() if f.e2e_only),
        "chain_wcrt": chain_wcrt,
        "bus_loads": bus_loads,
        "bom": {
            "catalog_items": bom_items,
            "known_priced_items": bom_known_items,
            "unknown_priced_items": bom_unknown_items,
            "catalog_known_sum": bom_known_sum,
        },
    }


@dataclass
class PrSummaryReport:
    """Structured GitHub Pull Request architecture review pack (COL02-GH)."""

    project_name: str
    schema_version: str
    changed_files: list[str]
    object_diff: Record
    impact: dict[str, Any]
    codeowners_checklist: list[dict[str, Any]]
    domain_checklist: list[dict[str, Any]]
    active_waivers: list[dict[str, Any]]
    outstanding_items: list[dict[str, Any]]
    markdown: str = field(default="")

    def to_dict(self) -> dict[str, Any]:
        return {
            "project_name": self.project_name,
            "schema_version": self.schema_version,
            "changed_files": self.changed_files,
            "object_diff": self.object_diff,
            "impact": self.impact,
            "codeowners_checklist": self.codeowners_checklist,
            "domain_checklist": self.domain_checklist,
            "active_waivers": self.active_waivers,
            "outstanding_items": self.outstanding_items,
        }


def build_pr_summary_from_sources(
    *,
    base_root: Path,
    base_sources: Sources,
    head_root: Path,
    head_sources: Sources,
    codeowners_path: Path | None = None,
    redact_paths: bool = True,
) -> PrSummaryReport:
    """Generate a GitHub PR review pack comparing `base_sources` against `head_sources`."""
    obj_diff = compute_object_diff(base_sources, head_sources)
    changed_files: list[str] = list(obj_diff.get("files", []))

    base_graph = _build_primary_graph(base_root, base_sources)
    head_graph = _build_primary_graph(head_root, head_sources)
    head_loaded = load_project(head_root, sources=head_sources)
    head_rows = _read_rows(head_sources)
    head_report = validate(head_root, head_sources, head_rows, incremental=False, revision=0)

    base_m = _summarize_metrics(base_graph)
    head_m = _summarize_metrics(head_graph)

    # Timing & bus load deltas
    timing_deltas: list[dict[str, Any]] = []
    b_chains = base_m.get("chain_wcrt", {})
    h_chains = head_m.get("chain_wcrt", {})
    for cid in sorted(set(b_chains) | set(h_chains)):
        bw = b_chains.get(cid, {}).get("wcrt_ms")
        hw = h_chains.get(cid, {}).get("wcrt_ms")
        if bw != hw:
            timing_deltas.append(
                {
                    "chain_id": cid,
                    "before_wcrt_ms": bw,
                    "after_wcrt_ms": hw,
                    "delta_ms": round(hw - bw, 3) if bw is not None and hw is not None else None,
                }
            )

    load_deltas: list[dict[str, Any]] = []
    b_loads = base_m.get("bus_loads", {})
    h_loads = head_m.get("bus_loads", {})
    for bid in sorted(set(b_loads) | set(h_loads)):
        bl = b_loads.get(bid)
        hl = h_loads.get(bid)
        if bl != hl:
            load_deltas.append(
                {
                    "bus_id": bid,
                    "before_load_pct": bl,
                    "after_load_pct": hl,
                    "delta_pct": round(hl - bl, 2) if bl is not None and hl is not None else None,
                }
            )

    impact: dict[str, Any] = {
        "safety": {
            "spf_before": base_m.get("spf_count"),
            "spf_after": head_m.get("spf_count"),
            "safety_goals_before": base_m.get("safety_goals"),
            "safety_goals_after": head_m.get("safety_goals"),
            "safety_mechanisms_before": base_m.get("safety_mechanisms"),
            "safety_mechanisms_after": head_m.get("safety_mechanisms"),
        },
        "cybersecurity": {
            "zones_before": base_m.get("security_zones"),
            "zones_after": head_m.get("security_zones"),
            "controls_before": base_m.get("security_controls"),
            "controls_after": head_m.get("security_controls"),
            "ota_campaigns_before": base_m.get("ota_campaigns"),
            "ota_campaigns_after": head_m.get("ota_campaigns"),
            "e2e_only_flows_after": head_m.get("e2e_only_flows"),
        },
        "timing_deltas": timing_deltas,
        "bus_load_deltas": load_deltas,
        "bom": {
            "before": base_m.get("bom", {}),
            "after": head_m.get("bom", {}),
        },
    }

    # CODEOWNERS resolution
    resolved_co = codeowners_path
    if resolved_co is None:
        for cand in (
            head_root / ".github" / "CODEOWNERS",
            head_root / "CODEOWNERS",
            head_root / "docs" / "CODEOWNERS",
        ):
            if cand.is_file():
                resolved_co = cand
                break
    co_rules = parse_codeowners(resolved_co) if resolved_co is not None else []
    matched_co = match_codeowners(changed_files, co_rules)
    codeowners_checklist = [
        {"owner": owner, "files": files, "checked": False}
        for owner, files in matched_co.items()
    ]

    # Layer-based domain review checklist
    touched_layers = sorted(
        {
            "arction.yaml" if f == "arction.yaml" else f.split("/", 1)[0]
            for f in changed_files
        }
    )
    domain_checklist = [
        {
            "layer": layer,
            "domain": _LAYER_DOMAIN_HINTS.get(layer, (layer, "Review architectural changes"))[0],
            "guidance": _LAYER_DOMAIN_HINTS.get(layer, (layer, "Review architectural changes"))[1],
        }
        for layer in touched_layers
    ]

    # Active waivers & unresolved items
    active_waivers_by_id: dict[str, dict[str, Any]] = {}
    if head_graph is not None:
        readiness = assess_architecture(head_graph, head_graph.active_variant or "")
        for w in readiness.active_waivers:
            wid = str(w.get("id") or "")
            if wid:
                active_waivers_by_id[wid] = dict(w)
    if head_loaded.config.release_policy is not None:
        for waiver in head_loaded.config.release_policy.waivers:
            if waiver.status == "approved" and waiver.id not in active_waivers_by_id:
                active_waivers_by_id[waiver.id] = waiver.model_dump(mode="json")
    active_waivers = [active_waivers_by_id[k] for k in sorted(active_waivers_by_id)]

    outstanding_items: list[dict[str, Any]] = []
    for item in (*head_report.issues, *head_report.release_blockers):
        msg = str(item.get("message", ""))
        if redact_paths:
            msg = redact_host_text(msg, root=head_root)
        outstanding_items.append(
            {
                "issue_key": item.get("issue_key"),
                "code": item.get("code"),
                "severity": item.get("severity"),
                "entity_id": item.get("id"),
                "variant": item.get("variant") or "global",
                "message": msg,
            }
        )

    summary = PrSummaryReport(
        project_name=head_loaded.config.project_name,
        schema_version=head_loaded.config.schema_version,
        changed_files=changed_files,
        object_diff=obj_diff,
        impact=impact,
        codeowners_checklist=codeowners_checklist,
        domain_checklist=domain_checklist,
        active_waivers=active_waivers,
        outstanding_items=outstanding_items,
    )
    summary.markdown = render_pr_summary_markdown(summary)
    return summary


def build_pr_summary(
    base_dir: Path,
    head_dir: Path,
    *,
    codeowners_path: Path | None = None,
    redact_paths: bool = True,
) -> PrSummaryReport:
    """Compare two local Arction project directories and produce a GitHub PR review pack."""
    b_root = base_dir.resolve(strict=True)
    h_root = head_dir.resolve(strict=True)
    return build_pr_summary_from_sources(
        base_root=b_root,
        base_sources=read_sources(b_root),
        head_root=h_root,
        head_sources=read_sources(h_root),
        codeowners_path=codeowners_path,
        redact_paths=redact_paths,
    )


def render_pr_summary_markdown(report: PrSummaryReport) -> str:
    """Format a GitHub Pull Request architecture review comment."""
    added = report.object_diff.get("added", [])
    modified = report.object_diff.get("modified", [])
    deleted = report.object_diff.get("deleted", [])

    title_line = (
        f"## Arction Architecture PR Review — `{report.project_name}` "
        f"(Schema `{report.schema_version}`)"
    )
    lines: list[str] = [
        title_line,
        "",
        "### 1. Semantic Object Diff",
        f"- **Changed files:** {len(report.changed_files)}",
        f"- **Entities:** +{len(added)} added, ~{len(modified)} modified, -{len(deleted)} deleted",
        "",
    ]

    if added:
        lines.append("**Added entities:**")
        for item in added[:30]:
            lines.append(f"- `{item['id']}` ({item['kind']}, `{item['file']}`)")
        lines.append("")
    if modified:
        lines.append("**Modified entities:**")
        for item in modified[:30]:
            fields = ", ".join(c["field"] for c in item.get("changes", [])[:6])
            lines.append(f"- `{item['id']}` ({item['kind']}, `{item['file']}`): {fields}")
        lines.append("")
    if deleted:
        lines.append("**Deleted entities:**")
        for item in deleted[:30]:
            lines.append(f"- `{item['id']}` ({item['kind']}, `{item['file']}`)")
        lines.append("")

    # Impact summary
    saf = report.impact.get("safety", {})
    sec = report.impact.get("cybersecurity", {})
    bom_after = report.impact.get("bom", {}).get("after", {})
    spf_s = f"SPF `{saf.get('spf_before')}` -> `{saf.get('spf_after')}`"
    sg_s = (
        f"Safety Goals `{saf.get('safety_goals_before')}` -> "
        f"`{saf.get('safety_goals_after')}`"
    )
    sm_s = (
        f"Mechanisms `{saf.get('safety_mechanisms_before')}` -> "
        f"`{saf.get('safety_mechanisms_after')}`"
    )
    z_s = f"Zones `{sec.get('zones_before')}` -> `{sec.get('zones_after')}`"
    c_s = f"Controls `{sec.get('controls_before')}` -> `{sec.get('controls_after')}`"
    o_s = (
        f"OTA Campaigns `{sec.get('ota_campaigns_before')}` -> "
        f"`{sec.get('ota_campaigns_after')}`"
    )
    timing_n = len(report.impact.get("timing_deltas", []))
    load_n = len(report.impact.get("bus_load_deltas", []))
    lines.extend(
        [
            "### 2. Engineering Impact Summary",
            f"- **Safety:** {spf_s}, {sg_s}, {sm_s}",
            f"- **Cybersecurity & OTA:** {z_s}, {c_s}, {o_s}, "
            f"E2E-only flows `{sec.get('e2e_only_flows_after')}`",
            f"- **Timing deltas:** {timing_n} chain(s) changed",
            f"- **Bus load deltas:** {load_n} bus(es) changed",
            f"- **BOM catalog:** {bom_after.get('catalog_items', 0)} items "
            f"({bom_after.get('known_priced_items', 0)} priced, "
            f"{bom_after.get('unknown_priced_items', 0)} unknown)",
            "",
        ]
    )

    lines.append("### 3. Domain & CODEOWNERS Review Checklist")
    if report.codeowners_checklist:
        for entry in report.codeowners_checklist:
            files_preview = ", ".join(f"`{f}`" for f in entry["files"][:5])
            lines.append(f"- [ ] {entry['owner']} — review {files_preview}")
    if report.domain_checklist:
        for dom in report.domain_checklist:
            lines.append(f"- [ ] **{dom['domain']}** (`{dom['layer']}`): {dom['guidance']}")
    if not report.codeowners_checklist and not report.domain_checklist:
        lines.append("- No architectural files changed.")
    lines.append("")

    lines.append("### 4. Active Waivers & Outstanding Items")
    if report.active_waivers:
        lines.append("**Active Waivers:**")
        for w in report.active_waivers:
            wid = w.get("id", "?")
            wrule = w.get("rule_id", "?")
            went = w.get("entity_id") or "project"
            wapp = w.get("approver") or "unspecified"
            wexp = w.get("expires_at") or "none"
            lines.append(
                f"- `{wid}` (`{wrule}` on `{went}`) — approver: `{wapp}`, expires: `{wexp}`"
            )
    else:
        lines.append("- Active waivers: none")

    errs = [i for i in report.outstanding_items if i.get("severity") == "ERROR"]
    warns = [i for i in report.outstanding_items if i.get("severity") == "WARNING"]
    lines.append(f"- Outstanding errors/blockers: **{len(errs)}**, warnings: **{len(warns)}**")
    for item in errs[:15]:
        lines.append(
            f"  - `[ERROR]` `{item.get('code')}` (`{item.get('issue_key')}`): {item.get('message')}"
        )
    lines.append("")
    return "\n".join(lines)
