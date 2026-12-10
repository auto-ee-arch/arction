"""Deterministic SHA-256 checksummed release and Tier-1 ECU slice bundle builders."""

from __future__ import annotations

import hashlib
import shutil
from pathlib import Path

from arction.core.graph import ArchitectureGraph
from arction.core.slicer import slice_ecu_graph
from arction.exporters.arxml import export_arxml
from arction.exporters.c_headers import export_c_headers
from arction.exporters.dbc import export_dbc
from arction.exporters.diagram import export_d2, export_mermaid
from arction.exporters.graph_json import export_graph_json
from arction.exporters.icd import export_icd, export_icd_html
from arction.exporters.ldf import export_ldf
from arction.exporters.wireshark import export_wireshark


def _clean_output_dir(out_dir: Path) -> None:
    """Remove stale files inside out_dir so re-builds never leak obsolete artifacts."""
    if out_dir.exists():
        for child in list(out_dir.iterdir()):
            if child.is_dir():
                shutil.rmtree(child)
            else:
                child.unlink()
    out_dir.mkdir(parents=True, exist_ok=True)


def write_sha256_manifest(bundle_dir: Path) -> Path:
    """Compute SHA-256 checksums for all files in `bundle_dir` sorted by POSIX path."""
    manifest_path = bundle_dir / "manifest.sha256"
    entries: list[str] = []
    files = sorted(
        (p for p in bundle_dir.rglob("*") if p.is_file() and p != manifest_path),
        key=lambda p: p.relative_to(bundle_dir).as_posix(),
    )
    for fpath in files:
        digest = hashlib.sha256(fpath.read_bytes()).hexdigest()
        rel = fpath.relative_to(bundle_dir).as_posix()
        entries.append(f"{digest}  {rel}")
    manifest_path.write_text("\n".join(entries) + ("\n" if entries else ""), encoding="utf-8")
    return manifest_path


def build_variant_bundle(
    graph: ArchitectureGraph,
    out_dir: Path,
    *,
    variant_id: str | None = None,
    autosar_version: str = "r22-11",
) -> Path:
    """Compile a full checksummed bundle (DBC, LDF, ARXML, C99, Lua, ICD, Diagrams, JSON)."""
    _clean_output_dir(out_dir)
    export_dbc(graph, out_dir / "dbc")
    export_ldf(graph, out_dir / "ldf")
    export_arxml(graph, out_dir / "arxml", autosar_version=autosar_version)
    export_c_headers(graph, out_dir / "c_headers")
    if graph.services:
        export_wireshark(graph, out_dir / "wireshark")
    scope = f"Vehicle Variant `{variant_id}`" if variant_id else "Full Architecture"
    export_icd(graph, out_dir / "icd" / "icd.md", scope_label=scope)
    export_icd_html(graph, out_dir / "icd" / "icd.html", scope_label=scope)
    export_mermaid(graph, out_dir / "diagrams", views=("topology", "functional"))
    export_d2(graph, out_dir / "diagrams", views=("topology", "functional"))
    export_graph_json(graph, out_dir / "graph.json", variant=variant_id)
    write_sha256_manifest(out_dir)
    return out_dir


def build_ecu_slice_bundle(
    graph: ArchitectureGraph,
    ecu_id: str,
    out_dir: Path,
    *,
    variant_id: str | None = None,
    autosar_version: str = "r22-11",
) -> Path:
    """Compile an isolated Tier-1 supplier package (DBC, LDF, ARXML, C99, Lua, ICD, manifest)."""
    sliced = slice_ecu_graph(graph, ecu_id)
    _clean_output_dir(out_dir)
    export_dbc(sliced, out_dir / "dbc")
    export_ldf(sliced, out_dir / "ldf")
    export_arxml(sliced, out_dir / "arxml", autosar_version=autosar_version)
    export_c_headers(sliced, out_dir / "c_headers")
    if sliced.services:
        export_wireshark(sliced, out_dir / "wireshark")
    scope = f"Tier-1 ECU Slice `{ecu_id}`" + (f" (Variant `{variant_id}`)" if variant_id else "")
    export_icd(sliced, out_dir / "icd.md", scope_label=scope)
    write_sha256_manifest(out_dir)
    return out_dir
