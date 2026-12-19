"""Arction Typer CLI."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal

import typer
from lxml import etree
from rich.markup import escape as rich_escape

from arction.cli_commands import (
    console,
    err_console,
)
from arction.cli_commands import (
    print_diagnostics as _print_diagnostics,
)
from arction.cli_commands import (
    resolve_graphs as _resolve_graphs,
)
from arction.cli_commands import (
    run_drc_on_graphs as _run_drc_on_graphs,
)
from arction.cli_commands.alm import alm_app
from arction.cli_commands.alternatives import alternative_app, compare_alternatives_cmd
from arction.cli_commands.analyze import analyze_app
from arction.cli_commands.ci import batch_cmd, ci_validate_cmd, optimize_cmd, pr_summary_cmd
from arction.cli_commands.init import init_cmd
from arction.cli_commands.migration import migrate_cmd
from arction.cli_commands.safety import safety_app
from arction.cli_commands.sysml import sysml_app
from arction.cli_commands.trace import trace_cmd
from arction.cli_commands.variants import check_variant_consistency, variants_app
from arction.core.baseline_diff import compare_baselines, render_baseline_diff_markdown
from arction.core.diff import diff_architectures, render_diff_markdown
from arction.core.loader import export_json_schemas, is_native_architecture_schema
from arction.core.readiness import assess_architecture, require_release_ready
from arction.core.resource_reports import build_resource_report
from arction.drc import create_default_engine
from arction.exporters.arxml import build_arxml_export_report, export_arxml
from arction.exporters.bundle import build_ecu_slice_bundle, build_variant_bundle
from arction.exporters.c_headers import export_c_headers
from arction.exporters.dbc import build_dbc_export_report, export_dbc
from arction.exporters.diagram import (
    DiagramView,
    export_d2,
    export_mermaid,
    render_diff_subgraph_d2,
)
from arction.exporters.graph_json import export_graph_json, export_portal_data
from arction.exporters.harness import export_harness
from arction.exporters.icd import export_icd, export_icd_html
from arction.exporters.ldf import LinVersion, build_ldf_export_report, export_ldf
from arction.exporters.sysmlv2 import export_sysmlv2
from arction.exporters.wireshark import export_wireshark
from arction.importers.arxml_importer import import_arxml
from arction.importers.dbc_importer import import_dbc
from arction.importers.ldf_importer import import_ldf
from arction.importers.reqif_exchange import (
    export_reqif_xml,
    import_reqif_into_project,
)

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
    "reqif",
]

app = typer.Typer(
    name="arction",
    help="Arction — Automotive E/E Architecture as Code (AaC) compiler and validator.",
    no_args_is_help=True,
)
import_app = typer.Typer(
    name="import",
    help="Import automotive databases (DBC, LDF, ARXML) into Arction YAML modules.",
    no_args_is_help=True,
)
app.add_typer(import_app, name="import")
app.add_typer(analyze_app, name="analyze")
app.add_typer(safety_app, name="safety")
app.add_typer(sysml_app, name="sysml")
app.add_typer(alm_app, name="alm")
app.add_typer(variants_app, name="variants")
app.add_typer(alternative_app, name="alternative")
app.command("compare-alternatives")(compare_alternatives_cmd)
app.command("trace")(trace_cmd)
app.command("init")(init_cmd)
app.command("migrate")(migrate_cmd)
app.command("ci-validate")(ci_validate_cmd)
app.command("pr-summary")(pr_summary_cmd)
app.command("batch")(batch_cmd)
app.command("optimize")(optimize_cmd)

# Re-export shared helpers for backwards compatibility with callers/tests
_ = _print_diagnostics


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
        typer.Option(
            "--all-variants",
            help="Validate every declared vehicle variant slice, including feature "
            "constraints and trim consistency (DRC-VAR-001).",
        ),
    ] = False,
) -> None:
    """Run Stage 1-2 parsing, schema validation, reference resolution, and uniqueness checks."""
    graphs = _resolve_graphs(path, variant=variant, all_variants=all_variants)
    if all_variants and check_variant_consistency(graphs):
        raise typer.Exit(code=1)
    for vid, graph in graphs:
        tag = f" \\[{rich_escape(vid)}]" if vid else ""
        console.print(
            f"[bold green]OK{tag}[/bold green] {rich_escape(graph.config.project_name)}: "
            f"{len(graph.requirements)} reqs, {len(graph.components)} components, "
            f"{len(graph.chains)} chains, {len(graph.signals)} signals, "
            f"{len(graph.frames)} frames, {len(graph.ecus)} ECUs, {len(graph.buses)} buses."
        )
        if is_native_architecture_schema(graph.config.schema_version):
            console.print(
                "Schema and references checked. See architecture-report for release readiness."
            )


@app.command("architecture-report")
def architecture_report(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    variant: Annotated[str | None, typer.Option("--variant")] = None,
    all_variants: Annotated[bool, typer.Option("--all-variants")] = False,
) -> None:
    """Print validation coverage, architectural resources, and release blockers as JSON."""
    graphs = _resolve_graphs(
        path, variant=variant, all_variants=all_variants, use_default_variant=True
    )
    reports = []
    for vid, graph in graphs:
        findings = create_default_engine(graph.config).run(graph)
        resources = build_resource_report(graph)
        readiness = assess_architecture(
            graph,
            vid or "",
            findings=tuple(f.rule_id for f in findings if f.severity.value == "ERROR"),
            warning_count=sum(1 for f in findings if f.severity.value == "WARNING"),
            resources=resources,
        )
        reports.append({
            "variant": vid,
            "maturity_stage": readiness.maturity_stage,
            "policy_version": readiness.policy_version,
            "coverage": [item.as_record() for item in readiness.coverage],
            "network_analysis": readiness.network_report(),
            "release_blockers": [item.as_record() for item in readiness.blockers],
            "waived_blockers": [item.as_record() for item in readiness.waived_blockers],
            "active_waivers": list(readiness.active_waivers),
            "waiver_diagnostics": list(readiness.waiver_diagnostics),
            "health_summary": (
                readiness.health_summary.as_record()
                if readiness.health_summary is not None
                else None
            ),
            "resources": resources,
        })
    typer.echo(json.dumps(reports, indent=2, sort_keys=True))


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
    lin_version: Annotated[
        LinVersion,
        typer.Option("--lin-version", help="LIN protocol version (2.1 or 2.2) for LDF export."),
    ] = "2.1",
    report_json: Annotated[
        Path | None,
        typer.Option(
            "--report-json",
            help="Optional path to write loss-aware ExchangeReport JSON (dbc/ldf/arxml).",
        ),
    ] = None,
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

    exchange_reports: list[dict[str, object]] = []
    try:
        for vid, graph in graphs:
            target_dir = (out / vid) if (all_variants and vid is not None) else out
            if fmt == "dbc":
                written_dbc = export_dbc(graph, target_dir)
                exchange_reports.append(
                    build_dbc_export_report(graph, written_files=written_dbc).to_dict()
                )
                if written_dbc:
                    for p in written_dbc:
                        console.print(f"[green]Wrote[/green] {p}")
                else:
                    console.print("[yellow]No CAN/CAN-FD buses declared; no DBC written.[/yellow]")
            elif fmt == "ldf":
                written_ldf = export_ldf(graph, target_dir, lin_version=lin_version)
                exchange_reports.append(
                    build_ldf_export_report(
                        graph, lin_version=lin_version, written_files=written_ldf
                    ).to_dict()
                )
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
                written_arxml = export_arxml(
                    graph, target_dir, autosar_version=autosar_version
                )
                exchange_reports.append(
                    build_arxml_export_report(
                        graph, autosar_version=autosar_version, written_files=written_arxml
                    ).to_dict()
                )
                for p in written_arxml:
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
            elif fmt == "reqif":
                target_dir.mkdir(parents=True, exist_ok=True)
                reqif_res = export_reqif_xml(
                    graph.sorted_values(graph.requirements),
                    project_name=graph.config.project_name,
                    out_path=target_dir / "requirements.reqif",
                )
                exchange_reports.append(reqif_res.exchange.to_dict())
                if reqif_res.output_path is not None:
                    console.print(f"[green]Wrote[/green] {reqif_res.output_path}")
        if fmt == "graph-json" and all_variants and graphs:
            proj_name = graphs[0][1].config.project_name
            variant_entries = [
                {
                    "id": vid or "default",
                    "path": f"{vid}/graph.json" if vid is not None else "graph.json",
                }
                for vid, _g in graphs
            ]
            manifest = {
                "schema_version": "2.1",
                "project_name": proj_name,
                "variants": variant_entries,
            }
            manifest_path = out / "manifest.json"
            manifest_path.parent.mkdir(parents=True, exist_ok=True)
            manifest_path.write_text(
                json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
            )
            console.print(f"[green]Wrote[/green] {manifest_path}")
        if report_json is not None and exchange_reports:
            report_json.parent.mkdir(parents=True, exist_ok=True)
            payload: object = (
                exchange_reports[0] if len(exchange_reports) == 1 else exchange_reports
            )
            report_json.write_text(
                json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8"
            )
            console.print(f"[green]Wrote[/green] {report_json}")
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
    diff_base: Annotated[
        str | None,
        typer.Option("--diff-base", help="Base Git ref or directory for subgraph diff diagram."),
    ] = None,
    diff_head: Annotated[
        str | None,
        typer.Option("--diff-head", help="Head Git ref or directory for subgraph diff diagram."),
    ] = None,
) -> None:
    """Generate deterministic read-only architectural diagrams (Mermaid or D2)."""
    if diff_base is not None or diff_head is not None:
        if not diff_base or not diff_head:
            err_console.print(
                "[bold red]Error:[/bold red] Both --diff-base and --diff-head must be provided."
            )
            raise typer.Exit(code=2)
        try:
            report = diff_architectures(
                diff_base, diff_head, repo_dir=path, variant=variant, include_drc=False
            )
            out.mkdir(parents=True, exist_ok=True)
            if fmt == "mermaid":
                target = out / "diff_subgraph.mmd"
                target.write_text(report.diff_subgraph_mermaid, encoding="utf-8")
            else:
                # Re-materialize head/base graphs for D2 diff subgraph rendering
                from arction.core.diff import _materialize_ref_or_path
                from arction.core.graph import build_graph as _bg
                from arction.core.loader import load_project as _lp
                from arction.core.slicer import slice_project_variant as _spv

                with (
                    _materialize_ref_or_path(diff_base, repo_dir=path) as b_dir,
                    _materialize_ref_or_path(diff_head, repo_dir=path) as h_dir,
                ):
                    b_loaded = _lp(b_dir)
                    h_loaded = _lp(h_dir)
                    if variant:
                        if any(v.id == variant for v in b_loaded.variants):
                            b_loaded = _spv(b_loaded, variant)
                        if any(v.id == variant for v in h_loaded.variants):
                            h_loaded = _spv(h_loaded, variant)
                    b_g, _ = _bg(b_loaded, enforce_slot_uniqueness=False)
                    h_g, _ = _bg(h_loaded, enforce_slot_uniqueness=False)
                d2_text = render_diff_subgraph_d2(
                    h_g,
                    added_ids=set(report.added_entities),
                    modified_ids=set(report.modified_entities),
                    removed_ids=set(report.removed_entities),
                    base_graph=b_g,
                    hops=2,
                )
                target = out / "diff_subgraph.d2"
                target.write_text(d2_text, encoding="utf-8")
            console.print(f"[green]Wrote[/green] {target}")
        except (ValueError, RuntimeError, OSError) as exc:
            err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
            raise typer.Exit(code=1) from exc
        return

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
            require_release_ready(graph, vid or "")
        for vid, graph in graphs:
            target = out / vid if vid else out
            build_variant_bundle(
                graph, target, variant_id=vid, autosar_version=autosar_version
            )
            console.print(f"[bold green]Built bundle[/bold green] {target} (manifest.sha256)")
    except (OSError, ValueError) as exc:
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
    report_json: Annotated[
        Path | None,
        typer.Option("--report-json", help="Optional path to write loss-aware ExchangeReport."),
    ] = None,
) -> None:
    """Import a legacy DBC file into modular Arction YAML files."""
    try:
        report = import_dbc(dbc_file, bus, out, bitrate_kbps=bitrate_kbps)
    except (ValueError, OSError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    if report_json is not None:
        report_json.parent.mkdir(parents=True, exist_ok=True)
        report_json.write_text(
            json.dumps(report.exchange.to_dict(), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        console.print(f"[green]Wrote[/green] {report_json}")
    console.print(
        f"[bold green]Imported[/bold green] {rich_escape(dbc_file.name)} -> "
        f"{rich_escape(str(out))} "
        f"({report.ecu_count} ECUs, {report.frame_count} frames, {report.signal_count} signals)"
    )
    for w in report.warnings:
        console.print(f"[yellow]WARN:[/yellow] {rich_escape(w)}")


@import_app.command("ldf")
def import_ldf_cmd(
    ldf_file: Annotated[Path, typer.Argument(help="Path to LIN 2.1/2.2 .ldf file.")],
    bus: Annotated[str, typer.Option("--bus", help="Target Arction LIN bus ID (e.g. bus:lin_1).")],
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for scaffolded Arction YAML."),
    ] = Path("imported_arch"),
    report_json: Annotated[
        Path | None,
        typer.Option("--report-json", help="Optional path to write loss-aware ExchangeReport."),
    ] = None,
) -> None:
    """Import a LIN 2.1/2.2 LDF file into modular Arction Schema 1.3 YAML files."""
    try:
        report = import_ldf(ldf_file, bus, out)
    except (ValueError, OSError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    if report_json is not None:
        report_json.parent.mkdir(parents=True, exist_ok=True)
        report_json.write_text(
            json.dumps(report.exchange.to_dict(), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        console.print(f"[green]Wrote[/green] {report_json}")
    console.print(
        f"[bold green]Imported[/bold green] {rich_escape(ldf_file.name)} (LDF "
        f"{report.protocol_version}, {report.bitrate_bps} bit/s) -> {rich_escape(str(out))} "
        f"({report.ecu_count} ECUs, {report.frame_count} frames, {report.signal_count} signals, "
        f"{report.schedule_table_count} schedule table(s))"
    )
    for w in report.warnings:
        console.print(f"[yellow]WARN:[/yellow] {rich_escape(w)}")


@import_app.command("arxml")
def import_arxml_cmd(
    arxml_file: Annotated[Path, typer.Argument(help="Path to AUTOSAR .arxml file.")],
    out: Annotated[
        Path,
        typer.Option("--out", "-o", help="Output directory for scaffolded Arction YAML."),
    ] = Path("imported_arch"),
    report_json: Annotated[
        Path | None,
        typer.Option("--report-json", help="Optional path to write loss-aware ExchangeReport."),
    ] = None,
) -> None:
    """Import an AUTOSAR 3.x/4.x ARXML file into modular Arction YAML files."""
    try:
        report = import_arxml(arxml_file, out)
    except (ValueError, OSError, etree.XMLSyntaxError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    if report_json is not None:
        report_json.parent.mkdir(parents=True, exist_ok=True)
        report_json.write_text(
            json.dumps(report.exchange.to_dict(), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        console.print(f"[green]Wrote[/green] {report_json}")

    console.print(
        f"[bold green]Imported[/bold green] {rich_escape(arxml_file.name)} -> "
        f"{rich_escape(str(out))} "
        f"({report.bus_count} buses, {report.ecu_count} ECUs, {report.frame_count} frames, "
        f"{report.signal_count} signals, {report.service_count} services, "
        f"{report.component_count} components)"
    )
    for w in report.warnings:
        console.print(f"[yellow]WARN:[/yellow] {rich_escape(w)}")


@import_app.command("reqif")
def import_reqif_cmd(
    reqif_file: Annotated[Path, typer.Argument(help="Path to OMG ReqIF 1.2 .reqif file.")],
    project: Annotated[
        Path,
        typer.Argument(help="Path to the target Arction project repository."),
    ] = Path("."),
    apply: Annotated[
        bool,
        typer.Option("--apply", help="Apply the previewed ReqIF synchronization in place."),
    ] = False,
    report_json: Annotated[
        Path | None,
        typer.Option(
            "--report-json", help="Optional path to write ReqIF preview & ExchangeReport."
        ),
    ] = None,
) -> None:
    """Import or synchronize an OMG ReqIF 1.2 file into an Arction project (COL03)."""
    try:
        plan = import_reqif_into_project(reqif_file, project, apply=apply)
    except (ValueError, OSError, etree.XMLSyntaxError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    payload = plan.to_preview_dict()
    if report_json is not None:
        report_json.parent.mkdir(parents=True, exist_ok=True)
        report_json.write_text(
            json.dumps(payload, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        console.print(f"[green]Wrote[/green] {report_json}")

    mode = "Applied" if apply else "Previewed"
    console.print(
        f"[bold green]{mode}[/bold green] ReqIF {rich_escape(reqif_file.name)}: "
        f"+{len(plan.added)} added, ~{len(plan.updated)} updated, "
        f"={len(plan.unchanged)} unchanged, "
        f"!{len(plan.externally_deleted)} externally deleted (retained)"
    )
    for w in plan.exchange.warnings:
        console.print(f"[yellow]WARN:[/yellow] {rich_escape(w)}")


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
    extra: Annotated[
        list[Path] | None,
        typer.Option(
            "--extra",
            help="Additional Arction project directories to bundle into the static portal.",
        ),
    ] = None,
) -> None:
    """Export normalized Graph JSON v2.1 datasets and manifest.json for the Web Explorer."""
    graphs = _resolve_graphs(path, all_variants=True)
    _run_drc_on_graphs(graphs, strict=True, fail_on_warning=False)
    for extra_path in extra or []:
        extra_graphs = _resolve_graphs(extra_path, all_variants=True)
        _run_drc_on_graphs(extra_graphs, strict=True, fail_on_warning=False)
    try:
        export_portal_data(
            path,
            out,
            max_tags=max_tags,
            include_scale=include_scale,
            extra_projects=extra,
        )
    except (ValueError, OSError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc

    console.print(f"[bold green]Exported portal data[/bold green] {out / 'manifest.json'}")


@app.command("compare-baselines")
def compare_baselines_cmd(
    baseline_a: Annotated[Path, typer.Argument(help="Path to baseline A release directory.")],
    baseline_b: Annotated[Path, typer.Argument(help="Path to baseline B release directory.")],
    variant: Annotated[str | None, typer.Option("--variant", help="Variant subdirectory.")] = None,
    as_json: Annotated[bool, typer.Option("--json", help="Emit JSON instead of Markdown.")] = False,
    out: Annotated[Path | None, typer.Option("--out", help="Write report to file.")] = None,
) -> None:
    """Compare two immutable release baseline directories by stable entity IDs (VAL05)."""
    try:
        diff_obj = compare_baselines(baseline_a, baseline_b, variant=variant)
    except (OSError, ValueError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc
    output = (
        json.dumps(diff_obj, indent=2, sort_keys=True) + "\n"
        if as_json
        else render_baseline_diff_markdown(diff_obj)
    )
    if out is not None:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(output, encoding="utf-8")
        console.print(f"[green]Wrote[/green] {out}")
    else:
        typer.echo(output, nl=False)


@app.command()
def schema(
    out_dir: Annotated[
        Path,
        typer.Option("--out-dir", "-o", help="Directory to write per-layer JSON Schema files."),
    ] = Path("schema"),
    legacy: Annotated[bool, typer.Option("--legacy", help="Export legacy wiring fields.")] = False,
) -> None:
    """Export per-layer JSON Schema files for IDE YAML autocomplete and validation."""
    try:
        written = export_json_schemas(out_dir, native=not legacy)
    except OSError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc
    for p in written:
        console.print(f"[green]Wrote[/green] {p}")


if __name__ == "__main__":
    app()
