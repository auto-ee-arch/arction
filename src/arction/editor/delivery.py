"""Build offline Studio artifacts from the saved, validated project snapshot."""

from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from arction.core.readiness import require_release_ready
from arction.editor.documents import Record
from arction.editor.integrity import verify_variant
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession
from arction.exporters.bundle import build_variant_bundle


def release(session: ProjectSession, params: Record) -> Record:
    state = session.call("project.validate", params)
    if state["dirty"] or state.get("recovery"):
        raise ValueError("Resolve recovery and save all changes before releasing.")

    def check_disk() -> None:
        if read_sources(session.root) != session.sources:
            raise ValueError("Project changed on disk. Reopen it before releasing.")

    check_disk()
    report = session.report
    chosen = params.get("variants", list(report.graphs))
    native = any(graph.config.schema_version == "1.2" for graph in report.graphs.values())
    if not native:
        report.check(False)
    else:
        if not isinstance(chosen, list):
            raise ValueError("Select one or more validated variants.")
        for issue in report.issues:
            variant = issue.get("variant")
            if issue["severity"] != "ERROR":
                continue
            if issue.get("drc") and variant and variant not in chosen:
                continue
            raise ValueError(f"{issue['code']}: {issue['message']}")
    if not chosen or any(v not in report.graphs for v in chosen):
        raise ValueError("Select one or more validated variants.")
    if any(graph.config.drc.plugins for graph in report.graphs.values()):
        raise ValueError("This project requires external rules. Release with the trusted CLI.")
    for variant in dict.fromkeys(chosen):
        require_release_ready(report.graphs[variant], variant)
    parent = Path(params["out"]).resolve(strict=True)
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
            )
        check_disk()
        staged.rename(destination)
    return {"path": str(destination), "variants": chosen}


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
