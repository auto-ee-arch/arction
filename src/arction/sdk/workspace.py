"""Local Python SDK workspace facade (`arction.sdk`, API_VERSION='1.0', COL04-SDK, ADR 0051).

Operates strictly in-process on local Arction repositories with zero HTTP servers or web
frameworks. Reuses `editor.validation.validate`, `core.loader`, `core.graph`, `analysis.*`,
and `editor.persistence.Store` so counts, `issue_key`s, and atomic rollback semantics match
Desktop Studio 100%.
"""

from __future__ import annotations

import copy
import hashlib
import os
from pathlib import Path
from typing import Any

from ruamel.yaml.comments import CommentedMap, CommentedSeq

from arction.analysis.latency import analyze_latency
from arction.analysis.related_objects import related_objects as _related_fn_objects
from arction.analysis.safety import analyze_safety
from arction.analysis.traceability import build_requirement_trace_index
from arction.core.baseline_diff import compare_baselines as _compare_release_baselines
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import is_future_schema_version, load_project
from arction.core.slicer import slice_project_variant
from arction.editor.documents import (
    LAYERS,
    Record,
    canonicalize_record,
    documents_equal,
    entities,
    identity,
    merge,
    parse,
    render_if_changed,
)
from arction.editor.persistence import Sources, Store, differences, read_sources, target
from arction.editor.references import references as find_references
from arction.editor.session import compute_object_diff
from arction.editor.validation import Report, validate
from arction.sdk.exceptions import (
    ArctionSdkError,
    BatchRollbackError,
    ReadOnlyBaselineError,
    StaleRevisionError,
)

API_VERSION = "1.0"


