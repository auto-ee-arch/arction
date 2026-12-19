"""Studio validation never loads project plugins or Python entry points."""

from __future__ import annotations

import threading
from collections.abc import Callable, Collection
from dataclasses import dataclass, field
from pathlib import Path

from arction.analysis.traceability import build_requirement_trace_index
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import Diagnostic, load_project
from arction.core.readiness import assess_architecture, blocked_coverage, blocked_health_summary
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_project_variant
from arction.drc import create_default_engine
from arction.drc.base import DRCEngine, Finding, ValidationCancelledError
from arction.editor.documents import LAYERS, Record, identity, parse
from arction.editor.persistence import Sources, differences

ProgressCallback = Callable[[str, int], None]


# Map each built-in DRC rule to the exact source layers it reads.
# Any rule not listed here is conservatively treated as depending on all layers.
ALL_LAYERS: frozenset[str] = frozenset(
    {
        "project",
        "requirements",
        "functional",
        "interfaces",
        "topology",
        "deployment",
        "variants",
        "safety",
        "security",
    }
)

RULE_LAYER_DEPS: dict[str, frozenset[str]] = {
    "DRC-NET-001": frozenset({"interfaces", "topology", "deployment"}),
    "DRC-NET-002": frozenset({"interfaces", "topology", "deployment", "project"}),
    "DRC-NET-003": frozenset({"functional", "interfaces", "topology", "deployment"}),
    "DRC-NET-004": frozenset({"interfaces", "topology", "deployment"}),
    "DRC-NET-005": frozenset({"topology"}),
    "DRC-NET-006": frozenset({"topology"}),
    "DRC-NET-007": frozenset({"interfaces", "topology", "deployment", "project"}),
    "DRC-NET-008": frozenset({"interfaces", "topology", "deployment"}),
    "DRC-HW-001": frozenset({"functional", "topology", "deployment"}),
    "DRC-PWR-001": frozenset({"topology", "project"}),
    "DRC-HW-002": frozenset({"functional", "interfaces", "topology", "deployment"}),
    "DRC-HW-003": frozenset({"topology"}),
    "DRC-RES-001": frozenset({"functional", "topology", "deployment", "project"}),
    "DRC-SAF-001": frozenset({"functional", "topology", "deployment"}),
    "DRC-SAF-002": frozenset({"functional", "interfaces", "topology", "deployment"}),
    "DRC-SAF-003": frozenset({"functional", "topology", "deployment"}),
    "DRC-SAF-004": frozenset({"functional", "interfaces", "topology", "deployment", "project"}),
    "DRC-SAF-005": frozenset({"functional", "interfaces", "topology", "deployment", "safety"}),
    "DRC-BEH-001": frozenset({"functional"}),
    "DRC-BEH-002": frozenset({"functional", "interfaces"}),
    "DRC-TIM-001": frozenset({"functional", "interfaces", "topology", "deployment", "project"}),
    "DRC-SEC-001": frozenset({"security", "topology", "interfaces", "deployment"}),
    "DRC-SEC-002": frozenset({"security", "functional", "topology", "deployment"}),
}


@dataclass(frozen=True)
class IncrementalPlan:
    """Computed scope of an incremental validation pass."""

    full: bool
    changed_files: tuple[str, ...]
    changed_layers: frozenset[str]
    affected_variants: frozenset[str] | None  # None means all variants
    affected_rules: frozenset[str] | None  # None means all rules


