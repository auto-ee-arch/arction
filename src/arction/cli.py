"""Arction Typer CLI."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated, Literal

import typer
from lxml import etree
from rich.console import Console
from rich.markup import escape as rich_escape
from rich.table import Table

from arction.cli_commands.alm import alm_app
from arction.cli_commands.analyze import analyze_app
from arction.cli_commands.safety import safety_app
from arction.cli_commands.sysml import sysml_app
from arction.cli_commands.trace import trace_cmd
from arction.core.diff import diff_architectures, render_diff_markdown
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import Diagnostic, LoadedProject, export_json_schemas, load_project
from arction.core.slicer import slice_project_variant
from arction.drc import Severity, create_default_engine
from arction.exporters.arxml import export_arxml
from arction.exporters.bundle import build_ecu_slice_bundle, build_variant_bundle
from arction.exporters.c_headers import export_c_headers
from arction.exporters.dbc import export_dbc
from arction.exporters.diagram import DiagramView, export_d2, export_mermaid
from arction.exporters.graph_json import export_graph_json, export_portal_data
from arction.exporters.harness import export_harness
from arction.exporters.icd import export_icd, export_icd_html
from arction.exporters.ldf import export_ldf
from arction.exporters.sysmlv2 import export_sysmlv2
from arction.exporters.wireshark import export_wireshark
from arction.importers.arxml_importer import import_arxml
from arction.importers.dbc_importer import import_dbc

AutosarVersion = Literal[
    "r20-11", "r21-11", "r22-11", "r23-11", "r24-11", "r25-11", "r26-11"
]
ExportFormat = Literal[
    "dbc",
    "ldf",
    "icd",
    "icd-html",
    "arxml",
    "c-headers",
    "wireshark",
    "graph-json",
    "sysmlv2",
    "harness",
]

app = typer.Typer(
    name="arction",
    help="Arction — Automotive E/E Architecture as Code (AaC) compiler and validator.",
    no_args_is_help=True,
)
import_app = typer.Typer(
    name="import",
    help="Import legacy automotive databases (DBC, ARXML) into Arction YAML modules.",
    no_args_is_help=True,
)
app.add_typer(import_app, name="import")
app.add_typer(analyze_app, name="analyze")
app.add_typer(safety_app, name="safety")
app.add_typer(sysml_app, name="sysml")
app.add_typer(alm_app, name="alm")
app.command("trace")(trace_cmd)

console = Console()
err_console = Console(stderr=True)


def _print_diagnostics(diagnostics: list[Diagnostic], title: str = "Validation Errors") -> None:
    table = Table(title=title, show_lines=False)
    table.add_column("Code", style="bold red")
    table.add_column("Location", style="cyan")
    table.add_column("Message")
    for diag in diagnostics:
        table.add_row(
            rich_escape(diag.code),
            rich_escape(diag.location.format() if diag.location else "-"),
            rich_escape(diag.message),
        )
    err_console.print(table)


def _resolve_graphs(
    project_path: Path,
    *,
    variant: str | None = None,
    all_variants: bool = False,
    use_default_variant: bool = False,
) -> list[tuple[str | None, ArchitectureGraph]]:
    """Load, optionally slice across variants, and validate ArchitectureGraph(s)."""
    if all_variants and variant is not None:
        err_console.print(
            "[bold red]Error:[/bold red] Cannot combine --variant and --all-variants."
        )
        raise typer.Exit(code=2)

    loaded: LoadedProject = load_project(project_path)
    effective_variant = variant
    if (
        not all_variants
        and effective_variant is None
        and use_default_variant
        and loaded.config.default_variant is not None
    ):
        effective_variant = loaded.config.default_variant

    will_slice = all_variants or effective_variant is not None
    full_graph, base_diags = build_graph(loaded, enforce_slot_uniqueness=not will_slice)
    if base_diags:
        _print_diagnostics(base_diags)
        raise typer.Exit(code=1)

    if all_variants:
        variant_ids = sorted(full_graph.variants)
        if not variant_ids:
            return [(None, full_graph)]
        graphs: list[tuple[str | None, ArchitectureGraph]] = []
        for vid in variant_ids:
            sliced = slice_project_variant(loaded, vid)
            g, diags = build_graph(sliced)
            if diags:
                _print_diagnostics(diags, title=f"Validation Errors (variant: {vid})")
                raise typer.Exit(code=1)
            graphs.append((vid, g))
        return graphs

    if effective_variant is not None:
        try:
            sliced = slice_project_variant(loaded, effective_variant)
        except ValueError as exc:
            err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
            raise typer.Exit(code=1) from exc
        g, diags = build_graph(sliced)
        if diags:
            _print_diagnostics(diags, title=f"Validation Errors (variant: {effective_variant})")
            raise typer.Exit(code=1)
        return [(effective_variant, g)]

    return [(None, full_graph)]


def _run_drc_on_graphs(
    graphs: list[tuple[str | None, ArchitectureGraph]],
    *,
    strict: bool,
    fail_on_warning: bool,
) -> None:
    has_error = False
    has_warning = False

    for vid, graph in graphs:
        try:
            engine = create_default_engine(graph.config)
        except (ImportError, AttributeError, TypeError, ValueError) as exc:
            err_console.print(
                f"[bold red]Error:[/bold red] Failed to load DRC plugins: {rich_escape(str(exc))}"
            )
            raise typer.Exit(code=1) from exc
        findings = engine.run(graph)
        label = f" \\[{rich_escape(vid)}]" if vid else ""
        if not findings:
            console.print(
                f"[bold green]DRC PASSED{label}[/bold green] "
                f"({len(engine.rules)} rule(s) checked, 0 findings)."
            )
            continue

        table_title = f"DRC Findings ({vid})" if vid else "DRC Findings"
        table = Table(title=table_title, show_lines=False)
        table.add_column("Severity")
        table.add_column("Rule", style="bold")
        table.add_column("Location", style="cyan")
        table.add_column("Message")

        for f in findings:
            style = (
                "bold red"
                if f.severity == Severity.ERROR
                else "yellow"
                if f.severity == Severity.WARNING
                else "blue"
            )
            if f.severity == Severity.ERROR:
                has_error = True
            elif f.severity == Severity.WARNING:
                has_warning = True
            msg_text = f.message if not f.hint else f"{f.message}\nHint: {f.hint}"
            table.add_row(
                f"[{style}]{f.severity.value}[/{style}]",
                rich_escape(f.rule_id),
                rich_escape(f.location.format() if f.location else "-"),
                rich_escape(msg_text),
            )
        err_console.print(table)

    if (strict and has_error) or (fail_on_warning and has_warning):
        raise typer.Exit(code=1)


@app.command()
def check(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Validate a specific 100% vehicle variant slice."),
    ] = None,
    all_variants: Annotated[
        bool,
        typer.Option("--all-variants", help="Validate every declared vehicle variant slice."),
    ] = False,
) -> None:
    """Run Stage 1-2 parsing, schema validation, reference resolution, and uniqueness checks."""
    graphs = _resolve_graphs(path, variant=variant, all_variants=all_variants)
    for vid, graph in graphs:
        tag = f" \\[{vid}]" if vid else ""
        console.print(
            f"[bold green]OK{tag}[/bold green] {graph.config.project_name}: "
            f"{len(graph.requirements)} reqs, {len(graph.components)} components, "
            f"{len(graph.chains)} chains, {len(graph.signals)} signals, "
            f"{len(graph.frames)} frames, {len(graph.ecus)} ECUs, {len(graph.buses)} buses."
        )


@app.command()
def drc(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Run DRC on a specific 100% vehicle variant slice."),
    ] = None,
    all_variants: Annotated[
        bool,
        typer.Option("--all-variants", help="Run DRC across every declared vehicle variant."),
    ] = False,
    strict: Annotated[
        bool,
        typer.Option(
            "--strict/--no-strict",
            help="Exit non-zero on any DRC ERROR (default --strict).",
        ),
    ] = True,
    fail_on_warning: Annotated[
        bool,
        typer.Option("--fail-on-warning", help="Also exit non-zero on DRC WARNING findings."),
    ] = False,
) -> None:
    """Run Stage 1-3 automotive Design Rule Checks (DRC)."""
    graphs = _resolve_graphs(
        path, variant=variant, all_variants=all_variants, use_default_variant=True
    )
    _run_drc_on_graphs(graphs, strict=strict, fail_on_warning=fail_on_warning)


@app.command("export")
def export_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    fmt: Annotated[
        ExportFormat,
        typer.Option("--format", "-f", help="Export format."),
    ] = "dbc",
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    all_variants: Annotated[
        bool,
        typer.Option("--all-variants", help="Export across every declared vehicle variant."),
    ] = False,
    autosar_version: Annotated[
        AutosarVersion,
        typer.Option("--autosar-version", help="AUTOSAR schema release for ARXML export."),
    ] = "r22-11",
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for compiled artifacts."),
    ] = Path("dist/export"),
) -> None:
    """Compile validated Arction architecture into deterministic exchange formats."""
    graphs = _resolve_graphs(
        path, variant=variant, all_variants=all_variants, use_default_variant=True
    )
    _run_drc_on_graphs(graphs, strict=True, fail_on_warning=False)

    try:
        for vid, graph in graphs:
            target_dir = (out / vid) if (all_variants and vid is not None) else out
            if fmt == "dbc":
                written_dbc = export_dbc(graph, target_dir)
                if written_dbc:
                    for p in written_dbc:
                        console.print(f"[green]Wrote[/green] {p}")
                else:
                    console.print("[yellow]No CAN/CAN-FD buses declared; no DBC written.[/yellow]")
            elif fmt == "ldf":
                written_ldf = export_ldf(graph, target_dir)
                if written_ldf:
                    for p in written_ldf:
                        console.print(f"[green]Wrote[/green] {p}")
                else:
                    console.print("[yellow]No LIN buses declared; no LDF written.[/yellow]")
            elif fmt == "icd":
                scope = f"Vehicle Variant `{vid}`" if vid else "Full Architecture"
                written_icd = export_icd(graph, target_dir / "icd.md", scope_label=scope)
                console.print(f"[green]Wrote[/green] {written_icd}")
            elif fmt == "icd-html":
                scope = f"Vehicle Variant `{vid}`" if vid else "Full Architecture"
                written_html = export_icd_html(graph, target_dir / "icd.html", scope_label=scope)
                console.print(f"[green]Wrote[/green] {written_html}")
            elif fmt == "arxml":
                for p in export_arxml(graph, target_dir, autosar_version=autosar_version):
                    console.print(f"[green]Wrote[/green] {p}")
            elif fmt == "c-headers":
                for p in export_c_headers(graph, target_dir):
                    console.print(f"[green]Wrote[/green] {p}")
            elif fmt == "wireshark":
                written_lua = export_wireshark(graph, target_dir)
                if written_lua:
                    for p in written_lua:
                        console.print(f"[green]Wrote[/green] {p}")
                else:
                    console.print(
                        "[yellow]No SOME/IP services declared; no Lua dissector written.[/yellow]"
                    )
            elif fmt == "graph-json":
                written_json = export_graph_json(graph, target_dir / "graph.json", variant=vid)
                console.print(f"[green]Wrote[/green] {written_json}")
            elif fmt == "sysmlv2":
                for p in export_sysmlv2(graph, target_dir, variant=vid):
                    console.print(f"[green]Wrote[/green] {p}")
            elif fmt == "harness":
                written_hrn, hrn_warns = export_harness(graph, target_dir)
                for p in written_hrn:
                    console.print(f"[green]Wrote[/green] {p}")
                for w in hrn_warns:
                    console.print(f"[yellow]WARN:[/yellow] {rich_escape(w)}")
    except OSError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc


@app.command()
def diagram(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    fmt: Annotated[
        Literal["mermaid", "d2"],
        typer.Option("--format", "-f", help="Diagram output format."),
    ] = "mermaid",
    view: Annotated[
        Literal["topology", "functional", "behavior", "all"],
        typer.Option("--view", "-v", help="Architectural viewpoint to render."),
    ] = "all",
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    all_variants: Annotated[
        bool,
        typer.Option("--all-variants", help="Generate diagrams for every declared variant."),
    ] = False,
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for generated diagrams."),
    ] = Path("dist/diagrams"),
) -> None:
    """Generate deterministic read-only architectural diagrams (Mermaid or D2)."""
    graphs = _resolve_graphs(
        path, variant=variant, all_variants=all_variants, use_default_variant=True
    )
    selected: tuple[DiagramView, ...] = (
        ("topology", "functional", "behavior") if view == "all" else (view,)
    )
    try:
        for vid, graph in graphs:
            target_dir = (out / vid) if (all_variants and vid is not None) else out
            written = (
                export_mermaid(graph, target_dir, views=selected)
                if fmt == "mermaid"
                else export_d2(graph, target_dir, views=selected)
            )
            for p in written:
                console.print(f"[green]Wrote[/green] {p}")
    except OSError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc


@app.command()
def build(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Build a specific vehicle variant bundle."),
    ] = None,
    all_variants: Annotated[
        bool,
        typer.Option("--all-variants", help="Build bundles for all declared vehicle variants."),
    ] = False,
    autosar_version: Annotated[
        AutosarVersion,
        typer.Option("--autosar-version", help="AUTOSAR schema release for ARXML export."),
    ] = "r22-11",
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for release bundles."),
    ] = Path("dist"),
) -> None:
    """Compile SHA-256 checksummed bundles (DBC, LDF, ARXML, C99, Lua, ICD, Diagrams, JSON)."""
    graphs = _resolve_graphs(
        path, variant=variant, all_variants=all_variants, use_default_variant=True
    )
    _run_drc_on_graphs(graphs, strict=True, fail_on_warning=False)

    try:
        for vid, graph in graphs:
            target = out / vid if vid else out
            build_variant_bundle(
                graph, target, variant_id=vid, autosar_version=autosar_version
            )
            console.print(f"[bold green]Built bundle[/bold green] {target} (manifest.sha256)")
    except OSError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc


@app.command("slice")
def slice_cmd(
    ecu: Annotated[
        str,
        typer.Option("--ecu", help="Target ECU symbolic ID (e.g. ecu:zonal_front)."),
    ],
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target 100% vehicle variant slice."),
    ] = None,
    autosar_version: Annotated[
        AutosarVersion,
        typer.Option("--autosar-version", help="AUTOSAR schema release for ARXML export."),
    ] = "r22-11",
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for Tier-1 supplier package."),
    ] = Path("dist/slice"),
) -> None:
    """Generate an isolated Tier-1 bundle (DBC, LDF, ARXML, C99, Lua, ICD, manifest.sha256)."""
    graphs = _resolve_graphs(path, variant=variant, use_default_variant=True)
    _run_drc_on_graphs(graphs, strict=True, fail_on_warning=False)
    vid, graph = graphs[0]
    try:
        build_ecu_slice_bundle(
            graph, ecu, out, variant_id=vid, autosar_version=autosar_version
        )
    except (ValueError, RuntimeError, OSError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc
    console.print(f"[bold green]Sliced Tier-1 bundle[/bold green] {ecu} -> {out}")


@app.command()
def diff(
    base: Annotated[str, typer.Argument(help="Base Git ref or local architecture directory.")],
    head: Annotated[str, typer.Argument(help="Head Git ref or local architecture directory.")],
    repo: Annotated[
        Path | None,
        typer.Option("--repo", help="Architecture repo path when diffing Git refs."),
    ] = None,
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Restrict diff to a single vehicle variant."),
    ] = None,
    fmt: Annotated[
        Literal["markdown", "json"],
        typer.Option("--format", "-f", help="Report output format."),
    ] = "markdown",
    include_drc: Annotated[
        bool,
        typer.Option("--include-drc", help="Include head DRC findings table in the diff report."),
    ] = False,
    fail_on_breaking: Annotated[
        bool,
        typer.Option(
            "--fail-on-breaking",
            help="Exit non-zero if breaking interface changes are detected.",
        ),
    ] = False,
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Write report to file instead of stdout."),
    ] = None,
) -> None:
    """Semantically diff two Git commits/refs or architecture directories."""
    try:
        report = diff_architectures(
            base, head, repo_dir=repo, variant=variant, include_drc=include_drc
        )
    except (RuntimeError, ValueError, OSError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    rendered = (
        report.model_dump_json(indent=2) + "\n"
        if fmt == "json"
        else render_diff_markdown(report)
    )
    if out is not None:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(rendered, encoding="utf-8")
        console.print(f"[green]Wrote[/green] {out}")
    else:
        typer.echo(rendered, nl=False)

    if fail_on_breaking and report.has_breaking_changes:
        raise typer.Exit(code=1)


@import_app.command("dbc")
def import_dbc_cmd(
    dbc_file: Annotated[Path, typer.Argument(help="Path to legacy .dbc file.")],
    bus: Annotated[str, typer.Option("--bus", help="Target Arction bus ID (e.g. bus:body_can).")],
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for scaffolded Arction YAML."),
    ] = Path("imported_arch"),
    bitrate_kbps: Annotated[
        int,
        typer.Option("--bitrate-kbps", help="Nominal bus bitrate in kbps."),
    ] = 500,
) -> None:
    """Import a legacy DBC file into modular Arction YAML files."""
    try:
        report = import_dbc(dbc_file, bus, out, bitrate_kbps=bitrate_kbps)
    except (ValueError, OSError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {exc}")
        raise typer.Exit(code=1) from exc

    console.print(
        f"[bold green]Imported[/bold green] {dbc_file.name} -> {out} "
        f"({report.ecu_count} ECUs, {report.frame_count} frames, {report.signal_count} signals)"
    )
    for w in report.warnings:
        console.print(f"[yellow]WARN:[/yellow] {w}")


@import_app.command("arxml")
def import_arxml_cmd(
    arxml_file: Annotated[Path, typer.Argument(help="Path to AUTOSAR .arxml file.")],
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for scaffolded Arction YAML."),
    ] = Path("imported_arch"),
) -> None:
    """Import an AUTOSAR 3.x/4.x ARXML file into modular Arction YAML files."""
    try:
        report = import_arxml(arxml_file, out)
    except (ValueError, OSError, etree.XMLSyntaxError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {exc}")
        raise typer.Exit(code=1) from exc

    console.print(
        f"[bold green]Imported[/bold green] {arxml_file.name} -> {out} "
        f"({report.bus_count} buses, {report.ecu_count} ECUs, {report.frame_count} frames, "
        f"{report.signal_count} signals, {report.service_count} services, "
        f"{report.component_count} components)"
    )
    for w in report.warnings:
        console.print(f"[yellow]WARN:[/yellow] {w}")


@app.command("portal-data")
def portal_data_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for Web Explorer JSON portal data."),
    ] = Path("src/web-explorer/public/data"),
    max_tags: Annotated[
        int,
        typer.Option("--max-tags", min=0, help="Maximum recent v* Git release tags to export."),
    ] = 5,
    include_scale: Annotated[
        bool,
        typer.Option(
            "--include-scale/--no-include-scale",
            help="Include synthetic 52-ECU / 1,050+ signal benchmark dataset.",
        ),
    ] = False,
) -> None:
    """Export normalized Graph JSON v2.0 datasets and manifest.json for the Web Explorer."""
    graphs = _resolve_graphs(path, all_variants=True)
    _run_drc_on_graphs(graphs, strict=True, fail_on_warning=False)
    try:
        export_portal_data(path, out, max_tags=max_tags, include_scale=include_scale)
    except (ValueError, OSError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    console.print(f"[bold green]Exported portal data[/bold green] {out / 'manifest.json'}")


@app.command()
def schema(
    out_dir: Annotated[
        Path,
        typer.Option("--out-dir", "-o", help="Directory to write per-layer JSON Schema files."),
    ] = Path("schema"),
) -> None:
    """Export per-layer JSON Schema files for IDE YAML autocomplete and validation."""
    try:
        written = export_json_schemas(out_dir)
    except OSError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc
    for p in written:
        console.print(f"[green]Wrote[/green] {p}")


if __name__ == "__main__":
    app()