def canonical_revision(sources: Sources) -> str:
    """Deterministic SHA-256 revision digest of an Arction repository source snapshot."""
    hasher = hashlib.sha256()
    for name in sorted(sources):
        text = sources[name]
        hasher.update(name.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(text.encode("utf-8"))
        hasher.update(b"\x00")
    return hasher.hexdigest()


def _is_immutable_baseline_dir(root: Path) -> bool:
    """Detect immutable release bundles or read-only filesystem baselines (COL04-AC3)."""
    if (root / "release_metadata.json").is_file() or (root / "manifest.sha256").is_file():
        return True
    manifest = root / "arction.yaml"
    if manifest.is_file() and not os.access(manifest, os.W_OK):
        return True
    return not os.access(root, os.W_OK)


class ArctionWorkspace:
    """Local programmatic interface for querying, validating, and atomically updating a repo."""

    def __init__(self, root: Path, *, read_only: bool | None = None) -> None:
        resolved = root.resolve(strict=True)
        if resolved.is_file() and resolved.name == "arction.yaml":
            resolved = resolved.parent
        self.root = resolved
        self._explicit_read_only = read_only
        self._sources: Sources = {}
        self._rows: list[Record] = []
        self._future_schema_version: str | None = None
        self._is_release_bundle = (
            (self.root / "release_metadata.json").is_file()
            or (self.root / "manifest.sha256").is_file()
        )
        self.refresh()

    @classmethod
    def open(cls, path: Path | str, *, read_only: bool | None = None) -> ArctionWorkspace:
        """Open a local Arction project or immutable release baseline directory."""
        return cls(Path(path), read_only=read_only)

    def refresh(self) -> str:
        """Reload source snapshot from disk and return the current canonical revision hash."""
        if (self.root / "arction.yaml").is_file():
            self._sources = read_sources(self.root)
            docs: dict[str, Record] = {}
            for name, text in self._sources.items():
                try:
                    docs[name] = parse(text)
                except Exception:
                    continue
            self._rows = entities(docs) if "arction.yaml" in docs else []
            cfg_ver = (
                docs.get("arction.yaml", {}).get("schema_version")
                if "arction.yaml" in docs
                else None
            )
            self._future_schema_version = (
                str(cfg_ver).strip() if is_future_schema_version(cfg_ver) else None
            )
        elif self._is_release_bundle:
            self._sources = {}
            self._rows = []
            self._future_schema_version = None
        else:
            raise ArctionSdkError(f"No arction.yaml or release bundle found in {self.root}")
        return self.revision

    @property
    def revision(self) -> str:
        """Canonical SHA-256 revision of the currently loaded source snapshot."""
        return canonical_revision(self._sources)

    @property
    def read_only(self) -> bool:
        """Return True if mutations are blocked (explicit, future schema, or baseline dir)."""
        if self._explicit_read_only is True:
            return True
        if self._future_schema_version is not None:
            return True
        return _is_immutable_baseline_dir(self.root)

    @property
    def future_schema_version(self) -> str | None:
        return self._future_schema_version

    # ------------------------------------------------------------------
    # Read API (COL04-AC1: exact Studio parity)
    # ------------------------------------------------------------------

    def list_entities(self, kind: str | None = None) -> list[dict[str, Any]]:
        """Return all authored entity records matching Studio `ProjectSession.rows`."""
        items = self._rows if kind is None else [r for r in self._rows if r.get("kind") == kind]
        return [
            {
                "id": str(r["id"]),
                "kind": str(r["kind"]),
                "file": str(r["file"]),
                "data": copy.deepcopy(dict(r["data"])),
            }
            for r in items
        ]

    def entity_counts(self) -> dict[str, int]:
        """Return per-kind and total authored entity counts matching Studio identically."""
        counts: dict[str, int] = {}
        for row in self._rows:
            k = str(row["kind"])
            counts[k] = counts.get(k, 0) + 1
        counts["__total__"] = len(self._rows)
        return counts

    def get_entity(self, entity_id: str) -> dict[str, Any]:
        """Retrieve a single entity by exact ID (raises KeyError if not found)."""
        for row in self._rows:
            if row.get("id") == entity_id:
                return {
                    "id": str(row["id"]),
                    "kind": str(row["kind"]),
                    "file": str(row["file"]),
                    "data": copy.deepcopy(dict(row["data"])),
                }
        raise KeyError(f"Entity not found: {entity_id!r}")

    def query_entities(
        self,
        *,
        kind: str | None = None,
        asil: str | None = None,
        tag: str | None = None,
        text: str | None = None,
    ) -> list[dict[str, Any]]:
        """Filter entities by kind, ASIL, tag, or case-insensitive text search."""
        needle = text.casefold() if text else None
        out: list[dict[str, Any]] = []
        for row in self._rows:
            if kind is not None and row.get("kind") != kind:
                continue
            data = row["data"]
            if asil is not None and str(data.get("asil") or "QM") != asil:
                continue
            if tag is not None:
                tags = data.get("tags") or []
                if not isinstance(tags, list) or tag not in tags:
                    continue
            if needle is not None:
                hay = " ".join(
                    str(v)
                    for v in (
                        row.get("id", ""),
                        data.get("name", ""),
                        data.get("title", ""),
                        data.get("description", ""),
                    )
                ).casefold()
                if needle not in hay:
                    continue
            out.append(
                {
                    "id": str(row["id"]),
                    "kind": str(row["kind"]),
                    "file": str(row["file"]),
                    "data": copy.deepcopy(dict(data)),
                }
            )
        return out

    def _validate_report(self) -> Report:
        return validate(self.root, self._sources, self._rows, incremental=False, revision=0)

    def _resolve_graph(self, variant: str | None = None) -> ArchitectureGraph:
        loaded = load_project(self.root, sources=self._sources)
        if loaded.errors:
            raise ArctionSdkError(f"Cannot build graph: {loaded.errors[0].format()}")
        target_proj = loaded
        if variant is not None:
            target_proj = slice_project_variant(loaded, variant)
        elif loaded.variants:
            default_v = loaded.config.default_variant or loaded.variants[0].id
            target_proj = slice_project_variant(loaded, default_v)
        graph, diags = build_graph(target_proj)
        if diags:
            raise ArctionSdkError(f"Graph build failed: {diags[0].format()}")
        return graph

    def validate(self) -> dict[str, Any]:
        """Run exact Studio validation pipeline, returning identical issues and `issue_key`s."""
        report = self._validate_report()
        return {
            "revision": self.revision,
            "issues": [dict(i) for i in report.issues],
            "release_blockers": [dict(b) for b in report.release_blockers],
            "health_summary": copy.deepcopy(report.health_summary),
            "coverage": [dict(c) for c in report.coverage],
            "variants": sorted(report.graphs.keys()),
        }

    def health_summary(self, variant: str | None = None) -> dict[str, Any]:
        """Return five-dimension health summary for a variant (or all variants)."""
        report = self._validate_report()
        if variant is not None:
            if variant not in report.health_summary:
                raise KeyError(f"Unknown variant health summary: {variant!r}")
            return copy.deepcopy(report.health_summary[variant])
        return copy.deepcopy(report.health_summary)

    def traceability(self, variant: str | None = None) -> dict[str, Any]:
        """Return bidirectional requirement traceability index."""
        graph = self._resolve_graph(variant)
        return {
            req_id: row.model_dump(mode="json")
            for req_id, row in build_requirement_trace_index(graph).items()
        }

    def related_objects(self, entity_id: str, variant: str | None = None) -> dict[str, Any]:
        """Return structured related objects for `entity_id`."""
        graph = self._resolve_graph(variant)
        if entity_id in graph.functions or entity_id in graph.chains:
            return dict(_related_fn_objects(graph, entity_id, variant=variant))
        if not graph.nx_graph.has_node(entity_id):
            raise KeyError(f"Entity not found in graph: {entity_id!r}")
        node_attrs = dict(graph.nx_graph.nodes[entity_id])
        incoming = [
            {"source": u, "relation": str(d.get("kind", ""))}
            for u, _v, d in graph.nx_graph.in_edges(entity_id, data=True)
        ]
        outgoing = [
            {"target": v, "relation": str(d.get("kind", ""))}
            for _u, v, d in graph.nx_graph.out_edges(entity_id, data=True)
        ]
        return {
            "entity": {"id": entity_id, **node_attrs},
            "incoming": sorted(incoming, key=lambda x: (x["source"], x["relation"])),
            "outgoing": sorted(outgoing, key=lambda x: (x["target"], x["relation"])),
        }

    def safety_report(self, variant: str | None = None) -> dict[str, Any]:
        """Compute quantitative safety analysis report (FMEA + Fault Trees)."""
        graph = self._resolve_graph(variant)
        return analyze_safety(graph, variant=variant).model_dump(mode="json")

    def timing_report(self, variant: str | None = None) -> dict[str, Any]:
        """Compute end-to-end WCRT latency & bus load report."""
        graph = self._resolve_graph(variant)
        return analyze_latency(graph, variant=variant).model_dump(mode="json")

    def bom_report(self, variant: str | None = None) -> dict[str, Any]:
        """Compute hardware BOM resource and known/unknown cost report."""
        graph = self._resolve_graph(variant)
        known = sum(
            float(b.unit_cost)
            for b in graph.bom_catalog.values()
            if b.unit_cost is not None
        )
        unknown = [b.id for b in graph.bom_catalog.values() if b.unit_cost is None]
        return {
            "catalog_count": len(graph.bom_catalog),
            "known_subtotal": round(known, 2),
            "unknown_items": sorted(unknown),
        }

    def compare_baselines(
        self, other_path: Path | str, *, variant: str | None = None
    ) -> dict[str, Any]:
        """Compare this workspace against another release bundle or source project."""
        other = Path(other_path).resolve(strict=True)
        if (self.root / "graph.json").is_file() or self._is_release_bundle:
            return _compare_release_baselines(self.root, other, variant=variant)
        return compute_object_diff(self._sources, read_sources(other))

    # ------------------------------------------------------------------
    # Transactional Write API (COL04-AC2, AC3, AC4)
    # ------------------------------------------------------------------

    def apply_batch(
        self,
        operations: list[dict[str, Any]],
        *,
        expected_revision: str,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        """Atomically apply batch edits with optimistic locking and full rollback on failure."""
        if self.read_only:
            raise ReadOnlyBaselineError(
                "Cannot modify a read-only, future-schema, or immutable baseline workspace."
            )
        if not isinstance(expected_revision, str) or not expected_revision.strip():
            raise StaleRevisionError("expected_revision is required for transactional writes.")

        disk_sources = read_sources(self.root)
        actual_revision = canonical_revision(disk_sources)
        if actual_revision != expected_revision:
            raise StaleRevisionError(
                f"Stale revision: expected {expected_revision}, but disk is at {actual_revision}."
            )
        if not isinstance(operations, list):
            raise BatchRollbackError("operations must be a list of operation dicts.")

        docs: dict[str, Record] = {name: parse(text) for name, text in disk_sources.items()}
        applied_ops: list[dict[str, Any]] = []

        try:
            for idx, op_spec in enumerate(operations):
                if not isinstance(op_spec, dict):
                    raise ValueError(f"Operation #{idx} must be a mapping.")
                op = str(op_spec.get("op") or "").strip().lower()
                if op == "create":
                    self._op_create(docs, op_spec, idx)
                elif op == "update":
                    self._op_update(docs, op_spec, idx)
                elif op == "delete":
                    self._op_delete(docs, op_spec, idx)
                elif op == "rename":
                    self._op_rename(docs, op_spec, idx)
                else:
                    raise ValueError(
                        f"Operation #{idx} has unsupported op {op!r}; "
                        "use 'create', 'update', 'delete', or 'rename'."
                    )
                applied_ops.append({"index": idx, "op": op})

            proposed = dict(disk_sources)
            for name, doc in docs.items():
                orig = disk_sources.get(name, "")
                if name not in disk_sources or not documents_equal(doc, parse(orig)):
                    proposed[name] = render_if_changed(doc, orig)

            # Verify load/schema validity on proposed snapshot BEFORE touching disk!
            loaded = load_project(self.root, sources=proposed)
            if loaded.errors:
                raise ValueError(
                    f"Batch validation failed: {loaded.errors[0].format()}"
                )
        except Exception as exc:
            raise BatchRollbackError(f"Batch rolled back (zero writes): {exc}") from exc

        changed_files = differences(disk_sources, proposed)
        new_revision = canonical_revision(proposed)

        if not dry_run and changed_files:
            store = Store(self.root)

            def _verify(saved: Sources) -> None:
                check_loaded = load_project(self.root, sources=saved)
                if check_loaded.errors:
                    raise ValueError(check_loaded.errors[0].format())

            try:
                store.commit(disk_sources, proposed, _verify)
            except BaseException as exc:
                raise BatchRollbackError(f"Commit failed and rolled back: {exc}") from exc
            self.refresh()

        return {
            "dry_run": dry_run,
            "previous_revision": expected_revision,
            "revision": new_revision if not dry_run else expected_revision,
            "operations_applied": len(applied_ops),
            "changed_files": changed_files,
        }

    def _op_create(self, docs: dict[str, Record], spec: dict[str, Any], idx: int) -> None:
        kind = str(spec.get("kind") or "")
        if kind not in LAYERS:
            raise ValueError(f"Operation #{idx}: unknown entity kind {kind!r}.")
        data = spec.get("data")
        if not isinstance(data, dict):
            raise ValueError(f"Operation #{idx}: 'data' mapping is required for create.")
        eid = identity(data)
        if not eid:
            raise ValueError(f"Operation #{idx}: created entity must declare a non-empty 'id'.")
        rows = entities(docs)
        if any(r["id"] == eid for r in rows):
            raise ValueError(f"Operation #{idx}: duplicate entity ID {eid!r}.")
        layer = LAYERS[kind]
        file_name = str(spec.get("file") or f"{layer}/{kind}.yaml")
        target(self.root, file_name)
        if file_name not in docs:
            docs[file_name] = CommentedMap()
        if kind not in docs[file_name] or docs[file_name][kind] is None:
            docs[file_name][kind] = CommentedSeq()
        if not isinstance(docs[file_name][kind], list):
            raise ValueError(
                f"Operation #{idx}: collection '{kind}' in '{file_name}' is not a list."
            )
        docs[file_name][kind].append(canonicalize_record(copy.deepcopy(data)))

    def _op_update(self, docs: dict[str, Record], spec: dict[str, Any], idx: int) -> None:
        eid = str(spec.get("id") or "")
        rows = entities(docs)
        row = next((r for r in rows if r["id"] == eid), None)
        if row is None:
            raise ValueError(f"Operation #{idx}: entity {eid!r} not found.")
        if "data" in spec and isinstance(spec["data"], dict):
            new_data = copy.deepcopy(spec["data"])
        elif "patch" in spec and isinstance(spec["patch"], dict):
            new_data = copy.deepcopy(dict(row["data"]))
            new_data.update(copy.deepcopy(spec["patch"]))
        else:
            raise ValueError(f"Operation #{idx}: 'data' or 'patch' mapping required for update.")
        merge(row["data"], new_data)

    def _op_delete(self, docs: dict[str, Record], spec: dict[str, Any], idx: int) -> None:
        eid = str(spec.get("id") or "")
        rows = entities(docs)
        row = next((r for r in rows if r["id"] == eid), None)
        if row is None:
            raise ValueError(f"Operation #{idx}: entity {eid!r} not found.")
        if row["kind"] == "project":
            raise ValueError(f"Operation #{idx}: cannot delete @project manifest.")
        refs = find_references(rows, eid, "__delete_check__")
        if refs:
            raise ValueError(
                f"Operation #{idx}: cannot delete {eid!r}; still referenced by {refs[0]['id']}."
            )
        del docs[row["file"]][row["kind"]][row["index"]]

    def _op_rename(self, docs: dict[str, Record], spec: dict[str, Any], idx: int) -> None:
        old_id = str(spec.get("id") or "")
        new_id = str(spec.get("new_id") or "")
        if not old_id or not new_id:
            raise ValueError(f"Operation #{idx}: 'id' and 'new_id' are required for rename.")
        rows = entities(docs)
        row = next((r for r in rows if r["id"] == old_id), None)
        if row is None:
            raise ValueError(f"Operation #{idx}: entity {old_id!r} not found.")
        if any(r["id"] == new_id for r in rows):
            raise ValueError(f"Operation #{idx}: target ID {new_id!r} already exists.")
        find_references(rows, old_id, new_id)
        key_field = "failure_mode_id" if row["kind"] == "fmea_ratings" else "id"
        row["data"][key_field] = new_id
