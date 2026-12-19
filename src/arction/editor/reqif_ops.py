"""Studio RPC handlers for local file-based ReqIF 1.2 exchange (COL03, ADR 0051)."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

from arction.core.loader import load_project
from arction.editor.documents import Record
from arction.importers.reqif_exchange import export_reqif_xml, plan_reqif_import

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession


def _load_reqif_bytes(params: Record) -> tuple[bytes, str]:
    raw_content = params.get("content")
    raw_path = params.get("path")
    if isinstance(raw_content, str) and raw_content.strip():
        filename = str(params.get("filename") or "requirements.reqif")
        return raw_content.encode("utf-8"), filename
    if isinstance(raw_path, str) and raw_path.strip():
        src = Path(raw_path)
        if not src.is_file():
            raise ValueError(f"ReqIF source file not found: {src}")
        return src.read_bytes(), src.name
    raise ValueError("Provide either 'content' or 'path' for ReqIF import.")


def preview_reqif_import(session: ProjectSession, params: Record) -> Record:
    """Parse a local ReqIF 1.2 file and return additions, updates, and external deletions."""
    xml_bytes, filename = _load_reqif_bytes(params)
    target_file = str(params.get("target_file") or "requirements/reqif_imported.yaml")
    plan = plan_reqif_import(
        session.sources,
        xml_bytes,
        source_name=filename,
        target_file=target_file,
    )
    return plan.to_preview_dict()


def apply_reqif_import(session: ProjectSession, params: Record) -> Record:
    """Apply a local ReqIF 1.2 import into the active Studio session as one undoable step."""
    session._require_writable()
    xml_bytes, filename = _load_reqif_bytes(params)
    target_file = str(params.get("target_file") or "requirements/reqif_imported.yaml")
    plan = plan_reqif_import(
        session.sources,
        xml_bytes,
        source_name=filename,
        target_file=target_file,
    )
    if plan.proposed_sources != session.sources:
        previous = session.sources
        session._accept(plan.proposed_sources)
        session.undo = [*session.undo, previous][-100:]
        session.redo.clear()
    return {
        "preview": plan.to_preview_dict(),
        "state": session.state(),
    }


def export_reqif_rpc(session: ProjectSession, params: Record) -> Record:
    """Export current session requirements to ReqIF 1.2 XML (returned inline and/or written)."""
    loaded = load_project(session.root, sources=session.sources)
    out_raw = params.get("out_path")
    out_path = Path(str(out_raw)) if isinstance(out_raw, str) and out_raw.strip() else None
    result = export_reqif_xml(
        list(loaded.requirements),
        project_name=loaded.config.project_name,
        out_path=out_path,
    )
    return {
        "xml": result.xml_text,
        "output_path": str(result.output_path) if result.output_path else None,
        "exchange_report": result.exchange.to_dict(),
    }
