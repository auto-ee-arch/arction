"""Build offline Studio artifacts from the saved, validated project snapshot."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from arction.core.readiness import require_release_ready
from arction.editor.documents import Record
from arction.editor.integrity import verify_variant
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession, _read_rows
from arction.editor.validation import validate
from arction.exporters.bundle import build_variant_bundle


def release(session: ProjectSession, params: Record) -> Record:
    if session.read_only:
        raise ValueError(
            "LOAD-FUTURE-SCHEMA: Cannot release a project opened in protected read-only mode."
        )
    if params.get("version") != session.version:
        raise ValueError("This edit is stale. Refresh the selection.")
    if session.validation_status != "fresh" or session.analyzed_revision != session.version:
        raise ValueError(
            "Validation is in progress or stale. Wait for validation to complete before releasing."
        )
    state = session.state()
    if state["dirty"] or state.get("recovery"):
        raise ValueError("Resolve recovery and save all changes before releasing.")

    def check_disk() -> dict[str, str]:
        disk = read_sources(session.root)
        if disk != session.sources:
            raise ValueError("Project changed on disk. Reopen it before releasing.")
        return disk

    frozen_disk = check_disk()
    # Mandatory full non-incremental validation against the frozen disk snapshot before release.
    report = validate(
        session.root,
        frozen_disk,
        _read_rows(frozen_disk),
        incremental=False,
        revision=session.version,
    )
    session.apply_validation_result(session.version, frozen_disk, report)
    requested = params.get("variants")
    if requested is not None:
        if not isinstance(requested, list) or not requested:
            raise ValueError("Select one or more validated variants.")
        report.check(False, variants=requested)
        chosen = requested
    else:
        report.check(False)
        chosen = list(report.graphs)
    if not chosen or any(v not in report.graphs for v in chosen):
        raise ValueError("Select one or more validated variants.")
    if any(graph.config.drc.plugins for graph in report.graphs.values()):
        raise ValueError("This project requires external rules. Release with the trusted CLI.")
    for variant in dict.fromkeys(chosen):
        require_release_ready(report.graphs[variant], variant)
    parent = Path(params["out"]).resolve(strict=True)
    if not parent.is_dir():
        raise ValueError("Select an existing directory for release output.")
    parent_baseline = (
        str(params["parent_baseline"])
        if isinstance(params.get("parent_baseline"), str) and params["parent_baseline"].strip()
        else None
    )
    # The bundle writer clears its destination. Only give it fresh, private directories.
    destination = parent / f"release-{uuid4().hex[:12]}"
    with TemporaryDirectory(dir=parent) as tmp:
        staged = Path(tmp) / "bundle"
        for variant in dict.fromkeys(chosen):
            build_variant_bundle(
                report.graphs[variant],
                staged / (variant or "full"),
                variant_id=variant or None,
                plugins=False,
                parent_baseline=parent_baseline,
            )
        check_disk()
        staged.rename(destination)
    result: Record = {"path": str(destination), "variants": chosen}
    verification = _variant_verification(destination, chosen)
    if verification:
        result["variant_verification"] = verification
    return result


def _variant_verification(destination: Path, chosen: list[str]) -> Record:
    """Collect per-variant verification records written into release_metadata.json."""
    records: Record = {}
    for variant in dict.fromkeys(chosen):
        meta_file = destination / (variant or "full") / "release_metadata.json"
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        record = meta.get("variant_verification") if isinstance(meta, dict) else None
        if isinstance(record, dict):
            records[variant or "full"] = record
    return records


def verify_release(_session: ProjectSession, params: Record) -> Record:
    """Verify explicitly requested output without rebuilding the bundle."""
    variants = params.get("variants")
    if not isinstance(variants, list) or not variants or any(
        not isinstance(variant, str) for variant in variants
    ):
        raise ValueError("Expected the variants of a completed release.")
    results = [verify_variant(Path(params["path"]), name) for name in variants]
    status = "passed" if all(item["status"] == "passed" for item in results) else "failed"
    return {"status": status, "variants": results}