class LayerDependencyIndex:
    """Determines affected variants and DRC rule families from source diffs."""

    @staticmethod
    def layer_of(path: str) -> str:
        if path == "arction.yaml":
            return "project"
        return path.split("/", 1)[0]

    @classmethod
    def affected_rules_for_layers(
        cls,
        changed_layers: Collection[str],
        available_rules: Collection[str],
    ) -> frozenset[str]:
        changed = set(changed_layers)
        if not changed:
            return frozenset()
        if "project" in changed or "variants" in changed:
            return frozenset(available_rules)
        affected: set[str] = set()
        for rule_id in available_rules:
            deps = RULE_LAYER_DEPS.get(rule_id, ALL_LAYERS)
            if deps & changed:
                affected.add(rule_id)
        return frozenset(affected)

    @classmethod
    def _extract_explicit_variants(
        cls,
        text: str | None,
        known_variants: set[str],
    ) -> set[str] | None:
        """Return explicit variant set if every entity in `text` is scoped to known variants."""
        if text is None or not known_variants:
            return None
        try:
            doc = parse(text)
        except Exception:
            return None
        scoped: set[str] = set()
        for key, items in doc.items():
            if key not in LAYERS or not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, dict):
                    return None
                vspec = item.get("variants")
                if not isinstance(vspec, list) or not vspec:
                    return None
                for entry in vspec:
                    if not isinstance(entry, str) or entry not in known_variants:
                        return None
                    scoped.add(entry)
        return scoped

    @classmethod
    def plan(
        cls,
        prev_sources: Sources | None,
        next_sources: Sources,
        prev_report: Report | None,
        available_rules: Collection[str],
    ) -> IncrementalPlan:
        if prev_sources is None or prev_report is None:
            return IncrementalPlan(True, (), ALL_LAYERS, None, None)
        if not prev_report.can_reuse_cache:
            return IncrementalPlan(True, (), ALL_LAYERS, None, None)

        changed = tuple(differences(prev_sources, next_sources))
        if not changed:
            return IncrementalPlan(False, (), frozenset(), frozenset(), frozenset())

        changed_layers = frozenset(cls.layer_of(path) for path in changed)
        if "project" in changed_layers or "variants" in changed_layers:
            return IncrementalPlan(True, changed, changed_layers, None, None)

        known_variants = {v for v in prev_report.graphs if v}
        affected_variants: frozenset[str] | None = None
        if known_variants:
            scoped_union: set[str] = set()
            all_explicit = True
            for path in changed:
                prev_v = cls._extract_explicit_variants(prev_sources.get(path), known_variants)
                next_v = cls._extract_explicit_variants(next_sources.get(path), known_variants)
                if prev_sources.get(path) is not None and prev_v is None:
                    all_explicit = False
                    break
                if next_sources.get(path) is not None and next_v is None:
                    all_explicit = False
                    break
                if prev_v:
                    scoped_union.update(prev_v)
                if next_v:
                    scoped_union.update(next_v)
            if all_explicit:
                affected_variants = frozenset(scoped_union)

        affected_rules = cls.affected_rules_for_layers(changed_layers, available_rules)
        return IncrementalPlan(False, changed, changed_layers, affected_variants, affected_rules)


