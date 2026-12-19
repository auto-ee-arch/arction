"""A versioned editing session. History stores immutable source strings, not compiled graphs."""

from __future__ import annotations

import difflib
import json
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Literal

from arction.core.loader import (
    is_future_schema_version,
    is_native_architecture_schema,
    schema_at_least,
)
from arction.drc.base import ValidationCancelledError
from arction.editor import (
    alternative_ops,
    architecture_ops,
    safety_analysis_ops,
    safety_ops,
    v08_ops,
    v09_ops,
    variant_ops,
)
from arction.editor.documents import (
    LAYERS,
    NATIVE_LAYERS,
    NATIVE_SCHEMAS,
    SCHEMAS,
    Record,
    documents_equal,
    entities,
    identity,
    merge,
    parse,
    render_if_changed,
)
from arction.editor.e2e_wizard import apply_batch_e2e, preview_batch_e2e
from arction.editor.exchange_ops import (
    apply_exchange_import,
    export_exchange,
    get_exchange_matrix,
    preview_exchange_import,
)
from arction.editor.network_ops import (
    attach_nodes_to_network,
    create_network_from_selection,
    migrate_nodes_between_networks,
)
from arction.editor.packing import auto_pack_frame
from arction.editor.persistence import Sources, Store, differences, read_sources, target
from arction.editor.quickfix import apply_fix, preview_fix
from arction.editor.references import references
from arction.editor.reqif_ops import (
    apply_reqif_import,
    export_reqif_rpc,
    preview_reqif_import,
)
from arction.editor.routing_ops import (
    batch_io_allocate,
    query_without_gateway,
    suggest_routing_paths,
)
from arction.editor.sync import semantic_merge_sources
from arction.editor.validation import Report, validate
from arction.exporters.graph_json import build_graph_json_payload
from arction.schema.deployment import SCHEMA_1_5_DEPLOYMENT_COLLECTIONS
from arction.schema.interfaces import SCHEMA_1_5_INTERFACE_COLLECTIONS
from arction.schema.safety import SCHEMA_1_4_SAFETY_COLLECTIONS
from arction.schema.security import (
    SCHEMA_1_5_SECURITY_COLLECTIONS,
    SCHEMA_1_6_SECURITY_COLLECTIONS,
)
from arction.schema.topology import (
    SCHEMA_1_5_TOPOLOGY_COLLECTIONS,
    SCHEMA_1_6_TOPOLOGY_COLLECTIONS,
)

NESTED = ("channels", "connectors", "wires", "splices", "inline_connectors")
# Object kinds that only exist in Schema 1.4 (ADR 0039); hidden from 1.2/1.3 authoring.
SCHEMA_1_4_KINDS = frozenset({*SCHEMA_1_4_SAFETY_COLLECTIONS, "constraints"})
# Object kinds that only exist in Schema 1.5 (ADR 0044); hidden from <= 1.4 authoring.
SCHEMA_1_5_KINDS = frozenset(
    {
        *SCHEMA_1_5_INTERFACE_COLLECTIONS,
        *SCHEMA_1_5_TOPOLOGY_COLLECTIONS,
        *SCHEMA_1_5_DEPLOYMENT_COLLECTIONS,
        *SCHEMA_1_5_SECURITY_COLLECTIONS,
    }
)
# Object kinds that only exist in Schema 1.6 (ADR 0049); hidden from <= 1.5 authoring.
SCHEMA_1_6_KINDS = frozenset(
    {
        *SCHEMA_1_6_TOPOLOGY_COLLECTIONS,
        *SCHEMA_1_6_SECURITY_COLLECTIONS,
    }
)
ValidationStatus = Literal["fresh", "pending", "cancelled", "stale"]
EventCallback = Callable[[str, Record], None]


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


def _normalize_for_diff(value: object) -> object:
    return json.loads(json.dumps(value, ensure_ascii=False, sort_keys=True))


def _diff_entity_fields(before: Record, after: Record) -> list[Record]:
    b_norm = _normalize_for_diff(before)
    a_norm = _normalize_for_diff(after)
    if not isinstance(b_norm, dict) or not isinstance(a_norm, dict):
        return []
    changes: list[Record] = []
    for key in sorted(b_norm.keys() | a_norm.keys()):
        b_val = b_norm.get(key)
        a_val = a_norm.get(key)
        if b_val != a_val:
            changes.append({"field": key, "before": b_val, "after": a_val})
    return changes


