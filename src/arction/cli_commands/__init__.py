"""Phase 3 CLI sub-apps (`analyze`, `safety`, `sysml`, `alm`, `trace`) and shared helpers."""

from __future__ import annotations

from pathlib import Path

import typer
from rich.console import Console
from rich.markup import escape as rich_escape
from rich.table import Table

from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import Diagnostic, LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.drc import Severity, create_default_engine

console = Console()
err_console = Console(stderr=True)


def print_diagnostics(diagnostics: list[Diagnostic], title: str = "Validation Errors") -> None:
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


def resolve_graphs(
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

    will_slice = (all_variants and bool(loaded.variants)) or effective_variant is not None
    full_graph, base_diags = build_graph(loaded, enforce_slot_uniqueness=not will_slice)
    if base_diags:
        print_diagnostics(base_diags)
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
                print_diagnostics(diags, title=f"Validation Errors (variant: {vid})")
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
            print_diagnostics(diags, title=f"Validation Errors (variant: {effective_variant})")
            raise typer.Exit(code=1)
        return [(effective_variant, g)]

    return [(None, full_graph)]


def run_drc_on_graphs(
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
