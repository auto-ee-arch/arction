"""`arction sysml` subcommands (SysML v2 REST API commit push)."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

import httpx
import typer
from rich.markup import escape as rich_escape

from arction.cli_commands import console, err_console, resolve_graphs, run_drc_on_graphs
from arction.connectors.sysml_api import push_sysmlv2

sysml_app = typer.Typer(
    name="sysml",
    help="SysML v2 Systems Modeling API integration (unidirectional push).",
    no_args_is_help=True,
)


@sysml_app.command("push")
def sysml_push_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    server: Annotated[
        str | None,
        typer.Option("--server", help="SysML v2 REST API server URL (overrides arction.yaml)."),
    ] = None,
    project: Annotated[
        str | None,
        typer.Option("--project", help="Target SysML v2 project name."),
    ] = None,
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
) -> None:
    """Commit deterministic SysML v2 elements into an OMG SysML v2 REST API server."""
    graphs = resolve_graphs(path, variant=variant, use_default_variant=True)
    run_drc_on_graphs(graphs, strict=True, fail_on_warning=False)
    vid, graph = graphs[0]

    server_url = server or graph.config.sysml.server_url
    if not server_url:
        err_console.print(
            "[bold red]Error:[/bold red] Provide --server or set "
            "`sysml.server_url` in arction.yaml."
        )
        raise typer.Exit(code=2)

    try:
        res = push_sysmlv2(graph, server_url=server_url, project_name=project, variant=vid)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    action = "Created project & committed" if res.created_project else "Committed"
    console.print(
        f"[bold green]{action}[/bold green] {res.element_count} elements to "
        f"{res.project_name} ({res.project_id}), commit={res.commit_id}"
    )