def compute_object_diff(base_sources: Sources, target_sources: Sources) -> Record:
    """Compute structured object-level diff between two source snapshots."""
    base_rows = _read_rows(base_sources)
    target_rows = _read_rows(target_sources)
    base_by_id = {row["id"]: row for row in base_rows}
    target_by_id = {row["id"]: row for row in target_rows}

    added: list[Record] = []
    modified: list[Record] = []
    deleted: list[Record] = []

    for eid in sorted(target_by_id.keys() - base_by_id.keys()):
        row = target_by_id[eid]
        added.append(
            {
                "id": eid,
                "kind": row["kind"],
                "file": row["file"],
                "name": row["data"].get("name") or row["data"].get("title") or eid,
            }
        )
    for eid in sorted(base_by_id.keys() - target_by_id.keys()):
        row = base_by_id[eid]
        deleted.append(
            {
                "id": eid,
                "kind": row["kind"],
                "file": row["file"],
                "name": row["data"].get("name") or row["data"].get("title") or eid,
            }
        )
    for eid in sorted(base_by_id.keys() & target_by_id.keys()):
        b_row = base_by_id[eid]
        t_row = target_by_id[eid]
        changes = _diff_entity_fields(b_row["data"], t_row["data"])
        if changes or b_row["file"] != t_row["file"]:
            modified.append(
                {
                    "id": eid,
                    "kind": t_row["kind"],
                    "file": t_row["file"],
                    "name": t_row["data"].get("name") or t_row["data"].get("title") or eid,
                    "changes": changes,
                }
            )
    return {
        "files": differences(base_sources, target_sources),
        "added": added,
        "modified": modified,
        "deleted": deleted,
    }


def _extension_handler(method: str) -> safety_ops.Handler | None:
    """Arction 0.7 domain RPCs registered by safety, architecture and variant modules."""
    for registry in (
        safety_ops.METHODS,
        safety_analysis_ops.METHODS,
        architecture_ops.METHODS,
        variant_ops.METHODS,
        alternative_ops.METHODS,
        v08_ops.METHODS,
        v09_ops.METHODS,
    ):
        handler = registry.get(method)
        if handler is not None:
            return handler
    return None


def _detect_future_schema(sources: Sources) -> str | None:
    manifest_text = sources.get("arction.yaml")
    if not manifest_text:
        return None
    try:
        doc = parse(manifest_text)
    except Exception:
        return None
    raw_version = doc.get("schema_version")
    if is_future_schema_version(raw_version):
        return str(raw_version).strip()
    return None


