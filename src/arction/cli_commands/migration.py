"""Preview and apply in-place schema upgrades and legacy wiring repairs."""

import json
from pathlib import Path
from typing import Annotated

import typer

from arction.editor.migration import apply_migration, preview_migration


def migrate_cmd(
    path: Annotated[Path, typer.Argument(help="Path to the Arction project.")] = Path("."),
    apply: Annotated[bool, typer.Option("--apply", help="Apply the previewed changes.")] = False,
    yes: Annotated[
        bool, typer.Option("--yes", help="Confirm the changes without prompting."),
    ] = False,
) -> None:
    """Preview an upgrade to Schema 1.2 or repair legacy wiring in a 1.2 project."""
    try:
        plan = preview_migration(path)
        typer.echo(json.dumps(plan.report(), indent=2))
        if not apply or not plan.changed_files:
            return
        if plan.blockers:
            raise ValueError("Resolve the reported schema errors before applying changes.")
        repair = plan.from_version == "1.2"
        operation = "archive legacy wiring" if repair else "upgrade this project in place"
        if not yes and not typer.confirm(f"Back up and {operation}?"):
            return
        backup = apply_migration(plan, confirmed=True)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    result = "Archived legacy wiring." if repair else "Upgraded to Schema 1.2."
    typer.echo(f"{result} Backup: {backup}")
