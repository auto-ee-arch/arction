"""A versioned editing session. History stores immutable source strings, not compiled graphs."""

from __future__ import annotations

import difflib
import json
from pathlib import Path

from arction.editor.documents import (
    LAYERS,
    SCHEMAS,
    Record,
    entities,
    identity,
    merge,
    parse,
    render,
)
from arction.editor.persistence import Sources, Store, read_sources, target
from arction.editor.references import references
from arction.editor.validation import validate
from arction.exporters.graph_json import build_graph_json_payload


class ProjectSession:
    def __init__(self, path: Path) -> None:
        path = path.resolve(strict=True)
        self.root = path.parent if path.name == "arction.yaml" and path.is_file() else path
        self.store = Store(self.root)
        self.store.recover()
        self.base = self.sources = read_sources(self.root)
        self.undo: list[Sources] = []
        self.redo: list[Sources] = []
        self.version = 0
        self.rows = entities({k: parse(v) for k, v in self.sources.items()})
        self.report = validate(self.root, self.sources)

    def state(self) -> Record:
        return {
            "root": str(self.root),
            "version": self.version,
            "rows": self.rows,
            "files": list(self.sources),
            "dirty": [k for k, v in self.sources.items() if self.base.get(k) != v],
            "undo": bool(self.undo),
            "redo": bool(self.redo),
            "issues": self.report.issues,
            "active": {v: list(items) for v, items in self.report.previews.items()},
        }

    def _accept(self, sources: Sources) -> None:
        rows = entities({k: parse(v) for k, v in sources.items()})
        report = validate(self.root, sources)
        self.rows, self.sources, self.report = rows, sources, report
        self.version += 1

    def _edit(self, method: str, p: Record) -> Record:
        docs = {k: parse(v) for k, v in self.sources.items()}
        rows = entities(docs)
        matches = [row for row in rows if row["id"] == p.get("id")]
        nested = [
            {"id": child["id"], "kind": kind, "data": child, "file": row["file"]}
            for row in rows
            for kind in ("channels", "connectors", "wires", "splices", "inline_connectors")
            for child in row["data"].get(kind, [])
            if "id" in child
        ]
        if method in {"entity.references", "entity.rename"}:
            matches.extend(r for r in nested if r["id"] == p["id"])
        if method == "entity.create":
            kind, name, data = p["kind"], p["file"], p["data"]
            target(self.root, name)
            if name.split("/")[0] != LAYERS[kind]:
                raise ValueError("Select a file in the correct layer.")
            if name not in docs and any(k.casefold() == name.casefold() for k in docs):
                raise ValueError("The file already exists under different casing.")
            if not identity(data) or any(row["id"] == identity(data) for row in rows):
                raise ValueError("Enter a new, unique ID.")
            docs.setdefault(name, parse("")).setdefault(kind, []).append(merge(None, data))
        else:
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
                    not new or any(r["id"] == new for r in [*rows, *nested])
                ):
                    raise ValueError("Enter a new, unique ID.")
                refs = references(rows, old, new)
                if method == "entity.delete":
                    for field in (
                        "channels",
                        "connectors",
                        "wires",
                        "splices",
                        "inline_connectors",
                    ):
                        for child in item.get(field, []):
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
                    docs[row["file"]][key].remove(item)
                else:
                    item["failure_mode_id" if key == "fmea_ratings" else "id"] = new
            elif method in {"entity.update", "relation.connect", "relation.disconnect"}:
                if key != "project" and identity(p["data"]) != old:
                    raise ValueError("Use Rename to change an ID.")
                merge(item, p["data"])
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

    def call(self, method: str, p: Record) -> Record:
        if p.get("version") != self.version:
            raise ValueError("This edit is stale. Refresh the selection.")
        if method == "project.getTree":
            return {**self.state(), "schemas": SCHEMAS, "layers": LAYERS}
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
                        self.sources[name].splitlines(True),
                        fromfile="a/" + name,
                        tofile="b/" + name,
                    )
                )
            }
        if method == "project.validate":
            self.report = validate(self.root, self.sources)
        elif method == "project.save":
            allow = p.get("allowDrc") is True
            self.report.check(allow)
            self.store.commit(
                self.base, self.sources, lambda saved: validate(self.root, saved).check(allow)
            )
            self.base = self.sources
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