@dataclass
class Report:
    issues: list[Record] = field(default_factory=list)
    graphs: dict[str, ArchitectureGraph] = field(default_factory=dict)
    previews: dict[str, dict[str, Record]] = field(default_factory=dict)
    coverage: list[Record] = field(default_factory=list)
    release_blockers: list[Record] = field(default_factory=list)
    resources: dict[str, Record] = field(default_factory=dict)
    network_analysis: dict[str, Record] = field(default_factory=dict)
    trace_index: dict[str, dict[str, Record]] = field(default_factory=dict)
    health_summary: dict[str, Record] = field(default_factory=dict)
    analyzed_revision: int = 0
    incremental: bool = False
    future_schema_version: str | None = None
    # Internal cache for strict incremental parity
    can_reuse_cache: bool = False
    _variant_rule_findings: dict[str, dict[str, list[Finding]]] = field(
        default_factory=dict, repr=False
    )
    _variant_coverage: dict[str, list[Record]] = field(default_factory=dict, repr=False)
    _variant_blockers: dict[str, list[Record]] = field(default_factory=dict, repr=False)
    _variant_issues: dict[str, list[Record]] = field(default_factory=dict, repr=False)

    def blocked(self, reason: str, *, schema: bool = True, variant: str = "") -> None:
        cov = [
            item.as_record() for item in blocked_coverage(reason, schema=schema, variant=variant)
        ]
        self.coverage.extend(cov)
        self._variant_coverage.setdefault(variant, []).extend(cov)
        blocker: Record = {
            "code": "RELEASE-BLOCKED",
            "severity": "ERROR",
            "message": reason,
            "id": None,
            "variant": variant,
        }
        self.release_blockers.append(blocker)
        self._variant_blockers.setdefault(variant, []).append(blocker)
        affected = [
            str(i["id"]) for i in self.issues if isinstance(i.get("id"), str) and i.get("id")
        ]
        self.health_summary[variant] = blocked_health_summary(
            reason,
            schema=schema,
            variant=variant,
            analyzed_revision=self.analyzed_revision,
            affected_ids=affected,
        ).as_record()

    def assess(
        self,
        graph: ArchitectureGraph,
        variant: str,
        drc_errors: tuple[str, ...],
        drc_warnings: int = 0,
    ) -> None:
        resources = build_resource_report(graph)
        self.resources[variant] = resources
        self.trace_index[variant] = {
            req_id: row.model_dump(mode="json")
            for req_id, row in build_requirement_trace_index(graph).items()
        }
        readiness = assess_architecture(
            graph,
            variant,
            findings=drc_errors,
            warning_count=drc_warnings,
            resources=resources,
            analyzed_revision=self.analyzed_revision,
        )
        if readiness.health_summary is not None:
            self.health_summary[variant] = readiness.health_summary.as_record()
        cov = [item.as_record() for item in readiness.coverage]
        self.coverage.extend(cov)
        self._variant_coverage[variant] = cov
        self.network_analysis[variant] = readiness.network_report()
        for wdiag in readiness.waiver_diagnostics:
            rec = dict(wdiag)
            self.issues.append(rec)
            self._variant_issues.setdefault(variant, []).append(rec)
        v_blockers: list[Record] = []
        for item in readiness.blockers:
            ref = item.refs[0] if item.refs else None
            blocker: Record = {
                "code": "RELEASE-" + item.key.upper().replace("_", "-"),
                "severity": "ERROR",
                "message": item.detail,
                "id": ref,
                "variant": variant,
            }
            if ref and item.key == "physical_network":
                blocker["message"] = f"{item.scope} ({ref}) — {item.detail}"
                location = graph.location_of(ref)
                if location:
                    blocker.update(file=location.file, line=location.line)
                if item.status == "not_assessed" and ref in readiness.networks:
                    blocker.update(
                        field="modeling_stage",
                        hint="Review the ports and links, then set Modeling Stage to Physical "
                        "and validate reachability.",
                        quick_fixes=[
                            {
                                "fix_id": "set_network_physical",
                                "label": "Set Modeling Stage to physical",
                                "summary": f"Switch '{ref}' modeling_stage to 'physical'.",
                                "safe": True,
                            }
                        ],
                    )
            self.release_blockers.append(blocker)
            v_blockers.append(blocker)
        self._variant_blockers[variant] = v_blockers

    def errors(self, errors: list[Diagnostic], variant: str = "") -> None:
        for error in errors:
            rec: Record = {
                "code": error.code,
                "severity": "ERROR",
                "message": error.message,
                "id": error.entity_id,
                "file": error.location.file if error.location else "",
                "line": error.location.line if error.location else None,
                "variant": variant,
            }
            self.issues.append(rec)
            self._variant_issues.setdefault(variant, []).append(rec)

    def locate(self, rows: list[Record]) -> None:
        """Map schema paths, GRAPH-REF fields, duplicate IDs, and deterministic issue_keys."""
        by_position = {(row["file"], row["kind"], row.get("index")): row for row in rows}
        by_id = {row["id"]: row for row in rows}
        candidates: dict[tuple[str, str], list[Record]] = {}
        for row in rows:
            key = identity(row["data"])
            if key and row["id"].startswith("@draft:"):
                candidates.setdefault((row["file"], key), []).append(row)
        for issue in self.issues:
            name = issue.get("file")
            if name == "arction.yaml":
                issue["id"] = "@project"
                if issue["code"] == "LOAD-SCHEMA":
                    issue["field"] = issue["message"].split(":")[0].split(".")[0]
                elif issue["code"] == "LOAD-FUTURE-SCHEMA":
                    issue["field"] = "schema_version"
            elif issue["code"] == "LOAD-SCHEMA":
                path = issue["message"].partition(":")[0].split(".")
                if len(path) >= 2 and path[1].isdigit():
                    located = by_position.get((name, path[0], int(path[1])))
                    if located is not None:
                        issue["id"] = located["id"]
                        if len(path) > 2:
                            issue["field"] = ".".join(p for p in path[2:] if not p.isdigit())
                            if not issue["field"]:
                                issue["field"] = path[2]
            elif matches := candidates.get((str(name), str(issue.get("id")))):
                line = issue.get("line")
                owner = next((r for r in matches if r["data"].lc.line + 1 == line), matches[-1])
                issue["id"] = owner["id"]
                if issue["code"] == "GRAPH-DUP-ID":
                    issue["field"] = "failure_mode_id" if owner["kind"] == "fmea_ratings" else "id"
            elif issue["code"] in {"GRAPH-REF", "GRAPH-REF-REQ"} and not issue.get("field"):
                ref_owner = by_id.get(str(issue.get("id")))
                if ref_owner is not None:
                    ref_field, missing_ref = _locate_graph_ref_field(
                        ref_owner["data"], str(issue.get("message", ""))
                    )
                    if ref_field:
                        issue["field"] = ref_field
                    if missing_ref and not issue.get("dependency_chain"):
                        issue["dependency_chain"] = [
                            {"role": "referencing_entity", "id": str(ref_owner["id"])},
                            {"role": "missing_target", "id": missing_ref},
                        ]
        _assign_issue_keys(self.issues)
        _assign_issue_keys(self.release_blockers)

    def check(self, allow_drc: bool = False, variants: Collection[str] | None = None) -> None:
        allowed = set(variants) | {""} if variants is not None else None
        for issue in self.issues:
            if allowed is not None and issue.get("variant", "") not in allowed:
                continue
            if issue["severity"] == "ERROR" and not (allow_drc and issue.get("drc")):
                raise ValueError(f"{issue['code']}: {issue['message']}")


