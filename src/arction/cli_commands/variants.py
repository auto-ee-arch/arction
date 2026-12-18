"""`arction variants` subcommands: batch validation and comparison (ADR 0043, ARC06)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any, Literal

import typer
from rich.markup import escape as rich_escape
from rich.table import Table

from arction.analysis.variant_consistency import (
    compare_variants,
    render_compare_markdown,
    render_validate_all_markdown,
    validate_all_variants,
    validation_statuses,
)
from arction.cli_commands import console, err_console
from arction.core.graph import ArchitectureGraph
from arction.core.loader import load_project
from arction.drc.base import Severity
from arction.drc.variants import VariantConsistencyRule

OutputFormat = Literal["json", "markdown"]

variants_app = typer.Typer(
    name="variants",
    help="Validate every vehicle variant independently and compare variant slices.",
    no_args_is_help=True,
)


def _emit(text: str, out: Path | None) -> None:
    if out is None:
        typer.echo(text, nl=False)
        return
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    console.print(f"[green]Wrote[/green] {rich_escape(str(out))}")


def _render_json(payload: dict[str, Any]) -> str:
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


@variants_app.command("validate-all")
def validate_all_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    fmt: Annotated[
        OutputFormat,
        typer.Option("--format", "-f", help="Report format."),
    ] = "markdown",
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Write the report to a file instead of stdout."),
    ] = None,
    fail_on_warning: Annotated[
        bool,
        typer.Option("--fail-on-warning", help="Also exit non-zero when a variant has warnings."),
    ] = False,
) -> None:
    """Validate every declared variant: features, constraints, trims and DRC findings."""
    summary = validate_all_variants(path)
    _emit(
        _render_json(summary) if fmt == "json" else render_validate_all_markdown(summary),
        out,
    )
    if summary["status"] in {"error", "blocked"} or (
        fail_on_warning and summary["status"] == "warning"
    ):
        raise typer.Exit(code=1)


@variants_app.command("compare")
def compare_cmd(
    base: Annotated[str, typer.Argument(help="Base variant ID.")],
    target: Annotated[str, typer.Argument(help="Target variant ID.")],
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    fmt: Annotated[
        OutputFormat,
        typer.Option("--format", "-f", help="Report format."),
    ] = "markdown",
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Write the report to a file instead of stdout."),
    ] = None,
) -> None:
    """Compare two variant slices and report their validation status."""
    loaded = load_project(path)
    if loaded.errors:
        err_console.print(
            f"[bold red]Error:[/bold red] {rich_escape(loaded.errors[0].format())}"
        )
        raise typer.Exit(code=1)
    try:
        result = compare_variants(
            loaded, base, target, statuses=validation_statuses(validate_all_variants(path))
        )
    except ValueError as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=1) from exc
    _emit(_render_json(result) if fmt == "json" else render_compare_markdown(result), out)
    statuses = result.get("validation", {})
    if any(st.get("status") in {"error", "blocked"} for st in statuses.values()):
        raise typer.Exit(code=1)


def check_variant_consistency(graphs: list[tuple[str | None, ArchitectureGraph]]) -> bool:
    """Print DRC-VAR-001 results for each variant slice; return True when errors exist."""
    rule = VariantConsistencyRule()
    has_error = False
    for vid, graph in graphs:
        findings = rule.check(graph)
        if not findings:
            continue
        table = Table(title=f"Variant Consistency ({vid})" if vid else "Variant Consistency")
        table.add_column("Severity")
        table.add_column("Location", style="cyan")
        table.add_column("Message")
        for f in findings:
            if f.severity == Severity.ERROR:
                has_error = True
            table.add_row(
                f.severity.value,
                rich_escape(f.location.format() if f.location else "-"),
                rich_escape(f.message),
            )
        err_console.print(table)
    return has_error
