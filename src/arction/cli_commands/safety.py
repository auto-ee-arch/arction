"""`arction safety` subcommands (FMEA, FTA, single-point faults, entity impact query)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal

import typer
from rich.markup import escape as rich_escape
from rich.table import Table

from arction.analysis.safety import (
    analyze_safety,
    export_safety_artifacts,
    query_entity_impact,
    render_fault_tree_mermaid,
)
from arction.cli_commands import console, err_console, resolve_graphs
from arction.schema.common import ASIL

safety_app = typer.Typer(
    name="safety",
    help="Automated ISO 26262 safety analysis (FMEA, FTA, minimal cut sets, impact query).",
    no_args_is_help=True,
)


@safety_app.command("fmea")
def fmea_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for FMEA/FTA reports."),
    ] = Path("dist/safety"),
) -> None:
    """Generate deterministic FMEA (MD/CSV/JSON), FTA, and single-point-fault reports."""
    graphs = resolve_graphs(path, variant=variant, use_default_variant=True)
    vid, graph = graphs[0]
    written = export_safety_artifacts(graph, out, variant=vid)
    for p in written:
        console.print(f"[green]Wrote[/green] {p}")


@safety_app.command("fta")
def fta_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    chain: Annotated[
        str,
        typer.Option(
            "--chain",
            help="Target FunctionalChain ID (e.g. fc:lighting.auto_headlight).",
        ),
    ] = "",
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    fmt: Annotated[
        Literal["mermaid", "json"],
        typer.Option("--format", "-f", help="Output format."),
    ] = "mermaid",
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Write output to file instead of stdout."),
    ] = None,
) -> None:
    """Generate a compact DAG Fault Tree & MOCUS minimal cut sets for a FunctionalChain."""
    graphs = resolve_graphs(path, variant=variant, use_default_variant=True)
    vid, graph = graphs[0]
    report = analyze_safety(graph, variant=vid)
    if chain:
        matches = [ft for ft in report.fault_trees if ft.chain_id == chain]
        if not matches:
            err_console.print(
                f"[bold red]Error:[/bold red] Unknown FunctionalChain '{rich_escape(chain)}'"
            )
            raise typer.Exit(code=1)
        ft = matches[0]
    else:
        if not report.fault_trees:
            err_console.print("[yellow]No FunctionalChains declared.[/yellow]")
            raise typer.Exit(code=0)
        ft = report.fault_trees[0]

    rendered = (
        json.dumps(ft.model_dump(mode="json"), indent=2, sort_keys=True) + "\n"
        if fmt == "json"
        else render_fault_tree_mermaid(ft)
    )
    if out is not None:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(rendered, encoding="utf-8")
        console.print(f"[green]Wrote[/green] {out}")
    else:
        typer.echo(rendered, nl=False)


@safety_app.command("impact")
def impact_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ],
    entity_id: Annotated[
        str,
        typer.Argument(help="Target entity ID (e.g. pwr:pdc_main.efuse_04, ecu:zonal_front)."),
    ],
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    min_asil: Annotated[
        Literal["QM", "ASIL_A", "ASIL_B", "ASIL_C", "ASIL_D"],
        typer.Option("--min-asil", help="Filter affected chains by minimum ASIL."),
    ] = "QM",
    fmt: Annotated[
        Literal["table", "json"],
        typer.Option("--format", "-f", help="Output format."),
    ] = "table",
) -> None:
    """Query which FunctionalChains become LOST or DEGRADED if an entity fails."""
    graphs = resolve_graphs(path, variant=variant, use_default_variant=True)
    vid, graph = graphs[0]
    try:
        rows = query_entity_impact(
            graph, entity_id, min_asil=ASIL(min_asil), variant=vid
        )
    except ValueError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    if fmt == "json":
        payload = [r.model_dump(mode="json") for r in rows]
        typer.echo(json.dumps(payload, indent=2, sort_keys=True))
        return

    table = Table(title=f"Safety Impact Query: {entity_id} (min ASIL: {min_asil})")
    table.add_column("Failure Mode", style="bold")
    table.add_column("Affected Chain")
    table.add_column("ASIL")
    table.add_column("Impact")
    table.add_column("Safety Goal")
    table.add_column("Via")

    any_rows = False
    for row in rows:
        for ci in row.affected_chains:
            any_rows = True
            style = "bold red" if ci.impact == "LOST" else "yellow"
            table.add_row(
                rich_escape(row.failure_mode),
                rich_escape(ci.chain_id),
                rich_escape(ci.asil),
                f"[{style}]{ci.impact}[/{style}]",
                rich_escape(ci.safety_goal_ref or "-"),
                rich_escape(", ".join(ci.via) or "-"),
            )
    if not any_rows:
        console.print(
            f"[green]No chains with ASIL >= {min_asil} impacted by "
            f"'{rich_escape(entity_id)}'.[/green]"
        )
    else:
        console.print(table)