def _check_cancelled(cancel_token: threading.Event | None) -> None:
    if cancel_token is not None and cancel_token.is_set():
        raise ValidationCancelledError("Validation cancelled.")


def _emit_progress(progress_cb: ProgressCallback | None, stage: str, percent: int) -> None:
    if progress_cb is not None:
        progress_cb(stage, max(0, min(100, percent)))


def _findings_to_issues(
    graph: ArchitectureGraph, variant: str, findings: list[Finding]
) -> list[Record]:
    allocations: dict[str, list[str]] = {}
    if any(f.rule_id == "DRC-NET-003" for f in findings):
        by_port = {
            f"{component.id}.in.{port.name}": port.interface_ref
            for component in graph.components.values()
            for port in component.inputs
        }
        for allocation in graph.sorted_values(graph.io_allocations):
            if signal := by_port.get(allocation.port_ref):
                allocations.setdefault(signal, []).append(allocation.id)
    out: list[Record] = []
    for f in findings:
        rec: Record = {
            "code": f.rule_id,
            "severity": f.severity.value,
            "message": f.message,
            "id": f.entity_id,
            "variant": variant,
            "drc": True,
            "hint": f.hint,
            "file": f.location.file if f.location else "",
            "line": f.location.line if f.location else None,
        }
        if f.field:
            rec["field"] = f.field
        if f.actual_value is not None:
            rec["actual_value"] = f.actual_value
        if f.threshold is not None:
            rec["threshold"] = f.threshold
        if f.dependency_chain:
            rec["dependency_chain"] = list(f.dependency_chain)
        if f.quick_fixes:
            rec["quick_fixes"] = list(f.quick_fixes)
        if f.rule_id == "DRC-NET-003" and f.entity_id in allocations:
            rec["allocations"] = allocations[f.entity_id]
        out.append(rec)
    return out


