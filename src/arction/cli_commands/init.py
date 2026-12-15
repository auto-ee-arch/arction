"""Interactive and non-interactive architecture creation."""

from pathlib import Path
from typing import Annotated

import typer

from arction.initialize import initialize_project


def init_cmd(
    path: Annotated[Path | None, typer.Argument(help="New or empty project folder.")] = None,
    name: Annotated[
        str | None, typer.Option(help="Project name (defaults to folder name).")
    ] = None,
    scope: Annotated[
        str, typer.Option(help="Vehicle, domain, system, feature or custom.")
    ] = "vehicle",
    description: str = "",
    author: str = "",
    project_version: str = "0.1.0",
    variant: Annotated[
        list[str] | None, typer.Option("--variant", help="Repeat for trims. First is the default.")
    ] = None,
    architecture: Annotated[
        str | None,
        typer.Option(help="Generate a distributed, domain, zonal or centralized layout."),
    ] = None,
    zones: Annotated[int, typer.Option(help="Controller count for the selected layout.")] = 4,
    central: Annotated[
        int, typer.Option(help="Central computers for zonal or domain layouts.")
    ] = 1,
    network: Annotated[
        str, typer.Option(help="CAN, CAN_FD, LIN or AUTOMOTIVE_ETHERNET.")
    ] = "CAN_FD",
) -> None:
    """Create a new architecture. Omit PATH to use the interactive wizard."""
    if path is None:
        path = Path(typer.prompt("Project folder"))
        name = typer.prompt("Project name", default=name or path.absolute().name)
        scope = typer.prompt("Design scope (vehicle/domain/system/feature/custom)", default=scope)
        names = typer.prompt(
            "Variants (comma separated)", default=", ".join(variant or ["Default"])
        )
        variant = names.split(",")
        choice = typer.prompt(
            "Topology (none/distributed/domain/zonal/centralized)", default=architecture or "none"
        )
        architecture = None if choice == "none" else choice
        if architecture:
            zones = typer.prompt("Controller count", default=zones)
            if architecture in {"domain", "zonal"}:
                central = typer.prompt("Central computers", default=central)
            network = typer.prompt("Network (CAN/CAN_FD/LIN/AUTOMOTIVE_ETHERNET)", default=network)
        if not typer.confirm(f"Create architecture in {path}?", default=True):
            raise typer.Abort()
    try:
        project = initialize_project(
            path,
            name=name,
            scope=scope,
            description=description,
            author=author,
            project_version=project_version,
            variants=variant,
            architecture=architecture,
            zones=zones,
            central=central,
            network=network,
        )
    except (ValueError, OSError) as exc:
        typer.echo(f"Could not create project. {exc}", err=True)
        raise typer.Exit(1) from exc
    typer.echo(f"Created {project / 'arction.yaml'}")
