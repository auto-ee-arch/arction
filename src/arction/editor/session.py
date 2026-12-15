"""A versioned editing session. History stores immutable source strings, not compiled graphs."""

from __future__ import annotations

import difflib
import json
from pathlib import Path

from arction.editor.documents import (
    LAYERS,
    NATIVE_LAYERS,
    NATIVE_SCHEMAS,
    SCHEMAS,
    Record,
    entities,
    identity,
    merge,
    parse,
    render,
)
from arction.editor.persistence import Sources, Store, differences, read_sources, target
from arction.editor.references import references
from arction.editor.sync import merge_sources
from arction.editor.validation import validate
from arction.exporters.graph_json import build_graph_json_payload

NESTED = ("channels", "connectors", "wires", "splices", "inline_connectors")


def _nested(rows: list[Record]) -> list[Record]:
    return [
        {"id": identity(child), "kind": kind, "data": child, "file": row["file"]}
        for row in rows
        for kind in NESTED
        if isinstance(row["data"].get(kind), list)
        for child in row["data"][kind]
        if isinstance(child, dict) and identity(child)
    ]


def _read_rows(sources: Sources) -> list[Record]:
    return entities({k: parse(v) for k, v in sources.items()})


class ProjectSession:
    def __init__(self, path: Path) -> None:
        path = path.resolve(strict=True)
        self.root = path.parent if path.name == "arction.yaml" and path.is_file() else path
        self.store = Store(self.root)
        self.store.recover()
        self.base = self.sources = read_sources(self.root)
        self.recovery, self.pending = self.store.pending(self.base)
        self.undo: list[Sources] = []
        self.redo: list[Sources] = []
        self.version = 0
        self.sync_disk: Sources | None = None
        self.sync_revision = 0
        self.rows = _read_rows(self.sources)
        self.report = validate(self.root, self.sources, self.rows)

    def reserved_ids(self) -> list[str]:
        return [identity(row["data"]) for row in [*self.rows, *_nested(self.rows)]]

    def state(self) -> Record:
        return {
            "root": str(self.root),
            "version": self.version,
            "recovery": self.recovery,
            "rows": self.rows,
            "files": list(self.sources),
            "dirty": differences(self.base, self.sources),
            "undo": bool(self.undo),
            "redo": bool(self.redo),
            "issues": self.report.issues,
            "coverage": self.report.coverage,
            "network_analysis": self.report.network_analysis,
            "release_blockers": self.report.release_blockers,
            "resources": self.report.resources,
            "trace_index": self.report.trace_index,
            "active": {v: list(items) for v, items in self.report.previews.items()},
        }

    def _accept(self, sources: Sources) -> None:
        rows = _read_rows(sources)
        report = validate(self.root, sources, rows)
        self.store.autosave(self.base, sources)
        self.rows, self.sources, self.report = rows, sources, report
        self.version += 1

    def _put(
        self, docs: dict[str, Record], by_id: dict[str, Record], p: Record, create: bool
    ) -> None:
        data = p["data"]
        if not isinstance(data, dict):
            raise ValueError("Expected object properties.")
        if create:
            kind, name = p["kind"], p["file"]
            if self.rows[0]["data"].get("schema_version") == "1.2" and kind not in NATIVE_LAYERS:
                raise ValueError("This object type is not available in schema 1.2.")
            target(self.root, name)
            if name.split("/")[0] != LAYERS.get(kind):
                raise ValueError("Select a file in the correct layer.")
            if name not in docs and any(k.casefold() == name.casefold() for k in docs):
                raise ValueError("The file already exists under different casing.")
            if name not in docs:
                docs[name] = parse("")
            docs[name].setdefault(kind, []).append(merge(None, data))
            return
        row = by_id.get(p["id"])
        if not row or row["kind"] != p.get("kind", row["kind"]):
            raise ValueError("Cannot identify a unique source object.")
        if not row["id"].startswith("@") and identity(data) != row["id"]:
            raise ValueError("Use Rename to change an ID.")
        if (
            row["kind"] == "project"
            and row["data"].get("design_scope")
            and not data.get("design_scope")
        ):
            data = {**data, "design_scope": row["data"]["design_scope"]}
        if row["kind"] == "project" and data.get("schema_version", "1.0") != row["data"].get(
            "schema_version", "1.0",
        ):
            raise ValueError("Use Upgrade schema to change the project schema version.")
        merge(row["data"], data)

    def _edit(self, method: str, p: Record) -> Record:
        docs = {k: parse(v) for k, v in self.sources.items()}
        rows = entities(docs)
        by_id = {r["id"]: r for r in rows}
        if method == "project.batch":
            # Resolve updates against the original snapshot. All writes below are
            # private until the entire batch has round-tripped successfully.
            for entry in p["rows"]:
                self._put(docs, by_id, entry, entry.get("create") or not entry.get("id"))
        elif method in {
            "entity.create",
            "entity.update",
            "relation.connect",
            "relation.disconnect",
        }:
            self._put(docs, by_id, p, method == "entity.create")
        else:
            matches = [row for row in rows if row["id"] == p.get("id")]
            nested = _nested(rows)
            if method in {"entity.references", "entity.rename"}:
                matches.extend(r for r in nested if r["id"] == p["id"])
            if len(matches) != 1:
                raise ValueError("Cannot identify a unique source object.")
            row = matches[0]
            key = row["kind"]
            item = row["data"]
            old = row["id"]
            if method in {"entity.references", "entity.rename", "entity.delete"}:
                if key == "project":
                    raise ValueError("The manifest cannot be renamed or deleted.")
                new = p["new"] if method == "entity.rename" else "__reference_query__"
                if method == "entity.rename" and (
                    not new or any(identity(r["data"]) == new for r in [*rows, *nested])
                ):
                    raise ValueError("Enter a new, unique ID.")
                # Synthetic handles never represent a unique reference target.
                refs = [] if old.startswith("@draft:") else references(rows, old, new)
                if method == "entity.delete":
                    for child in _nested([row]):
                        refs.extend(references(rows, child["id"], new))
                    refs = [ref for ref in refs if ref["id"] != old]
                if method == "entity.references" or p.get("preview"):
                    return {"references": refs}
                if method == "entity.delete":
                    if refs:
                        raise ValueError(
                            f"Referenced by {refs[0]['id']} and {len(refs) - 1} other fields."
                            " Disconnect first."
                        )
                    del docs[row["file"]][key][row["index"]]
                else:
                    item["failure_mode_id" if key == "fmea_ratings" else "id"] = new
            else:
                raise ValueError("Unsupported command.")
        updated = self.sources.copy()
        for name, doc in docs.items():
            source = self.sources.get(name, "")
            if name not in self.sources or json.dumps(doc) != json.dumps(parse(source)):
                text = render(doc, source)
                if json.dumps(parse(text), ensure_ascii=False) != json.dumps(
                    doc, ensure_ascii=False
                ):
                    raise ValueError(f"Unsafe round trip in {name}")
                updated[name] = text
        if updated != self.sources:
            previous = self.sources
            self._accept(updated)
            self.undo = [*self.undo, previous][-100:]
            self.redo.clear()
        return self.state()

    def _external(self, method: str, p: Record) -> Record:
        try:
            disk = read_sources(self.root)
        except (OSError, ValueError) as exc:
            self.sync_disk = None
            if method == "project.externalStatus":
                return {"changed": True, "error": str(exc)}
            raise
        if disk != self.sync_disk:
            self.sync_disk = disk
            self.sync_revision += 1
        paths = differences(self.base, disk)
        if method == "project.externalStatus":
            return {
                "changed": bool(paths),
                "revision": self.sync_revision,
                "files": [
                    {
                        "path": path,
                        "kind": (
                            "added" if path not in self.base
                            else "deleted" if path not in disk
                            else "modified"
                        ),
                    }
                    for path in paths
                ],
            }
        if p.get("revision") != self.sync_revision:
            raise ValueError("Disk changed again. Review the latest files before reloading.")
        # Invalid disk YAML must not be hidden by choosing a Studio version of a file.
        try:
            _read_rows(disk)
        except Exception as exc:
            raise ValueError(f"Cannot reload invalid YAML: {exc}") from exc
        sources, conflicts = merge_sources(self.base, self.sources, disk)
        if method == "project.externalReview":
            return {
                "revision": self.sync_revision,
                "files": [
                    {
                        "path": path,
                        "base": self.base.get(path),
                        "studio": self.sources.get(path),
                        "disk": disk.get(path),
                        "merged": sources.get(path),
                        "conflict": path in conflicts,
                    }
                    for path in paths
                ],
            }
        resolutions = p.get("resolutions", {})
        if not isinstance(resolutions, dict) or set(resolutions) != set(conflicts):
            raise ValueError("Resolve each conflicting file before reloading.")
        for path in conflicts:
            choice = resolutions[path]
            if choice == "studio":
                content = self.sources.get(path)
            elif choice == "disk":
                content = disk.get(path)
            elif isinstance(choice, dict) and isinstance(choice.get("text"), str):
                content = choice["text"]
            else:
                raise ValueError(f"Invalid conflict resolution for {path}")
            if content is None:
                sources.pop(path, None)
            else:
                sources[path] = content
        rows = _read_rows(sources)
        report = validate(self.root, sources, rows)
        if read_sources(self.root) != disk:
            raise ValueError("Disk changed again. Review the latest files before reloading.")
        self.store.autosave(disk, sources)
        self.base, self.sources, self.rows, self.report = disk, sources, rows, report
        self.undo.clear()
        if disk != sources:
            self.undo.append(disk)
        self.redo.clear()
        self.version += 1
        return self.state()

    def call(self, method: str, p: Record) -> Record:
        if method == "project.externalStatus":
            return self._external(method, p)
        if p.get("version") != self.version:
            raise ValueError("This edit is stale. Refresh the selection.")
        if method == "project.getTree":
            native = self.rows[0]["data"].get("schema_version") == "1.2"
            return {
                **self.state(),
                "schemas": NATIVE_SCHEMAS if native else SCHEMAS,
                "layers": NATIVE_LAYERS if native else LAYERS,
            }
        if method == "project.discard":
            self._accept(self.base)
            self.undo.clear()
            self.redo.clear()
            self.recovery = self.pending = None
            return self.state()
        if method == "project.restore":
            if self.pending is None or read_sources(self.root) != self.base:
                raise ValueError("Recovery conflict. The saved files have changed.")
            self._accept(self.pending)
            self.undo.append(self.base)
            self.recovery = self.pending = None
            return self.state()
        if self.recovery:
            raise ValueError("Restore or discard the local recovery copy first.")
        if method in {"project.externalReview", "project.externalApply"}:
            return self._external(method, p)
        if method == "project.getGraph":
            variant = p["variant"]
            graph = self.report.graphs[variant]
            return {
                "preview": self.report.previews[variant],
                "graph": build_graph_json_payload(graph, variant=variant or None, plugins=False),
            }
        if method == "entity.get":
            return next(row for row in self.rows if row["id"] == p["id"])
        if method == "project.diff":
            return {
                "diff": "".join(
                    line
                    for name in self.state()["dirty"]
                    for line in difflib.unified_diff(
                        self.base.get(name, "").splitlines(True),
                        self.sources.get(name, "").splitlines(True),
                        fromfile="a/" + name,
                        tofile="b/" + name,
                    )
                )
            }
        if method == "project.validate":
            self.report = validate(self.root, self.sources, self.rows)
        elif method == "project.save":
            # Save verifies the editable representation. Only release requires
            # successful compilation and design rule checks.
            self.store.commit(self.base, self.sources, _read_rows)
            self.base = self.sources
            self.store.autosave(self.base, self.sources)
            self.version += 1
        elif method in {"history.undo", "history.redo"}:
            src, dst = (
                (self.undo, self.redo) if method == "history.undo" else (self.redo, self.undo)
            )
            if src:
                prev = self.sources
                self._accept(src[-1])
                src.pop()
                dst.append(prev)
        else:
            return self._edit(method, p)
        return self.state()
