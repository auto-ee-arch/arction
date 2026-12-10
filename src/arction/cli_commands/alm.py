"""`arction alm` subcommands (verify, pull stubs, push release baseline trace links)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal

import httpx
import typer
from rich.markup import escape as rich_escape
from rich.table import Table

from arction.cli_commands import console, err_console, resolve_graphs
from arction.connectors.alm import (
    create_alm_provider,
    pull_alm_requirements,
    push_alm_baseline,
    verify_alm_requirements,
)

alm_app = typer.Typer(
    name="alm",
    help="ALM bidirectional traceability connector (Jira, Codebeamer, Polarion, offline file).",
    no_args_is_help=True,
)


@alm_app.command("verify")
def alm_verify_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    strict: Annotated[
        bool,
        typer.Option("--strict/--no-strict", help="Exit non-zero if any ALM ERROR finding occurs."),
    ] = True,
    fmt: Annotated[
        Literal["table", "json"],
        typer.Option("--format", "-f", help="Output format: table or json."),
    ] = "table",
) -> None:
    """Verify every local requirement stub against the configured ALM system (ALM-001..003)."""
    graphs = resolve_graphs(path)
    _, graph = graphs[0]
    try:
        provider = create_alm_provider(graph.config.alm, project_root=path.resolve())
        findings = verify_alm_requirements(graph, provider)
    except (ValueError, RuntimeError, FileNotFoundError, httpx.HTTPError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    if fmt == "json":
        typer.echo(json.dumps([f.model_dump(mode="json") for f in findings], indent=2))
    elif not findings:
        console.print(
            f"[bold green]ALM VERIFY PASSED[/bold green] "
            f"({len(graph.requirements)} requirement(s) verified via '{provider.provider_name}')."
        )
    else:
        table = Table(title=f"ALM Verification Findings ({provider.provider_name})")
        table.add_column("Code", style="bold red")
        table.add_column("Requirement", style="cyan")
        table.add_column("Message")
        for f in findings:
            table.add_row(rich_escape(f.code), rich_escape(f.req_id), rich_escape(f.message))
        err_console.print(table)

    if strict and any(f.severity == "ERROR" for f in findings):
        raise typer.Exit(code=1)


@alm_app.command("pull")
def alm_pull_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    write: Annotated[
        bool,
        typer.Option("--write", help="Write regenerated requirement stubs to requirements/."),
    ] = False,
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Custom output YAML path when --write is set."),
    ] = None,
) -> None:
    """Pull requirement metadata from ALM (dry-run diff by default; --write updates stubs)."""
    graphs = resolve_graphs(path)
    _, graph = graphs[0]
    try:
        provider = create_alm_provider(graph.config.alm, project_root=path.resolve())
        remote, diffs, written = pull_alm_requirements(
            graph, provider, project_root=path.resolve(), write=write, out_file=out
        )
    except (ValueError, RuntimeError, FileNotFoundError, httpx.HTTPError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    console.print(f"Fetched {len(remote)} requirement(s) from '{provider.provider_name}'.")
    for line in diffs:
        console.print(f"  {rich_escape(line)}")
    if not diffs:
        console.print("[green]Local requirement stubs match ALM.[/green]")
    if written is not None:
        console.print(f"[bold green]Wrote[/bold green] {written}")


@alm_app.command("push")
def alm_push_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    tag: Annotated[
        str,
        typer.Option("--tag", help="Release baseline tag (e.g. v0.3.0)."),
    ] = "",
    bundle: Annotated[
        Path | None,
        typer.Option(
            "--bundle",
            help="Release bundle directory containing traceability/trace.json.",
        ),
    ] = None,
    release_url: Annotated[
        str,
        typer.Option("--release-url", help="Optional GitHub Release URL to attach as link."),
    ] = "",
    out_dir: Annotated[
        Path | None,
        typer.Option("--out", help="Output directory for offline file provider push record."),
    ] = None,
) -> None:
    """Push release baseline tag, commit SHA, and trace links back to the configured ALM."""
    if not tag:
        err_console.print("[bold red]Error:[/bold red] --tag is required for `arction alm push`.")
        raise typer.Exit(code=2)

    graphs = resolve_graphs(path)
    _, graph = graphs[0]
    try:
        provider = create_alm_provider(
            graph.config.alm, project_root=path.resolve(), push_out_dir=out_dir
        )
        rep = push_alm_baseline(
            graph,
            provider,
            tag=tag,
            bundle_dir=bundle,
            project_root=path.resolve(),
            release_url=release_url,
        )
    except (ValueError, RuntimeError, FileNotFoundError, httpx.HTTPError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    extra = f" -> {rep.output_path}" if rep.output_path else ""
    console.print(
        f"[bold green]ALM PUSH COMPLETE[/bold green] ({rep.provider}) tag={rep.tag} "
        f"sha={rep.commit_sha[:12]} updated={rep.updated_count} skipped={rep.skipped_count}{extra}"
    )
