"""CLI commands for headless CI validation, GitHub PR review packs, and atomic batch ops."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated

import typer
from rich.console import Console
from rich.markup import escape as rich_escape

from arction.analysis.optimizer import (
    ALL_OBJECTIVES,
    OptimizationConstraints,
    OptimizationObjective,
    adopt_optimization_candidate,
    optimize_architecture,
)
from arction.core.ci_validate import (
    EXIT_INPUT_ERROR,
    EXIT_INTERNAL_ERROR,
    EXIT_VALIDATION_FAILED,
    CiFormat,
    run_ci_validate,
    write_ci_outputs,
)
from arction.core.pr_summary import build_pr_summary
from arction.sdk.exceptions import (
    ArctionSdkError,
    BatchRollbackError,
    ReadOnlyBaselineError,
    StaleRevisionError,
)
from arction.sdk.workspace import ArctionWorkspace

console = Console()
err_console = Console(stderr=True)


def ci_validate_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    policy: Annotated[
        str | None,
        typer.Option(
            "--policy",
            help=(
                "Override maturity release policy stage "
                "(concept|architecture|detailed_design|safety_review|production_baseline)."
            ),
        ),
    ] = None,
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Validate only a specific vehicle variant slice."),
    ] = None,
    all_variants: Annotated[
        bool,
        typer.Option("--all-variants", help="Validate every declared variant independently."),
    ] = False,
    baseline: Annotated[
        Path | None,
        typer.Option("--baseline", help="Optional baseline directory for semantic diff summary."),
    ] = None,
    fmt: Annotated[
        CiFormat,
        typer.Option("--format", "-f", help="Output format: json, sarif, or markdown."),
    ] = "json",
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Optional directory to write CI report artifacts."),
    ] = None,
    redact_paths: Annotated[
        bool,
        typer.Option(
            "--redact-paths/--no-redact-paths",
            help="Relativize/redact local host paths from logs and artifacts (default: enabled).",
        ),
    ] = True,
) -> None:
    """Run headless CI validation sharing Desktop Studio's exact DRC and maturity engine (COL05)."""
    result = run_ci_validate(
        path,
        policy=policy,
        variant=variant,
        all_variants=all_variants,
        baseline=baseline,
        redact_paths=redact_paths,
    )
    text, written = write_ci_outputs(result, fmt=fmt, out_dir=out)
    if written is not None:
        if redact_paths:
            try:
                display_path = written.resolve().relative_to(path.resolve()).as_posix()
            except ValueError:
                display_path = written.name
        else:
            display_path = str(written)
        typer.echo(f"Wrote {display_path}", err=True)
    typer.echo(text, nl=False)
    if result.exit_code != 0:
        raise typer.Exit(code=result.exit_code)