class ProjectSession:
    def __init__(
        self,
        path: Path,
        *,
        async_validation: bool = False,
        on_event: EventCallback | None = None,
    ) -> None:
        path = path.resolve(strict=True)
        self.root = path.parent if path.name == "arction.yaml" and path.is_file() else path
        self.store = Store(self.root)
        self._lock = threading.RLock()
        self._async_validation = async_validation
        self._on_event = on_event
        self._val_cancel: threading.Event | None = None
        self._val_thread: threading.Thread | None = None

        # Peek manifest first so future-schema projects never touch disk or recovery journals.
        preview_sources = read_sources(self.root)
        future_ver = _detect_future_schema(preview_sources)
        self.read_only: bool = future_ver is not None
        self.read_only_reason: str | None = "future_schema_version" if self.read_only else None

        if not self.read_only:
            self.store.recover()
            self.base = self.sources = read_sources(self.root)
            self.recovery, self.pending = self.store.pending(self.base)
        else:
            self.base = self.sources = preview_sources
            self.recovery, self.pending = None, None

        self.undo: list[Sources] = []
        self.redo: list[Sources] = []
        self.version = 0
        self.analyzed_revision = 0
        self.validation_status: ValidationStatus = "fresh"
        self.sync_disk: Sources | None = None
        self.sync_revision = 0
        self.rows = _read_rows(self.sources)
        self.report = validate(self.root, self.sources, self.rows, incremental=False, revision=0)
        self._last_validated_sources: Sources | None = self.sources

    def close(self) -> None:
        self._cancel_validation()

    def _require_writable(self) -> None:
        if self.read_only:
            raise ValueError(
                "LOAD-FUTURE-SCHEMA: Project is open in protected read-only mode "
                "and cannot be modified, saved, or migrated."
            )

    def _emit(self, event: str, params: Record) -> None:
        if self._on_event is not None:
            self._on_event(event, params)

    def _cancel_validation(self) -> bool:
        with self._lock:
            token = self._val_cancel
            if token is not None and not token.is_set():
                token.set()
                return True
            return False

    def wait_for_validation(self, timeout: float | None = 10.0) -> bool:
        """Wait for any in-flight background validation thread to finish (useful in tests)."""
        with self._lock:
            thread = self._val_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)
            return not thread.is_alive()
        return True

    def apply_validation_result(
        self, target_version: int, sources: Sources, report: Report
    ) -> bool:
        """Commit validation result only if it matches the latest revision; discard stale runs."""
        with self._lock:
            if target_version != self.version or target_version < self.analyzed_revision:
                return False
            self.report = report
            self.analyzed_revision = target_version
            self.validation_status = "fresh"
            self._last_validated_sources = sources
            return True

    def _schedule_background_validation(
        self,
        target_version: int,
        sources: Sources,
        rows: list[Record],
        prev_cache: tuple[Sources, Report] | None,
    ) -> None:
        token = threading.Event()
        with self._lock:
            if self._val_cancel is not None:
                self._val_cancel.set()
            self._val_cancel = token

        def _worker() -> None:
            def _progress(stage: str, percent: int) -> None:
                if token.is_set():
                    return
                self._emit(
                    "validation.progress",
                    {"version": target_version, "stage": stage, "percent": percent},
                )

            try:
                report = validate(
                    self.root,
                    sources,
                    rows,
                    previous=prev_cache,
                    incremental=True,
                    cancel_token=token,
                    progress_cb=_progress,
                    revision=target_version,
                )
            except ValidationCancelledError:
                return

            if token.is_set():
                return
            applied = self.apply_validation_result(target_version, sources, report)
            if applied:
                self._emit(
                    "validation.updated",
                    {"version": target_version, "state": self.state()},
                )

        thread = threading.Thread(
            target=_worker,
            name=f"arction-validate-v{target_version}",
            daemon=True,
        )
        with self._lock:
            self._val_thread = thread
        thread.start()

    def reserved_ids(self) -> list[str]:
        return [identity(row["data"]) for row in [*self.rows, *_nested(self.rows)]]

    def state(self) -> Record:
        with self._lock:
            return {
                "root": str(self.root),
                "version": self.version,
                "analyzed_revision": self.analyzed_revision,
                "validation_status": self.validation_status,
                "read_only": self.read_only,
                "read_only_reason": self.read_only_reason,
                "future_schema_version": self.report.future_schema_version,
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
                "health_summary": self.report.health_summary,
                "active": {v: list(items) for v, items in self.report.previews.items()},
            }

    def _accept(self, sources: Sources) -> None:
        self._require_writable()
        rows = _read_rows(sources)
        self.store.autosave(self.base, sources)
        if self._async_validation:
            with self._lock:
                prev_cache = (
                    (self._last_validated_sources, self.report)
                    if self._last_validated_sources is not None
                    else None
                )
                self.rows = rows
                self.sources = sources
                self.version += 1
                self.validation_status = "pending"
                target_version = self.version
            self._schedule_background_validation(target_version, sources, rows, prev_cache)
            return

        with self._lock:
            self._cancel_validation()
            prev_cache = (
                (self._last_validated_sources, self.report)
                if self._last_validated_sources is not None
                else None
            )
            target_version = self.version + 1
            report = validate(
                self.root,
                sources,
                rows,
                previous=prev_cache,
                incremental=True,
                revision=target_version,
            )
            self.rows, self.sources, self.report = rows, sources, report
            self.version = target_version
            self.analyzed_revision = target_version
            self.validation_status = "fresh"
            self._last_validated_sources = sources

    def _put(
        self, docs: dict[str, Record], by_id: dict[str, Record], p: Record, create: bool
    ) -> None:
        data = p["data"]
        if not isinstance(data, dict):
            raise ValueError("Expected object properties.")
        if create:
            kind, name = p["kind"], p["file"]
            schema_ver = self.rows[0]["data"].get("schema_version")
            if is_native_architecture_schema(schema_ver) and kind not in NATIVE_LAYERS:
                raise ValueError(f"This object type is not available in schema {schema_ver}.")
            if kind in SCHEMA_1_4_KINDS and not schema_at_least(schema_ver, "1.4"):
                raise ValueError(
                    f"{kind} requires Schema 1.4. Use Upgrade schema to migrate this project."
                )
            if kind in SCHEMA_1_5_KINDS and not schema_at_least(schema_ver, "1.5"):
                raise ValueError(
                    f"{kind} requires Schema 1.5. Use Upgrade to 1.5 to migrate this project."
                )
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
        self._require_writable()
        docs = {k: parse(v) for k, v in self.sources.items()}
        rows = entities(docs)
        by_id = {r["id"]: r for r in rows}
        if method == "project.batch":
            # Resolve updates against the original snapshot. All writes below are
            # private until the entire batch has round-tripped successfully.
            to_delete: list[Record] = []
            for entry in p["rows"]:
                if entry.get("delete"):
                    row = by_id.get(entry.get("id", ""))
                    if row is None or row["kind"] == "project":
                        raise ValueError(f"Cannot delete unknown entity {entry.get('id')!r}.")
                    to_delete.append(row)
                else:
                    self._put(docs, by_id, entry, entry.get("create") or not entry.get("id"))
            # Delete in reverse index order per (file, kind) so indices remain stable.
            for row in sorted(
                to_delete, key=lambda r: (r["file"], r["kind"], -int(r["index"]))
            ):
                del docs[row["file"]][row["kind"]][row["index"]]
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
            if name not in self.sources or not documents_equal(doc, parse(source)):
                text = render_if_changed(doc, source)
                if not documents_equal(parse(text), doc):
                    raise ValueError(f"Unsafe round trip in {name}")
                updated[name] = text
        if updated != self.sources:
            previous = self.sources
            self._accept(updated)
            self.undo = [*self.undo, previous][-100:]
            self.redo.clear()
        return self.state()

    def _revert_entity(self, entity_id: str) -> Record:
        self._require_writable()
        base_docs = {k: parse(v) for k, v in self.base.items()}
        base_rows = entities(base_docs)
        base_row = next((r for r in base_rows if r["id"] == entity_id), None)

        curr_docs = {k: parse(v) for k, v in self.sources.items()}
        curr_rows = entities(curr_docs)
        curr_row = next((r for r in curr_rows if r["id"] == entity_id), None)

        if base_row is None and curr_row is None:
            raise ValueError(f"Cannot identify entity {entity_id!r} to revert.")
        if base_row is None and curr_row is not None:
            if curr_row["kind"] == "project":
                raise ValueError("The manifest cannot be deleted.")
            del curr_docs[curr_row["file"]][curr_row["kind"]][curr_row["index"]]
        elif base_row is not None and curr_row is not None:
            merge(curr_row["data"], base_row["data"])
        elif base_row is not None and curr_row is None:
            fname = base_row["file"]
            if fname not in curr_docs:
                curr_docs[fname] = parse("")
            curr_docs[fname].setdefault(base_row["kind"], []).append(
                merge(None, base_row["data"])
            )

        updated = self.sources.copy()
        for name, doc in curr_docs.items():
            source = self.sources.get(name, "")
            if name not in self.sources or not documents_equal(doc, parse(source)):
                updated[name] = render_if_changed(doc, source)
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
                            "added"
                            if path not in self.base
                            else "deleted"
                            if path not in disk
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
        merge_result = semantic_merge_sources(self.base, self.sources, disk)
        conflicts = merge_result.conflict_files
        sources = merge_result.merged
        if method == "project.externalReview":
            all_review_paths = sorted(set(paths) | set(conflicts))
            return {
                "revision": self.sync_revision,
                "has_conflicts": merge_result.has_conflicts,
                "affected_views": list(merge_result.affected_views),
                "auto_merged": [item.to_dict() for item in merge_result.auto_merged],
                "field_conflicts": [fc.to_dict() for fc in merge_result.field_conflicts],
                "reference_conflicts": [rc.to_dict() for rc in merge_result.reference_conflicts],
                "file_conflicts": list(merge_result.file_conflicts),
                "files": [
                    {
                        "path": path,
                        "base": self.base.get(path),
                        "studio": self.sources.get(path),
                        "disk": disk.get(path),
                        "merged": sources.get(path),
                        "conflict": path in conflicts,
                    }
                    for path in all_review_paths
                ],
            }
        self._require_writable()
        field_resolutions = p.get("field_resolutions")
        reference_resolutions = p.get("reference_resolutions")
        resolutions = p.get("resolutions", {})
        if not isinstance(resolutions, dict):
            raise ValueError("resolutions must be a mapping.")
        if field_resolutions is not None and not isinstance(field_resolutions, dict):
            raise ValueError("field_resolutions must be a mapping.")
        if reference_resolutions is not None and not isinstance(reference_resolutions, dict):
            raise ValueError("reference_resolutions must be a mapping.")

        if field_resolutions or reference_resolutions:
            applied = semantic_merge_sources(
                self.base,
                self.sources,
                disk,
                field_resolutions=field_resolutions or {},
                file_resolutions=resolutions,
                reference_resolutions=reference_resolutions or {},
            )
            if applied.has_conflicts:
                raise ValueError(
                    "Resolve all field, reference, and file conflicts before applying merge."
                )
            sources = applied.merged
        else:
            if set(resolutions) != set(conflicts):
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
        self._cancel_validation()
        target_version = self.version + 1
        report = validate(self.root, sources, rows, incremental=False, revision=target_version)
        if read_sources(self.root) != disk:
            raise ValueError("Disk changed again. Review the latest files before reloading.")
        self.store.autosave(disk, sources)
        with self._lock:
            self.base, self.sources, self.rows, self.report = disk, sources, rows, report
            self.undo.clear()
            if disk != sources:
                self.undo.append(disk)
            self.redo.clear()
            self.version = target_version
            self.analyzed_revision = target_version
            self.validation_status = "fresh"
            self._last_validated_sources = sources
        return self.state()

    def call(self, method: str, p: Record) -> Record:
        if method == "project.externalStatus":
            return self._external(method, p)
        if method == "exchange.matrix":
            return get_exchange_matrix()
        if method == "validation.cancel":
            cancelled = self._cancel_validation()
            with self._lock:
                if self.validation_status == "pending":
                    self.validation_status = "cancelled"
                result: Record = {
                    "cancelled": cancelled,
                    "version": self.version,
                    "analyzed_revision": self.analyzed_revision,
                    "validation_status": self.validation_status,
                }
            self._emit(
                "validation.progress",
                {"version": self.version, "stage": "cancelled", "percent": 0},
            )
            return result
        if p.get("version") != self.version:
            raise ValueError("This edit is stale. Refresh the selection.")
        if method == "project.getTree":
            schema_ver = self.rows[0]["data"].get("schema_version")
            native = is_native_architecture_schema(schema_ver)
            layers = NATIVE_LAYERS if native else LAYERS
            if not schema_at_least(schema_ver, "1.4"):
                layers = {k: v for k, v in layers.items() if k not in SCHEMA_1_4_KINDS}
            if not schema_at_least(schema_ver, "1.5"):
                layers = {k: v for k, v in layers.items() if k not in SCHEMA_1_5_KINDS}
            if not schema_at_least(schema_ver, "1.6"):
                layers = {k: v for k, v in layers.items() if k not in SCHEMA_1_6_KINDS}
            return {
                **self.state(),
                "schemas": NATIVE_SCHEMAS if native else SCHEMAS,
                "layers": layers,
            }
        if method == "project.recoveryPreview":
            if not self.recovery or self.pending is None:
                return {
                    "status": self.recovery,
                    "files": [],
                    "added": [],
                    "modified": [],
                    "deleted": [],
                }
            diff = compute_object_diff(self.base, self.pending)
            return {"status": self.recovery, **diff}
        if method == "project.discard":
            self._require_writable()
            self._accept(self.base)
            self.undo.clear()
            self.redo.clear()
            self.recovery = self.pending = None
            return self.state()
        if method == "project.restore":
            self._require_writable()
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
            with self._lock:
                graph = self.report.graphs.get(variant)
                preview = self.report.previews.get(variant)
            if graph is None or preview is None:
                self.call("validation.forceFull", {"version": self.version})
                with self._lock:
                    graph = self.report.graphs[variant]
                    preview = self.report.previews[variant]
            return {
                "preview": preview,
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
        if method == "diagnostic.previewFix":
            issue_key = p.get("issue_key")
            fix_id = p.get("fix_id")
            if not isinstance(issue_key, str) or not isinstance(fix_id, str):
                raise ValueError("issue_key and fix_id are required.")
            return preview_fix(self, issue_key, fix_id)
        if method == "diagnostic.applyFix":
            issue_key = p.get("issue_key")
            fix_id = p.get("fix_id")
            if not isinstance(issue_key, str) or not isinstance(fix_id, str):
                raise ValueError("issue_key and fix_id are required.")
            return apply_fix(self, issue_key, fix_id)
        if method == "network.createFromSelection":
            return create_network_from_selection(self, p)
        if method == "network.attachNodes":
            return attach_nodes_to_network(self, p)
        if method == "network.migrateNodes":
            return migrate_nodes_between_networks(self, p)
        if method == "frame.autoPack":
            return auto_pack_frame(self, p)
        if method == "e2e.previewBatch":
            return preview_batch_e2e(self, p)
        if method == "e2e.applyBatch":
            return apply_batch_e2e(self, p)
        if method == "routing.suggestPaths":
            return suggest_routing_paths(self, p)
        if method == "routing.queryWithoutGateway":
            gw_id = p.get("gateway_ecu_id")
            if not isinstance(gw_id, str) or not gw_id:
                raise ValueError("gateway_ecu_id is required.")
            variant = str(p.get("variant") or "")
            with self._lock:
                graph = self.report.graphs.get(variant)
                if graph is None and self.report.graphs:
                    graph = next(iter(self.report.graphs.values()))
            if graph is None:
                raise ValueError("Project graph is unavailable; resolve schema errors first.")
            return query_without_gateway(graph, gw_id)
        if method in {"io.previewBatch", "io.applyBatch"}:
            return batch_io_allocate(self, {**p, "apply": method == "io.applyBatch"})
        if method == "exchange.matrix":
            return get_exchange_matrix()
        if method == "exchange.previewImport":
            return preview_exchange_import(self, p)
        if method == "exchange.applyImport":
            return apply_exchange_import(self, p)
        if method == "exchange.export":
            return export_exchange(self, p)
        if method == "reqif.previewImport":
            return preview_reqif_import(self, p)
        if method == "reqif.applyImport":
            return apply_reqif_import(self, p)
        if method == "reqif.export":
            return export_reqif_rpc(self, p)
        if method == "pr.summary":
            from arction.core.pr_summary import build_pr_summary_from_sources

            base_dir_raw = p.get("base_dir")
            if isinstance(base_dir_raw, str) and base_dir_raw.strip():
                b_root = Path(base_dir_raw).resolve(strict=True)
                b_sources = read_sources(b_root)
            else:
                b_root = self.root
                b_sources = self.base
            summary = build_pr_summary_from_sources(
                base_root=b_root,
                base_sources=b_sources,
                head_root=self.root,
                head_sources=self.sources,
            )
            return {"markdown": summary.markdown, "summary": summary.to_dict()}
        extension = _extension_handler(method)
        if extension is not None:
            return extension(self, p)
        if method in {"project.validate", "validation.forceFull"}:
            self._cancel_validation()
            report = validate(
                self.root,
                self.sources,
                self.rows,
                incremental=False,
                revision=self.version,
            )
            with self._lock:
                self.report = report
                self.analyzed_revision = self.version
                self.validation_status = "fresh"
                self._last_validated_sources = self.sources
        elif method == "project.save":
            self._require_writable()
            # Save verifies the editable representation. Only release requires
            # successful compilation and design rule checks.
            self.store.commit(self.base, self.sources, _read_rows)
            self.base = self.sources
            self.store.autosave(self.base, self.sources)
            with self._lock:
                was_fresh = (
                    self.validation_status == "fresh"
                    and self.analyzed_revision == self.version
                )
                self.version += 1
                if was_fresh:
                    self.analyzed_revision = self.version
                    self.report.analyzed_revision = self.version
                elif self._async_validation:
                    prev_cache = (
                        (self._last_validated_sources, self.report)
                        if self._last_validated_sources is not None
                        else None
                    )
                    self.validation_status = "pending"
                    target_version = self.version
                    self._schedule_background_validation(
                        target_version, self.sources, self.rows, prev_cache
                    )
        elif method == "project.revert":
            self._require_writable()
            if self.sources != self.base:
                previous = self.sources
                self._accept(self.base.copy())
                self.undo = [*self.undo, previous][-100:]
                self.redo.clear()
        elif method == "file.revert":
            self._require_writable()
            file_name = p.get("file")
            if not isinstance(file_name, str) or not file_name:
                raise ValueError("File path is required.")
            updated = self.sources.copy()
            if file_name in self.base:
                updated[file_name] = self.base[file_name]
            else:
                updated.pop(file_name, None)
            if updated != self.sources:
                previous = self.sources
                self._accept(updated)
                self.undo = [*self.undo, previous][-100:]
                self.redo.clear()
        elif method == "entity.revert":
            entity_id = p.get("id")
            if not isinstance(entity_id, str) or not entity_id:
                raise ValueError("Entity ID is required.")
            return self._revert_entity(entity_id)
        elif method in {"history.undo", "history.redo"}:
            self._require_writable()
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
