"""Transactional Studio RPC helpers for loss-aware DBC/LDF/ARXML exchange (NET11, ADR 0038)."""

from __future__ import annotations

import re
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

from lxml import etree

from arction.editor.documents import LAYERS, Record, entities, parse
from arction.exporters.arxml import (
    AUTOSAR_VERSION_SCHEMAS,
    build_arxml_export_report,
    export_arxml,
)
from arction.exporters.dbc import build_dbc_export_report, export_dbc
from arction.exporters.ldf import LinVersion, build_ldf_export_report, export_ldf
from arction.importers.arxml_importer import import_arxml
from arction.importers.dbc_importer import import_dbc
from arction.importers.exchange import ExchangeReport, get_format_support_matrix
from arction.importers.ldf_importer import import_ldf

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

_CONFLICT_STRATEGIES = frozenset({"skip", "update", "create"})
_NON_SNAKE_RE = re.compile(r"[^a-z0-9_]+")


def _slug(raw: str) -> str:
    cleaned = _NON_SNAKE_RE.sub("_", raw.lower()).strip("_")
    if not cleaned:
        return "imported"
    if not cleaned[0].isalpha():
        return f"n_{cleaned}"
    return cleaned


def _replace_refs_recursive(obj: Any, renames: dict[str, str]) -> Any:
    if isinstance(obj, str):
        return renames.get(obj, obj)
    if isinstance(obj, list):
        return [_replace_refs_recursive(item, renames) for item in obj]
    if isinstance(obj, dict):
        return {k: _replace_refs_recursive(v, renames) for k, v in obj.items()}
    return obj


def _alloc_unique(base: str, reserved: set[str]) -> str:
    candidate = f"{base}_imported"
    if candidate not in reserved:
        reserved.add(candidate)
        return candidate
    idx = 2
    while f"{base}_imported_{idx}" in reserved:
        idx += 1
    unique = f"{base}_imported_{idx}"
    reserved.add(unique)
    return unique


def get_exchange_matrix() -> Record:
    """Return the single-source machine-readable format support matrix."""
    return {"formats": get_format_support_matrix()}


