"""`arction analyze` subcommands (WCRT E2E latency & CAN/CAN-FD RTA)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal

import typer
from rich.markup import escape as rich_escape

from arction.analysis.cybersecurity import analyze_cybersecurity
from arction.analysis.diagnostics import analyze_diagnostics
from arction.analysis.ethernet_qos import analyze_ethernet_qos
from arction.analysis.latency import analyze_latency, render_latency_markdown
from arction.analysis.pdu_nm import analyze_pdu_and_nm
from arction.analysis.soa_instances import analyze_soa_instances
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


def _emit_json(payload: object, out: Path | None) -> None:
    rendered = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    if out is not None:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(rendered, encoding="utf-8")
        console.print(f"[green]Wrote[/green] {out}")
    else:
        typer.echo(rendered, nl=False)


@analyze_app.command("pdu-nm")
def pdu_nm_cmd(
    path: Annotated[Path, typer.Argument()] = Path("."),
    variant: Annotated[str | None, typer.Option("--variant")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o")] = None,
) -> None:
    """Analyze multi-mode PDU bus loads, event bursts, RX timeouts, and NM sleep states."""
    _, graph = resolve_graphs(path, variant=variant, use_default_variant=True)[0]
    _emit_json(analyze_pdu_and_nm(graph), out)


@analyze_app.command("soa")
def soa_cmd(
    path: Annotated[Path, typer.Argument()] = Path("."),
    variant: Annotated[str | None, typer.Option("--variant")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o")] = None,
) -> None:
    """Analyze separated SOA ServiceInstances and ServiceEndpoints (NET08)."""
    _, graph = resolve_graphs(path, variant=variant, use_default_variant=True)[0]
    _emit_json(analyze_soa_instances(graph), out)


@analyze_app.command("ethernet-qos")
def ethernet_qos_cmd(
    path: Annotated[Path, typer.Argument()] = Path("."),
    variant: Annotated[str | None, typer.Option("--variant")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o")] = None,
) -> None:
    """Analyze Ethernet VLAN routing, QoS queues, OTA bursts, TSN, and link failures (NET09)."""
    _, graph = resolve_graphs(path, variant=variant, use_default_variant=True)[0]
    _emit_json(analyze_ethernet_qos(graph), out)


@analyze_app.command("diagnostics")
def diagnostics_cmd(
    path: Annotated[Path, typer.Argument()] = Path("."),
    variant: Annotated[str | None, typer.Option("--variant")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o")] = None,
) -> None:
    """Analyze offline UDS diagnostic services and request/response paths (NET10)."""
    _, graph = resolve_graphs(path, variant=variant, use_default_variant=True)[0]
    _emit_json(analyze_diagnostics(graph), out)


@analyze_app.command("cybersecurity")
def cybersecurity_cmd(
    path: Annotated[Path, typer.Argument()] = Path("."),
    variant: Annotated[str | None, typer.Option("--variant")] = None,
    disconnect_upload: Annotated[
        list[str] | None,
        typer.Option("--disconnect-upload", help="Simulate disconnecting upload flow IDs."),
    ] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o")] = None,
) -> None:
    """Analyze offline ISO/SAE 21434 cybersecurity policies and IDPS traceability (SEC01)."""
    _, graph = resolve_graphs(path, variant=variant, use_default_variant=True)[0]
    _emit_json(analyze_cybersecurity(graph, disconnected_upload_flows=disconnect_upload), out)
