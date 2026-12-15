"""Preview or apply an in-place migration from a supported legacy schema."""

import json
from pathlib import Path
from typing import Annotated

import typer

from arction.editor.migration import apply_migration, preview_migration


def migrate_cmd(
    path: Annotated[Path, typer.Argument(help="Path to the Arction project.")] = Path("."),
    apply: Annotated[bool, typer.Option("--apply", help="Apply the previewed upgrade.")] = False,
    yes: Annotated[
        bool, typer.Option("--yes", help="Confirm the upgrade without prompting."),
    ] = False,
) -> None:
    """Preview a Schema 1.2 upgrade, or apply it after making a verified backup."""
    try:
        plan = preview_migration(path)
        typer.echo(json.dumps(plan.report(), indent=2))
        if not apply:
            return
        if not yes and not typer.confirm("Back up and upgrade this project in place?"):
            return
        backup = apply_migration(plan, confirmed=True)
    except (OSError, ValueError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    typer.echo(f"Upgraded to Schema 1.2. Backup: {backup}")