def preview_exchange_import(session: ProjectSession, params: Record) -> Record:
    """Parse DBC/LDF/ARXML in isolation and preview additions, conflicts, and loss report."""
    fmt = str(params.get("format") or "").strip().lower()
    if fmt not in {"dbc", "ldf", "arxml"}:
        raise ValueError("format must be one of 'dbc', 'ldf', or 'arxml'.")

    raw_content = params.get("content")
    raw_path = params.get("path")
    if isinstance(raw_content, str) and raw_content.strip():
        filename = str(params.get("filename") or f"import.{fmt}")
        source_bytes = raw_content.encode("utf-8")
    elif isinstance(raw_path, str) and raw_path.strip():
        src_p = Path(raw_path)
        if not src_p.is_file():
            raise ValueError(f"Import source file not found: {src_p}")
        filename = src_p.name
        source_bytes = src_p.read_bytes()
    else:
        raise ValueError("Either 'content' or 'path' must be provided for import preview.")

    default_strategy = str(params.get("conflict_strategy") or "skip").strip().lower()
    if default_strategy not in _CONFLICT_STRATEGIES:
        raise ValueError("conflict_strategy must be 'skip', 'update', or 'create'.")

    raw_per_entity = params.get("entity_strategies")
    entity_strategies: dict[str, str] = {}
    if isinstance(raw_per_entity, dict):
        for eid, strat in raw_per_entity.items():
            st = str(strat).strip().lower()
            if st not in _CONFLICT_STRATEGIES:
                raise ValueError(f"Invalid conflict strategy {st!r} for '{eid}'.")
            entity_strategies[str(eid)] = st

    bus_id_raw = params.get("bus_id")
    if fmt in {"dbc", "ldf"}:
        if isinstance(bus_id_raw, str) and bus_id_raw.strip():
            bus_id = bus_id_raw.strip()
        else:
            stem = _slug(Path(filename).stem)
            bus_id = f"bus:{stem}"
    else:
        bus_id = ""

    bitrate_kbps = 500
    if "bitrate_kbps" in params and params["bitrate_kbps"] is not None:
        bitrate_kbps = int(params["bitrate_kbps"])

    with tempfile.TemporaryDirectory(prefix="arction-exchange-preview-") as tmp_str:
        tmp_dir = Path(tmp_str)
        in_file = tmp_dir / filename
        in_file.write_bytes(source_bytes)
        out_dir = tmp_dir / "scaffold"
        out_dir.mkdir(parents=True, exist_ok=True)

        exchange_report: ExchangeReport
        try:
            if fmt == "dbc":
                dbc_rep = import_dbc(in_file, bus_id, out_dir, bitrate_kbps=bitrate_kbps)
                exchange_report = dbc_rep.exchange
            elif fmt == "ldf":
                ldf_rep = import_ldf(in_file, bus_id, out_dir)
                exchange_report = ldf_rep.exchange
            else:
                arxml_rep = import_arxml(in_file, out_dir)
                exchange_report = arxml_rep.exchange
        except (ValueError, OSError, etree.XMLSyntaxError) as exc:
            raise ValueError(f"Failed to parse {fmt.upper()} input: {exc}") from exc
        except Exception as exc:
            raise ValueError(f"Failed to parse {fmt.upper()} input: {exc}") from exc

        # Load generated YAML files into row records without touching session.sources
        docs: dict[str, Record] = {}
        for yaml_path in sorted(out_dir.rglob("*.yaml")):
            rel = yaml_path.relative_to(out_dir).as_posix()
            docs[rel] = parse(yaml_path.read_text(encoding="utf-8"))
        if "arction.yaml" not in docs:
            docs["arction.yaml"] = parse("")
        imported_rows = [r for r in entities(docs) if r.get("kind") != "project"]

    existing_by_id: dict[str, Record] = {
        str(row["id"]): row for row in session.rows if isinstance(row.get("id"), str)
    }
    reserved_ids: set[str] = set(session.reserved_ids())

    # First pass: determine renames for conflict_strategy == "create"
    renames: dict[str, str] = {}
    for row in imported_rows:
        eid = str(row["id"])
        if eid in existing_by_id:
            strat = entity_strategies.get(eid, default_strategy)
            if strat == "create":
                renames[eid] = _alloc_unique(eid, reserved_ids)

    proposed_additions: list[Record] = []
    conflicts: list[Record] = []
    batch_rows: list[Record] = []
    add_count = 0
    update_count = 0
    skip_count = 0

    for row in imported_rows:
        orig_id = str(row["id"])
        kind = str(row["kind"])
        if kind not in LAYERS:
            continue
        target_file = str(row["file"])
        data = _replace_refs_recursive(dict(row["data"]), renames)
        if orig_id in renames:
            data["id"] = renames[orig_id]
        name = str(data.get("name") or data.get("id") or orig_id)

        if orig_id in existing_by_id:
            strat = entity_strategies.get(orig_id, default_strategy)
            existing = existing_by_id[orig_id]
            conflicts.append(
                {
                    "id": orig_id,
                    "kind": kind,
                    "name": name,
                    "strategy": strat,
                    "existing_file": existing["file"],
                    "resolved_id": renames.get(orig_id, orig_id),
                }
            )
            if strat == "skip":
                skip_count += 1
                continue
            if strat == "update":
                if str(existing["kind"]) != kind:
                    skip_count += 1
                    continue
                update_count += 1
                batch_rows.append(
                    {
                        "id": orig_id,
                        "kind": kind,
                        "data": data,
                    }
                )
            else:
                # strat == "create" with unique suffixed ID
                add_count += 1
                new_id = renames[orig_id]
                proposed_additions.append(
                    {"id": new_id, "kind": kind, "file": target_file, "name": name}
                )
                batch_rows.append(
                    {
                        "create": True,
                        "kind": kind,
                        "file": target_file,
                        "data": data,
                    }
                )
        else:
            add_count += 1
            proposed_additions.append(
                {"id": orig_id, "kind": kind, "file": target_file, "name": name}
            )
            batch_rows.append(
                {
                    "create": True,
                    "kind": kind,
                    "file": target_file,
                    "data": data,
                }
            )

    exchange_report.conflicts = conflicts
    return {
        "format": fmt,
        "version": exchange_report.version,
        "exchange_report": exchange_report.to_dict(),
        "proposed_additions": proposed_additions,
        "conflicts": conflicts,
        "summary": {
            "add_count": add_count,
            "update_count": update_count,
            "skip_count": skip_count,
            "unsupported_count": len(exchange_report.unsupported_fields),
            "lossy_count": len(exchange_report.lossy_conversions),
        },
        "batch_rows": batch_rows,
    }


