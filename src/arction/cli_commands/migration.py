"""Preview and apply in-place schema upgrades and legacy wiring repairs."""

import json
from pathlib import Path
from typing import Annotated

import typer

from arction.editor.migration import apply_migration, preview_migration


def migrate_cmd(
    path: Annotated[Path, typer.Argument(help="Path to the Arction project.")] = Path("."),
    target: Annotated[
        str | None,
        typer.Option(
            "--target",
            help=(
                "Target schema version ('1.2', '1.3', '1.4', '1.5' or '1.6'). Defaults to '1.6' "
                "for legacy 1.0/1.1 projects and to the current version (wiring repair) for 1.2+."
            ),
        ),
    ] = None,
    apply: Annotated[bool, typer.Option("--apply", help="Apply the previewed changes.")] = False,
    yes: Annotated[
        bool, typer.Option("--yes", help="Confirm the changes without prompting."),
    ] = False,
) -> None:
    """Preview an upgrade to Schema 1.6 (or 1.2-1.5) or repair legacy wiring in place."""
    try:
        plan = preview_migration(path, target_version=target)
        typer.echo(json.dumps(plan.report(), indent=2))
        if not apply or not plan.changed_files:
            return
        if plan.blockers:
            raise ValueError("Resolve the reported schema errors before applying changes.")
        repair = plan.from_version == plan.to_version
        operation = "archive legacy wiring" if repair else "upgrade this project in place"
        if not yes and not typer.confirm(f"Back up and {operation}?"):
            return
        backup = apply_migration(plan, confirmed=True)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    result = "Archived legacy wiring." if repair else f"Upgraded to Schema {plan.to_version}."
    typer.echo(f"{result} Backup: {backup}")
