"""Interactive and non-interactive architecture creation."""

import json
from pathlib import Path
from typing import Annotated

import typer

from arction.initialize import generate_topology, initialize_project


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
    ethernet_layout: Annotated[
        str | None, typer.Option(help="Physical Ethernet layout (direct, star, cascade, dual_star or ring).")
    ] = None,
    speed_mbps: Annotated[int, typer.Option(help="Ethernet speed, 100 or 1000 Mbit/s.")] = 100,
    vlan: Annotated[int, typer.Option(help="Ethernet VLAN identifier (1-4094).")] = 1,
    switch_ports: Annotated[
        int | None, typer.Option(help="Ports per embedded switch, including spare ports.")
    ] = None,
    local_bus: Annotated[
        list[str] | None,
        typer.Option("--local-bus", help="Repeat CAN, CAN_FD or LIN per Ethernet controller."),
    ] = None,
    preview: Annotated[
        bool, typer.Option("--preview", help="Print the proposed topology as JSON without writing.")
    ] = False,
) -> None:
    """Create a new architecture. Omit PATH to use the interactive wizard."""
    if path is None and not preview:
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
            if network == "AUTOMOTIVE_ETHERNET":
                layout = typer.prompt(
                    "Ethernet layout (auto/direct/star/cascade/dual_star/ring)", default=ethernet_layout or "auto"
                )
                ethernet_layout = None if layout == "auto" else layout
                speed_mbps = typer.prompt("Link speed (100/1000 Mbit/s)", default=speed_mbps)
                vlan = typer.prompt("VLAN", default=vlan)
                if layout != "direct":
                    ports = typer.prompt(
                        "Ports per switch (0 for automatic)", default=switch_ports or 0
                    )
                    switch_ports = ports or None
                local = typer.prompt(
                    "Local buses per controller (comma separated CAN/CAN_FD/LIN or none)",
                    default=",".join(local_bus or ["none"]),
                )
                local_bus = [] if local == "none" else [s.strip() for s in local.split(",")]
        if not typer.confirm(f"Create architecture in {path}?", default=True):
            raise typer.Abort()
    try:
        if preview:
            if not architecture:
                raise ValueError("Choose an architecture with --architecture to preview.")
            topology = generate_topology(
                architecture,
                zones,
                network,
                central=central,
                ethernet_layout=ethernet_layout,
                speed_mbps=speed_mbps,
                vlan=vlan,
                switch_ports=switch_ports,
                local_buses=local_bus,
                schema_version="1.2",
            )
            typer.echo(json.dumps(topology, indent=2))
            return
        assert path is not None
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
            ethernet_layout=ethernet_layout,
            speed_mbps=speed_mbps,
            vlan=vlan,
            switch_ports=switch_ports,
            local_buses=local_bus,
        )
    except (ValueError, OSError) as exc:
        typer.echo(f"Could not create project. {exc}", err=True)
        raise typer.Exit(1) from exc
    typer.echo(f"Created {project / 'arction.yaml'}")
