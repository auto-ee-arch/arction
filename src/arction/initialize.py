"""Shared project creation and physical topology preview for Studio and the CLI."""

from __future__ import annotations

import re
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML

from arction.core.loader import LAYER_SPECS
from arction.schema.project import ArctionConfig
from arction.schema.topology import TopologyFile
from arction.schema.variants import VehicleVariant

ARCHITECTURES = {
    "distributed": ("ECU", "DOMAIN"),
    "centralized": ("Central computer", "CENTRAL_COMPUTE"),
    "domain": ("Domain controller", "DOMAIN"),
    "zonal": ("Zone controller", "ZONAL"),
}
BITRATES = {"CAN": 500, "CAN_FD": 500, "LIN": 20, "AUTOMOTIVE_ETHERNET": 100_000}


def _unique(base: str, used: set[str]) -> str:
    candidate = base
    suffix = 1
    while candidate in used:
        suffix += 1
        candidate = f"{base}_{suffix}"
    used.add(candidate)
    return candidate


def generate_topology(
    architecture: str,
    zones: int,
    network: str = "CAN_FD",
    *,
    central: int = 1,
    existing: list[str] | None = None,
    req_refs: list[str] | None = None,
) -> dict[str, Any]:
    """Generate an independent controller cluster without replacing existing objects."""
    if architecture not in ARCHITECTURES:
        raise ValueError(f"Choose an architecture from {', '.join(ARCHITECTURES)}.")
    if network not in BITRATES:
        raise ValueError(f"Choose a network from {', '.join(BITRATES)}.")
    if not 1 <= zones <= 64 or not 1 <= central <= 16:
        raise ValueError("Choose 1 to 64 controllers and 1 to 16 central computers.")

    used = set(existing or [])
    ecus: list[dict[str, Any]] = []

    def controllers(style: str, count: int) -> None:
        label, role = ARCHITECTURES[style]
        for i in range(1, count + 1):
            name = f"{label} {i}"
            ecus.append(
                {
                    "id": _unique("ecu:" + name.lower().replace(" ", "_"), used),
                    "name": name,
                    "ecu_type": role,
                    "asil_capability": "QM",
                    "os_platform": "AUTOSAR_AP" if role == "CENTRAL_COMPUTE" else "AUTOSAR_CP",
                    "req_refs": req_refs or [],
                }
            )

    if architecture in {"domain", "zonal"}:
        controllers("centralized", central)
    controllers(architecture, zones)
    bus: dict[str, Any] = {
        "id": _unique("bus:" + network.lower(), used),
        "name": network.replace("_", " "),
        "bus_type": network,
        "bitrate_kbps": BITRATES[network],
        "nodes": [ecu["id"] for ecu in ecus],
        "req_refs": req_refs or [],
    }
    if network == "CAN_FD":
        bus["data_bitrate_kbps"] = 2000
    return TopologyFile.model_validate({"ecus": ecus, "networks": [bus]}).model_dump(
        mode="json", exclude_unset=True
    )


def _variants(names: list[str]) -> list[VehicleVariant]:
    result = []
    used: set[str] = set()
    seen: set[str] = set()
    for entry in names:
        name = entry.strip()
        if not name or name.casefold() in seen:
            raise ValueError("Give each variant a unique, non-empty name.")
        seen.add(name.casefold())
        slug = re.sub("[^a-z0-9]+", "_", name.lower()).strip("_") or "variant"
        if slug[0].isdigit():
            slug = f"variant_{slug}"
        result.append(VehicleVariant(id=_unique(slug, used), name=name))
    return result


def initialize_project(
    path: Path | str,
    *,
    name: str | None = None,
    description: str = "",
    scope: str = "vehicle",
    author: str = "",
    project_version: str = "0.1.0",
    variants: list[str] | None = None,
    architecture: str | None = None,
    zones: int = 4,
    central: int = 1,
    network: str = "CAN_FD",
) -> Path:
    """Create an architecture in a new or empty directory and return its absolute path."""
    root = Path(path).expanduser().absolute()
    trims = _variants(variants or ["Default"])
    config = ArctionConfig(
        project_name=(root.name if name is None else name).strip(),
        schema_version="1.1",
        description=description,
        author=author,
        project_version=project_version,
        design_scope=scope.strip(),
        default_variant=trims[0].id,
    )
    files: dict[str, Any] = {
        "variants/variants.yaml": {"variants": [v.model_dump(exclude_unset=True) for v in trims]}
    }
    if architecture:
        files["topology/controllers.yaml"] = generate_topology(
            architecture, zones, network, central=central
        )
    # Write the manifest last. An incomplete project should never appear ready to open.
    files["arction.yaml"] = config.model_dump(mode="json", exclude_defaults=True)
    yaml = YAML()
    yaml.indent(mapping=2, sequence=4, offset=2)
    with ExitStack() as cleanup:
        if root.is_symlink() or (root.exists() and (not root.is_dir() or any(root.iterdir()))):
            raise ValueError(f"Choose a new or empty project folder. Cannot create in {root}.")
        if not root.exists():
            root.mkdir(parents=True)
            cleanup.callback(root.rmdir)
        for layer in LAYER_SPECS:
            directory = root / layer.directory
            directory.mkdir()
            cleanup.callback(directory.rmdir)
        for filename, data in files.items():
            dest = root / filename
            with dest.open("x", encoding="utf-8", newline="\n") as out:
                cleanup.callback(dest.unlink)
                yaml.dump(data, out)
        cleanup.pop_all()
    return root
