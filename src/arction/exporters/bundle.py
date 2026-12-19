"""Deterministic SHA-256 checksummed release and Tier-1 ECU slice bundle builders."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
from pathlib import Path
from typing import Any

from arction.analysis.latency import analyze_latency, render_latency_markdown
from arction.analysis.safety import analyze_safety, export_safety_artifacts
from arction.analysis.traceability import export_traceability
from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema
from arction.core.readiness import assess_architecture
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_ecu_graph
from arction.drc import create_default_engine
from arction.exporters.arxml import export_arxml
from arction.exporters.c_headers import export_c_headers
from arction.exporters.dbc import export_dbc
from arction.exporters.diagram import DiagramView, export_d2, export_mermaid
from arction.exporters.graph_json import export_graph_json
from arction.exporters.harness import derive_wires, export_harness, render_wire_list_csv
from arction.exporters.icd import export_icd, export_icd_html
from arction.exporters.ldf import export_ldf
from arction.exporters.sysmlv2 import export_sysmlv2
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


def _env_github_provenance() -> dict[str, Any] | None:
    """Collect optional GitHub Actions provenance from standard CI environment variables."""
    prov: dict[str, Any] = {}
    if sha := os.environ.get("GITHUB_SHA", "").strip():
        prov["git_sha"] = sha
    if ref := os.environ.get("GITHUB_REF", "").strip():
        prov["git_ref"] = ref
    if run_id := os.environ.get("GITHUB_RUN_ID", "").strip():
        prov["workflow_run_id"] = run_id
    if pr_num := os.environ.get("ARCTION_PR_NUMBER", "").strip():
        prov["pr_number"] = int(pr_num) if pr_num.isdigit() else pr_num
    if approvers_raw := os.environ.get("ARCTION_APPROVERS", "").strip():
        approvers = [a.strip() for a in approvers_raw.split(",") if a.strip()]
        if approvers:
            prov["approvers"] = approvers
    return prov or None


def build_variant_bundle(
    graph: ArchitectureGraph,
    out_dir: Path,
    *,
    variant_id: str | None = None,
    plugins: bool = True,
    autosar_version: str = "r22-11",
    parent_baseline: str | None = None,
    github_provenance: dict[str, Any] | None = None,
) -> Path:
    """Compile a full checksummed bundle (DBC..Wireshark + Timing, Safety, SysML, Harness)."""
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

    views: tuple[DiagramView, ...] = (
        ("topology", "functional", "behavior")
        if (graph.state_machines or graph.sequences)
        else ("topology", "functional")
    )
    export_mermaid(graph, out_dir / "diagrams", views=views)
    export_d2(graph, out_dir / "diagrams", views=views)

    # Phase 3 timing, safety, SysML v2, and harness outputs (deterministic, zero timestamps)
    timing_dir = out_dir / "timing"
    timing_dir.mkdir(parents=True, exist_ok=True)
    latency_rep = analyze_latency(graph, variant=variant_id)
    (timing_dir / "latency.json").write_text(
        json.dumps(latency_rep.model_dump(mode="json"), indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    (timing_dir / "latency.md").write_text(render_latency_markdown(latency_rep), encoding="utf-8")

    safety_rep = analyze_safety(graph, variant=variant_id, include_unaffected=True)
    export_safety_artifacts(
        graph, out_dir / "safety", variant=variant_id, report=safety_rep
    )
    export_sysmlv2(graph, out_dir / "sysmlv2", variant=variant_id)
    if not is_native_architecture_schema(graph.config.schema_version):
        export_harness(graph, out_dir / "harness")
    # A released variant must not disclose identifiers from other trims.
    # Cross-variant focus remains available in the multi-variant portal and Studio.
    export_graph_json(
        graph, out_dir / "graph.json", variant=variant_id, plugins=plugins,
        include_cross_variant=False,
    )

    # Record maturity policy, active waivers, approvers, and verification boundaries (VAL05)
    readiness = assess_architecture(
        graph,
        variant_id or "",
        resources=build_resource_report(graph),
        safety_report=safety_rep,
    )
    # Per-variant resolved features, constraint outcomes and verification status (ARC06-AC4)
    variant_record: dict[str, Any] | None = None
    if graph.variants:
        # Imported lazily: arction.core imports exporters, and this module imports arction.core.
        from arction.analysis.variant_consistency import variant_release_record

        findings = create_default_engine(graph.config, plugins=plugins).run(graph)
        variant_record = variant_release_record(
            graph,
            variant_id,
            drc_errors=sum(1 for f in findings if f.severity.value == "ERROR"),
            drc_warnings=sum(1 for f in findings if f.severity.value == "WARNING"),
        )
    meta_path = out_dir / "release_metadata.json"

    effective_provenance = (
        github_provenance if github_provenance is not None else _env_github_provenance()
    )

    def _write_metadata(managed_count: int | None, content_digest: str | None) -> None:
        meta_payload = readiness.release_metadata(
            variant_id or "",
            schema_version=graph.config.schema_version,
            parent_baseline=parent_baseline,
            managed_file_count=managed_count,
            manifest_sha256=content_digest,
            github_provenance=effective_provenance,
        )
        if variant_record is not None:
            meta_payload["variant_verification"] = variant_record
        meta_path.write_text(
            json.dumps(meta_payload, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )

    _write_metadata(None, None)
    # Write manifest first so traceability embeds exact SHA-256 digests of compiled artifacts
    write_sha256_manifest(out_dir)
    export_traceability(
        graph,
        out_dir / "traceability",
        variant=variant_id,
        bundle_dir=out_dir,
        safety_report=safety_rep,
    )
    # Compute final managed artifact count & content digest (excluding release_metadata.json to
    # avoid self-referential hash cycles), then write final manifest.sha256 covering all files.
    other_files = sorted(
        (
            p
            for p in out_dir.rglob("*")
            if p.is_file() and p.name not in {"manifest.sha256", "release_metadata.json"}
        ),
        key=lambda p: p.relative_to(out_dir).as_posix(),
    )
    content_hasher = hashlib.sha256()
    for fpath in other_files:
        rel = fpath.relative_to(out_dir).as_posix()
        digest = hashlib.sha256(fpath.read_bytes()).hexdigest()
        content_hasher.update(f"{digest}  {rel}\n".encode())
    _write_metadata(len(other_files) + 1, content_hasher.hexdigest())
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
    """Compile an isolated Tier-1 supplier package (DBC, LDF, ARXML, C99, Lua, ICD, Harness)."""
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
    if not is_native_architecture_schema(graph.config.schema_version):
        harness_dir = out_dir / "harness"
        harness_dir.mkdir(parents=True, exist_ok=True)
        wire_res = derive_wires(sliced)
        (harness_dir / "wire_list.csv").write_text(
            render_wire_list_csv(wire_res), encoding="utf-8",
        )
    write_sha256_manifest(out_dir)
    return out_dir
