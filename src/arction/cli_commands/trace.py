"""`arction trace` command: Requirement -> Element -> Compiled Artifact (sha256) -> FMEA."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal

import typer

from arction.analysis.traceability import (
    build_trace_matrix,
    render_trace_csv,
    render_trace_markdown,
)
from arction.cli_commands import console, err_console, resolve_graphs


def trace_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    bundle: Annotated[
        Path | None,
        typer.Option(
            "--bundle",
            help="Compiled variant bundle directory (reads manifest.sha256 for artifact hashes).",
        ),
    ] = None,
    fmt: Annotated[
        Literal["markdown", "csv", "json"],
        typer.Option("--format", "-f", help="Output format."),
    ] = "markdown",
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Write report to file instead of stdout."),
    ] = None,
    strict: Annotated[
        bool,
        typer.Option(
            "--strict",
            help=(
                "Exit non-zero if any requirement is unlinked or any functional/interface "
                "entity lacks req_refs."
            ),
        ),
    ] = False,
) -> None:
    """Build ASPICE SYS.3 / ISO 26262 end-to-end traceability matrix."""
    graphs = resolve_graphs(path, variant=variant, use_default_variant=True)
    vid, graph = graphs[0]
    matrix = build_trace_matrix(graph, variant=vid, bundle_dir=bundle)

    if fmt == "json":
        rendered = json.dumps(matrix.model_dump(mode="json"), indent=2, sort_keys=True) + "\n"
    elif fmt == "csv":
        rendered = render_trace_csv(matrix)
    else:
        rendered = render_trace_markdown(matrix)

    if out is not None:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(rendered, encoding="utf-8")
        console.print(f"[green]Wrote[/green] {out}")
    else:
        typer.echo(rendered, nl=False)

    if strict:
        unlinked_reqs = list(matrix.coverage.unlinked_requirements)
        traced_ids = {
            eid
            for row in matrix.requirements
            for eid in row.elements
        }
        untraced_entities = sorted(
            e.id
            for e in (
                *graph.components.values(),
                *graph.chains.values(),
                *graph.signals.values(),
                *graph.services.values(),
            )
            if not e.req_refs and e.id not in traced_ids
        )
        if unlinked_reqs or untraced_entities:
            if unlinked_reqs:
                err_console.print(
                    f"[bold red]ASPICE Traceability Error:[/bold red] Unlinked requirements: "
                    f"{', '.join(unlinked_reqs)}"
                )
            if untraced_entities:
                err_console.print(
                    f"[bold red]ASPICE Traceability Error:[/bold red] Functional/interface "
                    f"entities missing req_refs: {', '.join(untraced_entities)}"
                )
            raise typer.Exit(code=1)
