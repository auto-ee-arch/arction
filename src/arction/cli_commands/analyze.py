"""`arction analyze` subcommands (WCRT E2E latency & CAN/CAN-FD RTA)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal

import typer
from rich.markup import escape as rich_escape

from arction.analysis.latency import analyze_latency, render_latency_markdown
from arction.cli_commands import console, err_console, resolve_graphs

analyze_app = typer.Typer(
    name="analyze",
    help="Quantitative architecture analysis (WCRT latency, CAN/CAN-FD RTA).",
    no_args_is_help=True,
)


@analyze_app.command("latency")
def latency_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    chain: Annotated[
        str | None,
        typer.Option("--chain", help="Restrict analysis to a single FunctionalChain ID."),
    ] = None,
    fmt: Annotated[
        Literal["markdown", "json"],
        typer.Option("--format", "-f", help="Report output format."),
    ] = "markdown",
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Write report to directory or file instead of stdout."),
    ] = None,
) -> None:
    """Compute ISO 11898-1 CAN/CAN-FD RTA and worst-case E2E chain latency."""
    graphs = resolve_graphs(path, variant=variant, use_default_variant=True)
    vid, graph = graphs[0]
    try:
        report = analyze_latency(graph, variant=vid, chain_id=chain)
    except ValueError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    rendered = (
        json.dumps(report.model_dump(mode="json"), indent=2, sort_keys=True) + "\n"
        if fmt == "json"
        else render_latency_markdown(report)
    )
    if out is not None:
        if out.suffix in {".md", ".json"}:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(rendered, encoding="utf-8")
            console.print(f"[green]Wrote[/green] {out}")
        else:
            out.mkdir(parents=True, exist_ok=True)
            fname = "latency.json" if fmt == "json" else "latency.md"
            target = out / fname
            target.write_text(rendered, encoding="utf-8")
            console.print(f"[green]Wrote[/green] {target}")
    else:
        typer.echo(rendered, nl=False)