def _find_value_path(node: object, needle: str, prefix: str = "") -> str | None:
    if isinstance(node, str):
        if node == needle:
            return prefix
        return None
    if isinstance(node, dict):
        for key, value in node.items():
            nxt = f"{prefix}.{key}" if prefix else str(key)
            found = _find_value_path(value, needle, nxt)
            if found:
                return found
    elif isinstance(node, list):
        for item in node:
            found = _find_value_path(item, needle, prefix)
            if found:
                return found
    return None


def _locate_graph_ref_field(data: Record, message: str) -> tuple[str | None, str | None]:
    """Find the field path inside `data` holding the broken reference cited in `message`."""
    import re

    quoted = re.findall(r"'([^']+)'", message)
    # Try quoted tokens in reverse order (typically the missing target is quoted last)
    for token in reversed(quoted):
        path = _find_value_path(data, token)
        if path and path != "id":
            return path, token
    return None, quoted[-1] if quoted else None


def _assign_issue_keys(issues: list[Record]) -> None:
    seen: dict[str, int] = {}
    for issue in issues:
        code = str(issue.get("code") or "ISSUE")
        variant = str(issue.get("variant") or "global")
        entity_id = str(issue.get("id") or "")
        field_name = str(issue.get("field") or "")
        base = f"{code}:{variant}:{entity_id}:{field_name}"
        count = seen.get(base, 0)
        seen[base] = count + 1
        issue["issue_key"] = base if count == 0 else f"{base}:{count}"