def apply_exchange_import(session: ProjectSession, params: Record) -> Record:
    """Apply a previewed DBC/LDF/ARXML import atomically as a single undoable batch."""
    session._require_writable()
    preview = preview_exchange_import(session, params)
    batch_rows = preview["batch_rows"]
    if batch_rows:
        state = session.call(
            "project.batch",
            {"version": session.version, "rows": batch_rows},
        )
    else:
        state = session.state()
    return {
        "applied": bool(batch_rows),
        "summary": preview["summary"],
        "exchange_report": preview["exchange_report"],
        "state": state,
    }


def export_exchange(session: ProjectSession, params: Record) -> Record:
    """Export the active project graph to DBC, LDF, or ARXML with a loss-aware ExchangeReport."""
    fmt = str(params.get("format") or "").strip().lower()
    if fmt not in {"dbc", "ldf", "arxml"}:
        raise ValueError("format must be one of 'dbc', 'ldf', or 'arxml'.")

    variant = str(params.get("variant") or "")
    with session._lock:
        graph = session.report.graphs.get(variant)
        if graph is None and session.report.graphs:
            graph = next(iter(session.report.graphs.values()))
    if graph is None:
        raise ValueError("Project graph is unavailable; resolve schema errors before exporting.")

    raw_version = params.get("export_version") or params.get("format_version")
    raw_out = params.get("out_dir")

    def _run_export(target_dir: Path) -> tuple[list[Path], ExchangeReport, str]:
        if fmt == "dbc":
            written = export_dbc(graph, target_dir)
            rep = build_dbc_export_report(graph, written_files=written)
            return written, rep, rep.version
        if fmt == "ldf":
            lin_ver_str = str(raw_version or "2.1")
            if lin_ver_str not in {"2.1", "2.2"}:
                raise ValueError("LDF version must be '2.1' or '2.2'.")
            lin_ver = cast(LinVersion, lin_ver_str)
            written = export_ldf(graph, target_dir, lin_version=lin_ver)
            rep = build_ldf_export_report(graph, lin_version=lin_ver, written_files=written)
            return written, rep, lin_ver
        ar_ver = str(raw_version or "r22-11")
        if ar_ver not in AUTOSAR_VERSION_SCHEMAS:
            supported = ", ".join(sorted(AUTOSAR_VERSION_SCHEMAS))
            raise ValueError(f"Unsupported AUTOSAR version '{ar_ver}'. Supported: {supported}.")
        written = export_arxml(graph, target_dir, autosar_version=ar_ver)
        rep = build_arxml_export_report(graph, autosar_version=ar_ver, written_files=written)
        return written, rep, ar_ver

    files_out: list[Record] = []
    if isinstance(raw_out, str) and raw_out.strip():
        out_path = Path(raw_out.strip())
        written, report, ver = _run_export(out_path)
        for p in written:
            files_out.append(
                {
                    "filename": p.name,
                    "path": str(p),
                    "content": p.read_text(encoding="utf-8"),
                }
            )
    else:
        with tempfile.TemporaryDirectory(prefix="arction-exchange-export-") as tmp_str:
            written, report, ver = _run_export(Path(tmp_str))
            for p in written:
                files_out.append(
                    {
                        "filename": p.name,
                        "content": p.read_text(encoding="utf-8"),
                    }
                )
            report.written_files = [p.name for p in written]

    return {
        "format": cast(Literal["dbc", "ldf", "arxml"], fmt),
        "version": ver,
        "files": files_out,
        "exchange_report": report.to_dict(),
    }
