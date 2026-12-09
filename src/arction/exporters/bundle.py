"""Deterministic SHA-256 checksummed release and Tier-1 ECU slice bundle builders."""

from __future__ import annotations

import hashlib
from pathlib import Path

from arction.core.graph import ArchitectureGraph
from arction.core.slicer import slice_ecu_graph
from arction.exporters.dbc import export_dbc
from arction.exporters.diagram import export_mermaid
from arction.exporters.icd import export_icd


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
) -> Path:
    """Compile a full checksummed artifact bundle (dbc/, icd/, diagrams/, manifest.sha256)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    export_dbc(graph, out_dir / "dbc")
    scope = f"Vehicle Variant `{variant_id}`" if variant_id else "Full Architecture"
    export_icd(graph, out_dir / "icd" / "icd.md", scope_label=scope)
    export_mermaid(graph, out_dir / "diagrams", views=("topology", "functional"))
    write_sha256_manifest(out_dir)
    return out_dir


def build_ecu_slice_bundle(
    graph: ArchitectureGraph,
    ecu_id: str,
    out_dir: Path,
    *,
    variant_id: str | None = None,
) -> Path:
    """Compile an isolated Tier-1 supplier package (dbc/, icd.md, manifest.sha256)."""
    sliced = slice_ecu_graph(graph, ecu_id)
    out_dir.mkdir(parents=True, exist_ok=True)
    export_dbc(sliced, out_dir / "dbc")
    scope = f"Tier-1 ECU Slice `{ecu_id}`" + (f" (Variant `{variant_id}`)" if variant_id else "")
    export_icd(sliced, out_dir / "icd.md", scope_label=scope)
    write_sha256_manifest(out_dir)
    return out_dir