def _compile(
    root: Path,
    sources: Sources,
    *,
    previous: tuple[Sources, Report] | None = None,
    incremental: bool = True,
    cancel_token: threading.Event | None = None,
    progress_cb: ProgressCallback | None = None,
    revision: int = 0,
) -> Report:
    _check_cancelled(cancel_token)
    _emit_progress(progress_cb, "parse", 10)
    loaded = load_project(root, sources=sources)
    report = Report(analyzed_revision=revision, future_schema_version=loaded.future_schema_version)

    if loaded.config.drc.plugins:
        report.issues.append(
            {
                "code": "PLUGIN",
                "severity": "WARNING",
                "file": "arction.yaml",
                "message": "External rules disabled. Only built-in checks ran.",
            }
        )
    if loaded.errors:
        report.errors(loaded.errors)
        report.blocked(loaded.errors[0].message)
        _emit_progress(progress_cb, "complete", 100)
        return report

    _check_cancelled(cancel_token)
    _emit_progress(progress_cb, "graph", 25)
    full_graph, errors = build_graph(loaded, enforce_slot_uniqueness=not loaded.variants)
    report.errors(errors)
    if errors:
        report.blocked(errors[0].message, schema=False)
        _emit_progress(progress_cb, "complete", 100)
        return report

    if loaded.variants:
        report.trace_index[""] = {
            req_id: row.model_dump(mode="json")
            for req_id, row in build_requirement_trace_index(full_graph).items()
        }

    engine = create_default_engine(loaded.config, plugins=False)
    available_rules = [rule.rule_id for rule in engine.rules]
    prev_sources, prev_report = previous if (incremental and previous is not None) else (None, None)
    plan = LayerDependencyIndex.plan(prev_sources, sources, prev_report, available_rules)
    report.incremental = (
        not plan.full and prev_report is not None and prev_report.can_reuse_cache
    )

    variants = [v.id for v in loaded.variants] or [""]
    cancel_fn = cancel_token.is_set if cancel_token is not None else None
    all_variants_ok = True

    for idx, variant in enumerate(variants):
        _check_cancelled(cancel_token)
        pct = 30 + int((idx / max(len(variants), 1)) * 65)
        _emit_progress(progress_cb, f"drc:{variant or 'default'}", pct)

        can_reuse_variant = (
            report.incremental
            and prev_report is not None
            and plan.affected_variants is not None
            and variant not in plan.affected_variants
            and variant in prev_report.graphs
            and variant in prev_report._variant_rule_findings
        )
        if can_reuse_variant and prev_report is not None:
            report.graphs[variant] = prev_report.graphs[variant]
            report.previews[variant] = prev_report.previews[variant]
            report.resources[variant] = prev_report.resources[variant]
            report.network_analysis[variant] = prev_report.network_analysis[variant]
            report.trace_index[variant] = prev_report.trace_index[variant]
            if variant in prev_report.health_summary:
                hs = dict(prev_report.health_summary[variant])
                hs["analyzed_revision"] = revision
                report.health_summary[variant] = hs
            report._variant_rule_findings[variant] = prev_report._variant_rule_findings[variant]
            cov = list(prev_report._variant_coverage.get(variant, []))
            blockers = list(prev_report._variant_blockers.get(variant, []))
            v_issues = [dict(item) for item in prev_report._variant_issues.get(variant, [])]
            report._variant_coverage[variant] = cov
            report._variant_blockers[variant] = blockers
            report._variant_issues[variant] = v_issues
            report.coverage.extend(cov)
            report.release_blockers.extend(blockers)
            report.issues.extend(v_issues)
            continue

        if variant:
            project = slice_project_variant(loaded, variant)
            graph, errors = build_graph(project)
            report.errors(errors, variant)
            if errors:
                all_variants_ok = False
                report.blocked(errors[0].message, schema=False, variant=variant)
                continue
        else:
            project = loaded
            graph = full_graph

        report.graphs[variant] = graph
        report.previews[variant] = {
            item.id: item.model_dump(mode="json", by_alias=True, exclude_none=True)
            for key in LAYERS
            if key != "fmea_ratings"
            for item in getattr(project, key)
        }

        can_reuse_rules = (
            report.incremental
            and prev_report is not None
            and plan.affected_rules is not None
            and variant in prev_report._variant_rule_findings
        )
        if can_reuse_rules and prev_report is not None and plan.affected_rules is not None:
            cached_map = prev_report._variant_rule_findings[variant]
            rules_to_run = set(plan.affected_rules) | (set(available_rules) - set(cached_map))
            fresh_grouped = engine.run_grouped(
                graph,
                cancel_check=cancel_fn,
                rule_ids=rules_to_run,
            )
            merged_grouped: dict[str, list[Finding]] = {}
            for rule_id in available_rules:
                if rule_id in rules_to_run:
                    merged_grouped[rule_id] = fresh_grouped.get(rule_id, [])
                else:
                    merged_grouped[rule_id] = cached_map[rule_id]
        else:
            merged_grouped = engine.run_grouped(graph, cancel_check=cancel_fn)

        report._variant_rule_findings[variant] = merged_grouped
        findings = DRCEngine.sort_findings(
            [f for items in merged_grouped.values() for f in items]
        )

        _check_cancelled(cancel_token)
        report.assess(
            graph,
            variant,
            tuple(f.entity_id or f.rule_id for f in findings if f.severity.value == "ERROR"),
            drc_warnings=sum(1 for f in findings if f.severity.value == "WARNING"),
        )
        v_issues = _findings_to_issues(graph, variant, findings)
        report._variant_issues[variant] = v_issues
        report.issues.extend(v_issues)

    report.can_reuse_cache = all_variants_ok
    _emit_progress(progress_cb, "complete", 100)
    return report


def validate(
    root: Path,
    sources: Sources,
    rows: list[Record] | None = None,
    *,
    previous: tuple[Sources, Report] | None = None,
    incremental: bool = True,
    cancel_token: threading.Event | None = None,
    progress_cb: ProgressCallback | None = None,
    revision: int = 0,
) -> Report:
    """A failed analysis blocks release but leaves the editable snapshot intact."""
    try:
        report = _compile(
            root,
            sources,
            previous=previous,
            incremental=incremental,
            cancel_token=cancel_token,
            progress_cb=progress_cb,
            revision=revision,
        )
        if rows is not None:
            report.locate(rows)
        return report
    except ValidationCancelledError:
        raise
    except Exception as exc:
        # Keep the draft recoverable even when an analysis cannot handle its inputs.
        report = Report(analyzed_revision=revision)
        report.errors([Diagnostic("ANALYSIS", f"Validation failed: {exc}")])
        report.blocked(f"Validation failed: {exc}", schema=False)
        return report
