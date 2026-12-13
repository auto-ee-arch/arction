"""Studio validation never loads project plugins or Python entry points."""

from dataclasses import dataclass, field
from pathlib import Path

from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import Diagnostic, load_project
from arction.core.slicer import slice_project_variant
from arction.drc import create_default_engine
from arction.editor.documents import LAYERS, Record, identity
from arction.editor.persistence import Sources


@dataclass
class Report:
    issues: list[Record] = field(default_factory=list)
    graphs: dict[str, ArchitectureGraph] = field(default_factory=dict)
    previews: dict[str, dict[str, Record]] = field(default_factory=dict)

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

    def check(self, allow_drc: bool = False) -> None:
        for issue in self.issues:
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
        return report
    _, errors = build_graph(loaded, enforce_slot_uniqueness=not loaded.variants)
    report.errors(errors)
    if errors:
        return report
    engine = create_default_engine(loaded.config, plugins=False)
    for variant in [v.id for v in loaded.variants] or [""]:
        project = slice_project_variant(loaded, variant) if variant else loaded
        graph, errors = build_graph(project)
        report.errors(errors, variant)
        if errors:
            continue
        report.graphs[variant] = graph
        report.previews[variant] = {
            item.id: item.model_dump(mode="json", by_alias=True, exclude_none=True)
            for key in LAYERS
            if key != "fmea_ratings"
            for item in getattr(project, key)
        }
        for f in engine.run(graph):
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
        return report
