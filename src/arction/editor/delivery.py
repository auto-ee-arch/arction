"""Build offline Studio artifacts from the saved, validated project snapshot."""

from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from arction.editor.documents import Record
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
    report.check(False)
    chosen = params.get("variants", list(report.graphs))
    if not chosen or any(v not in report.graphs for v in chosen):
        raise ValueError("Select one or more validated variants.")
    if any(graph.config.drc.plugins for graph in report.graphs.values()):
        raise ValueError("This project requires external rules. Release with the trusted CLI.")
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