def pr_summary_cmd(
    base: Annotated[Path, typer.Argument(help="Path to base Arction architecture directory.")],
    head: Annotated[Path, typer.Argument(help="Path to head Arction architecture directory.")],
    out: Annotated[
        Path | None,
        typer.Option("--out", "-o", help="Optional path to write GitHub PR summary Markdown."),
    ] = None,
    json_out: Annotated[
        Path | None,
        typer.Option("--json", help="Optional path to write structured PR summary JSON."),
    ] = None,
    codeowners: Annotated[
        Path | None,
        typer.Option("--codeowners", help="Optional explicit path to a GitHub CODEOWNERS file."),
    ] = None,
    redact_paths: Annotated[
        bool,
        typer.Option("--redact-paths/--no-redact-paths", help="Redact host paths in output."),
    ] = True,
) -> None:
    """Generate a GitHub PR semantic architecture review pack (COL02-GH, ADR 0049)."""
    try:
        summary = build_pr_summary(
            base,
            head,
            codeowners_path=codeowners,
            redact_paths=redact_paths,
        )
    except (OSError, ValueError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=EXIT_INPUT_ERROR) from exc
    except Exception as exc:
        err_console.print(f"[bold red]Internal error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=EXIT_INTERNAL_ERROR) from exc

    if out is not None:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(summary.markdown, encoding="utf-8")
        typer.echo(f"Wrote {out}", err=True)
    if json_out is not None:
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(
            json.dumps(summary.to_dict(), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        typer.echo(f"Wrote {json_out}", err=True)
    if out is None:
        typer.echo(summary.markdown, nl=False)


def batch_cmd(
    ops_file: Annotated[Path, typer.Argument(help="JSON file containing batch operations.")],
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    expected_revision: Annotated[
        str | None,
        typer.Option(
            "--expected-revision",
            help="Expected canonical SHA-256 snapshot revision (overrides JSON envelope).",
        ),
    ] = None,
    dry_run: Annotated[
        bool,
        typer.Option("--dry-run", help="Validate batch operations without writing to disk."),
    ] = False,
) -> None:
    """Apply an atomic JSON batch transaction via the local Arction SDK (COL04-SDK)."""
    try:
        raw_payload = json.loads(ops_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] Failed to read {ops_file}: {exc}")
        raise typer.Exit(code=EXIT_INPUT_ERROR) from exc

    if isinstance(raw_payload, dict):
        operations = raw_payload.get("operations")
        rev = expected_revision or raw_payload.get("expected_revision")
    elif isinstance(raw_payload, list):
        operations = raw_payload
        rev = expected_revision
    else:
        err_console.print("[bold red]Error:[/bold red] ops.json must be a JSON array or object.")
        raise typer.Exit(code=EXIT_INPUT_ERROR)

    if not isinstance(operations, list):
        err_console.print("[bold red]Error:[/bold red] 'operations' must be a list.")
        raise typer.Exit(code=EXIT_INPUT_ERROR)

    try:
        ws = ArctionWorkspace.open(path)
        target_rev = str(rev) if isinstance(rev, str) and rev.strip() else ws.revision
        res = ws.apply_batch(operations, expected_revision=target_rev, dry_run=dry_run)
    except (StaleRevisionError, ReadOnlyBaselineError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=EXIT_INPUT_ERROR) from exc
    except BatchRollbackError as exc:
        err_console.print(f"[bold red]Rollback:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=EXIT_VALIDATION_FAILED) from exc
    except (ArctionSdkError, OSError, ValueError) as exc:
        err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
        raise typer.Exit(code=EXIT_INPUT_ERROR) from exc

    typer.echo(json.dumps(res, indent=2, sort_keys=True))


def optimize_cmd(
    path: Annotated[
        Path,
        typer.Argument(help="Path to the Arction architecture repository."),
    ] = Path("."),
    objective: Annotated[
        list[str] | None,
        typer.Option(
            "--objective",
            "-O",
            help=(
                "Optimization objective (repeatable): min_max_latency_ms, min_known_cost, "
                "min_wire_length_m, min_weight_g, min_spf_count."
            ),
        ),
    ] = None,
    lock_ecu: Annotated[
        list[str] | None,
        typer.Option("--lock-ecu", help="Lock an ECU so its allocations are not moved."),
    ] = None,
    max_bus_load: Annotated[
        float,
        typer.Option("--max-bus-load", help="Hard bus load ceiling in percent (default 70.0)."),
    ] = 70.0,
    max_known_cost: Annotated[
        float | None,
        typer.Option("--max-known-cost", help="Optional hard ceiling on known BOM cost."),
    ] = None,
    variant: Annotated[
        str | None,
        typer.Option("--variant", help="Target vehicle variant slice."),
    ] = None,
    adopt: Annotated[
        str | None,
        typer.Option(
            "--adopt",
            help="Adopt a Pareto candidate ID (e.g. pareto_1) into .arction/alternatives/.",
        ),
    ] = None,
    json_out: Annotated[
        Path | None,
        typer.Option("--json", help="Optional path to write Pareto optimization report JSON."),
    ] = None,
) -> None:
    """Run constraint-separated multi-objective Pareto architecture optimization (ALT03)."""
    eff_objectives: list[OptimizationObjective] = []
    for item in objective or ["min_max_latency_ms", "min_known_cost", "min_spf_count"]:
        matched = next((o for o in ALL_OBJECTIVES if o == item), None)
        if matched is None:
            err_console.print(f"[bold red]Error:[/bold red] Unsupported objective: {item}")
            raise typer.Exit(code=EXIT_INPUT_ERROR)
        eff_objectives.append(matched)

    constraints = OptimizationConstraints(
        max_bus_load_pct=max_bus_load,
        locked_ecus=tuple(lock_ecu or ()),
        max_known_cost=max_known_cost,
    )
    report = optimize_architecture(
        path,
        constraints=constraints,
        objectives=eff_objectives,
        variant=variant,
    )
    payload: dict[str, object] = report.to_dict()
    if adopt is not None:
        if not report.feasible:
            err_console.print("[bold red]Error:[/bold red] Cannot adopt; problem is infeasible.")
            raise typer.Exit(code=EXIT_VALIDATION_FAILED)
        try:
            payload["adopted"] = adopt_optimization_candidate(path, report, adopt)
        except ValueError as exc:
            err_console.print(f"[bold red]Error:[/bold red] {rich_escape(str(exc))}")
            raise typer.Exit(code=EXIT_INPUT_ERROR) from exc

    text = json.dumps(payload, indent=2, sort_keys=True) + "\n"
    if json_out is not None:
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(text, encoding="utf-8")
    typer.echo(text, nl=False)
    if not report.feasible:
        raise typer.Exit(code=EXIT_VALIDATION_FAILED)
