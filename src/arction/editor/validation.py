"""Studio validation never loads project plugins or Python entry points."""

from collections.abc import Collection
from dataclasses import dataclass, field
from pathlib import Path

from arction.analysis.traceability import build_requirement_trace_index
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import Diagnostic, load_project
from arction.core.readiness import assess_architecture, blocked_coverage
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_project_variant
from arction.drc import create_default_engine
from arction.editor.documents import LAYERS, Record, identity
from arction.editor.persistence import Sources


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

    def blocked(self, reason: str, *, schema: bool = True, variant: str = "") -> None:
        self.coverage.extend(
            item.as_record() for item in blocked_coverage(reason, schema=schema, variant=variant)
        )
        self.release_blockers.append({
            "code": "RELEASE-BLOCKED",
            "severity": "ERROR",
            "message": reason,
            "id": None,
            "variant": variant,
        })

    def assess(self, graph: ArchitectureGraph, variant: str, drc_errors: tuple[str, ...]) -> None:
        resources = build_resource_report(graph)
        self.resources[variant] = resources
        self.trace_index[variant] = {
            req_id: row.model_dump(mode="json")
            for req_id, row in build_requirement_trace_index(graph).items()
        }
        readiness = assess_architecture(graph, variant, findings=drc_errors, resources=resources)
        self.coverage.extend(item.as_record() for item in readiness.coverage)
        self.network_analysis[variant] = readiness.network_report()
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
                    )
            self.release_blockers.append(blocker)

    def errors(self, errors: list[Diagnostic], variant: str = "") -> None:
        for error in errors:
            self.issues.append(
                {
                    "code": error.code,
                    "severity": "ERROR",
                    "message": error.message,
                    "id": error.entity_id,
                    "file": error.location.file if error.location else "",
                    "line": error.location.line if error.location else None,
                    "variant": variant,
                }
            )

    def locate(self, rows: list[Record]) -> None:
        """Map schema paths and duplicate IDs back to individual form controls."""
        by_position = {(row["file"], row["kind"], row.get("index")): row for row in rows}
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
            elif issue["code"] == "LOAD-SCHEMA":
                path = issue["message"].partition(":")[0].split(".")
                if len(path) >= 2 and path[1].isdigit():
                    located = by_position.get((name, path[0], int(path[1])))
                    if located is not None:
                        issue["id"] = located["id"]
                        if len(path) > 2:
                            issue["field"] = path[2]
            elif matches := candidates.get((str(name), str(issue.get("id")))):
                line = issue.get("line")
                owner = next((r for r in matches if r["data"].lc.line + 1 == line), matches[-1])
                issue["id"] = owner["id"]
                if issue["code"] == "GRAPH-DUP-ID":
                    issue["field"] = "failure_mode_id" if owner["kind"] == "fmea_ratings" else "id"

    def check(self, allow_drc: bool = False, variants: Collection[str] | None = None) -> None:
        allowed = set(variants) | {""} if variants is not None else None
        for issue in self.issues:
            if allowed is not None and issue.get("variant", "") not in allowed:
                continue
            if issue["severity"] == "ERROR" and not (allow_drc and issue.get("drc")):
                raise ValueError(f"{issue['code']}: {issue['message']}")


def _compile(root: Path, sources: Sources) -> Report:
    loaded = load_project(root, sources=sources)
    report = Report()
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
        return report
    full_graph, errors = build_graph(loaded, enforce_slot_uniqueness=not loaded.variants)
    report.errors(errors)
    if errors:
        report.blocked(errors[0].message, schema=False)
        return report
    if loaded.variants:
        report.trace_index[""] = {
            req_id: row.model_dump(mode="json")
            for req_id, row in build_requirement_trace_index(full_graph).items()
        }
    engine = create_default_engine(loaded.config, plugins=False)
    for variant in [v.id for v in loaded.variants] or [""]:
        if variant:
            project = slice_project_variant(loaded, variant)
            graph, errors = build_graph(project)
            report.errors(errors, variant)
            if errors:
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
        findings = engine.run(graph)
        report.assess(
            graph,
            variant,
            tuple(
                f.entity_id or f.rule_id
                for f in findings
                if f.severity.value == "ERROR"
            ),
        )
        # Preserve the sliced port-to-allocation links for diagnostic navigation.
        allocations: dict[str, list[str]] = {}
        if any(f.rule_id == "DRC-NET-003" for f in findings):
            by_port = {
                f"{component.id}.in.{port.name}": port.interface_ref
                for component in graph.components.values() for port in component.inputs
            }
            for allocation in graph.sorted_values(graph.io_allocations):
                if signal := by_port.get(allocation.port_ref):
                    allocations.setdefault(signal, []).append(allocation.id)
        for f in findings:
            report.issues.append(
                {
                    "code": f.rule_id,
                    "severity": f.severity.value,
                    "message": f.message,
                    "id": f.entity_id,
                    "variant": variant,
                    "drc": True,
                    "hint": f.hint,
                    "file": f.location.file if f.location else "",
                    "line": f.location.line if f.location else None,
                    **({"allocations": allocations[f.entity_id]}
                       if f.rule_id == "DRC-NET-003" and f.entity_id in allocations else {}),
                }
            )
    return report


def validate(root: Path, sources: Sources, rows: list[Record] | None = None) -> Report:
    """A failed analysis blocks release but leaves the editable snapshot intact."""
    try:
        report = _compile(root, sources)
        if rows is not None:
            report.locate(rows)
        return report
    except Exception as exc:
        # Keep the draft recoverable even when an analysis cannot handle its inputs.
        report = Report()
        report.errors([Diagnostic("ANALYSIS", f"Validation failed: {exc}")])
        report.blocked(f"Validation failed: {exc}", schema=False)
        return report
