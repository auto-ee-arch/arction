"""Shared project creation and physical topology preview for Studio and the CLI."""

from __future__ import annotations

import re
from collections import Counter
from contextlib import ExitStack
from pathlib import Path
from typing import Any, Literal

from ruamel.yaml import YAML

from arction.core.loader import (
    DEFAULT_SCHEMA_VERSION,
    LAYER_SPECS,
    is_native_architecture_schema,
)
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
LOCAL_BUSES = ("CAN", "CAN_FD", "LIN")


def _unique(base: str, used: set[str]) -> str:
    candidate = base
    suffix = 1
    while candidate in used:
        suffix += 1
        candidate = f"{base}_{suffix}"
    used.add(candidate)
    return candidate


def _ethernet(
    ecus: list[dict[str, Any]],
    used: set[str],
    layout: str | None,
    speed: int,
    vlan: int,
    switch_ports: int | None,
    architecture_only: bool,
    custom_edges: list[tuple[int, int]] | None,
) -> list[dict[str, Any]]:
    """Create PHY endpoints and links, with one switch per forwarding ECU."""
    count = len(ecus)
    if layout is None:
        layout = "direct" if count == 2 else "star"
    if layout not in {"direct", "star", "cascade", "dual_star", "ring", "custom"}:
        raise ValueError("Choose direct, star, cascade, dual_star, ring or custom Ethernet.")
    if layout == "direct" and count != 2:
        raise ValueError("Direct Ethernet needs exactly two ECUs.")
    if layout == "star" and count < 3:
        raise ValueError("A star needs at least three ECUs. Use direct for two ECUs.")
    if layout == "cascade" and count < 4:
        raise ValueError("A cascade needs at least four ECUs for two embedded switches.")
    if layout in {"ring", "dual_star", "custom"} and not architecture_only:
        raise ValueError("Advanced topology layouts require Schema 1.2 or newer.")
    if layout in {"ring", "dual_star"} and count < 3:
        raise ValueError("Ring and dual star each need at least three ECUs.")
    if speed not in {100, 1000} or not 1 <= vlan <= 4094:
        raise ValueError("Choose 100 or 1000 Mbit/s and a VLAN from 1 to 4094.")
    if switch_ports is not None:
        if layout == "direct":
            raise ValueError("Direct Ethernet has no switch. Omit the switch port count.")
        minimum = {"star": count - 1, "dual_star": count - 1}.get(layout, 2)
        if not minimum <= switch_ports <= 128:
            raise ValueError(f"Choose {minimum} to 128 ports per embedded switch.")

    links: list[dict[str, Any]] = []
    pairs = [(0 if layout == "star" else i - 1, i) for i in range(1, count)]
    if layout == "ring":
        pairs.append((count - 1, 0))
    elif layout == "dual_star":
        pairs = [(0, 1), *[(hub, endpoint) for hub in range(2) for endpoint in range(2, count)]]
    if layout == "custom":
        if not custom_edges or any(
            a == b or a < 1 or b < 1 or a > count or b > count
            for a, b in custom_edges
        ):
            raise ValueError("Custom edges must join distinct controller numbers in the preview.")
        pairs = [(a - 1, b - 1) for a, b in custom_edges]
    used_ports: Counter[int] = Counter()
    for i, (a, b) in enumerate(pairs, start=1):
        source, target = ecus[a], ecus[b]
        used_ports.update((a, b))
        links.append(
            {
                "id": _unique(f"link:ethernet_{i}", used),
                "name": f"{source['name']} to {target['name']}",
                "a": {"ecu_ref": source["id"], "port": f"eth{used_ports[a]}"},
                "b": {"ecu_ref": target["id"], "port": f"eth{used_ports[b]}"},
                "speed_mbps": speed,
                "req_refs": source["req_refs"],
            }
        )
    for i, ecu in enumerate(ecus):
        ports = 1
        if layout == "star" and i == 0:
            ports = switch_ports or count - 1
        elif layout == "cascade" and 0 < i < count - 1:
            ports = switch_ports or 2
        elif layout == "ring" or (layout == "dual_star" and i < 2):
            ports = switch_ports or used_ports[i]
        elif layout == "dual_star":
            ports = used_ports[i]
        elif layout == "custom":
            ports = max(used_ports[i], switch_ports or 0) if used_ports[i] > 1 else used_ports[i]
        if architecture_only:
            names = [f"eth{n}" for n in range(1, ports + 1)]
            ecu["ethernet_ports"] = [
                {"name": name, "phy": f"{speed}BASE-T1",
                 "speed_mbps": speed, "vlan_ids": [vlan]}
                for name in names
            ]
            if ports > 1 and (layout != "dual_star" or i < 2):
                ecu["ethernet_switches"] = [{"name": "sw1", "ports": names, "vlan_ids": [vlan]}]
            continue
        connector = _unique(f"conn:{ecu['id'][4:]}_eth", used)
        names = [f"eth{n}" for n in range(1, ports + 1)]
        ecu["ethernet_ports"] = [
            {
                "name": name,
                "phy": f"{speed}BASE-T1",
                "speed_mbps": speed,
                "vlan_ids": [vlan],
                "connector_id": connector,
                "pins": [f"{name}+", f"{name}-"],
            }
            for name in names
        ]
        ecu["connectors"] = [
            {
                "id": connector,
                "pins": [
                    {"pin": pin, "role": f"ETH_{speed}BASE_T1"}
                    for endpoint in ecu["ethernet_ports"]
                    for pin in endpoint["pins"]
                ],
            }
        ]
        if ports > 1:
            ecu["ethernet_switches"] = [{"name": "sw1", "ports": names, "vlan_ids": [vlan]}]
    return links


def generate_topology(
    architecture: str,
    zones: int,
    network: str = "CAN_FD",
    *,
    central: int = 1,
    ethernet_layout: str | None = None,
    speed_mbps: int = 100,
    vlan: int = 1,
    switch_ports: int | None = None,
    local_buses: list[str] | None = None,
    existing: list[str] | None = None,
    req_refs: list[str] | None = None,
    schema_version: str = "1.1",
    custom_edges: list[tuple[int, int]] | None = None,
    additional_buses: list[str] | None = None,
) -> dict[str, Any]:
    """Generate an independent controller cluster without replacing existing objects."""
    if custom_edges and (network != "AUTOMOTIVE_ETHERNET" or ethernet_layout != "custom"):
        raise ValueError("Custom edges require the Custom Ethernet layout.")
    if architecture not in ARCHITECTURES:
        raise ValueError(f"Choose an architecture from {', '.join(ARCHITECTURES)}.")
    if network not in BITRATES:
        raise ValueError(f"Choose a network from {', '.join(BITRATES)}.")
    if not 1 <= zones <= 64 or not 1 <= central <= 16:
        raise ValueError("Choose 1 to 64 controllers and 1 to 16 central computers.")
    if local_buses and any(
        kind not in LOCAL_BUSES or count > 8 for kind, count in Counter(local_buses).items()
    ):
        raise ValueError("Choose up to eight local buses per type from CAN, CAN_FD or LIN.")
    if additional_buses and any(
        kind not in LOCAL_BUSES or count > 8 for kind, count in Counter(additional_buses).items()
    ):
        raise ValueError("Choose up to eight additional buses per type from CAN, CAN_FD or LIN.")

    used = set(existing or [])
    ecus: list[dict[str, Any]] = []

    def controller(name: str, role: str) -> str:
        identifier = _unique("ecu:" + name.lower().replace(" ", "_"), used)
        ecus.append(
            {
                "id": identifier,
                "name": name,
                "ecu_type": role,
                "asil_capability": "QM",
                "os_platform": "AUTOSAR_AP" if role == "CENTRAL_COMPUTE" else "AUTOSAR_CP",
                "req_refs": req_refs or [],
            }
        )
        return identifier

    networks: list[dict[str, Any]] = []
    topology: dict[str, Any] = {"ecus": ecus, "networks": networks}
    if architecture in {"domain", "zonal"}:
        for i in range(1, central + 1):
            controller(f"Central computer {i}", "CENTRAL_COMPUTE")
    label, role = ARCHITECTURES[architecture]
    for i in range(1, zones + 1):
        controller(f"{label} {i}", role)

    def bus(kind: str, name: str, nodes: list[str]) -> dict[str, Any]:
        record: dict[str, Any] = {
            "id": _unique("bus:" + name.lower().replace(" ", "_"), used),
            "name": name,
            "bus_type": kind,
            "nodes": nodes,
            "req_refs": req_refs or [],
        }
        if is_native_architecture_schema(schema_version) and schema_version != "1.2":
            record["bitrate_bps"] = BITRATES[kind] * 1000
            if kind == "CAN_FD":
                record["data_bitrate_bps"] = 2_000_000
        else:
            record["bitrate_kbps"] = BITRATES[kind]
            if kind == "CAN_FD":
                record["data_bitrate_kbps"] = 2000
        networks.append(record)
        return record

    backbone = bus(network, network.replace("_", " "), [ecu["id"] for ecu in ecus])
    if network == "AUTOMOTIVE_ETHERNET":
        if is_native_architecture_schema(schema_version) and schema_version != "1.2":
            backbone.update(bitrate_bps=speed_mbps * 1_000_000, vlan_id=vlan)
        else:
            backbone.update(bitrate_kbps=speed_mbps * 1000, vlan_id=vlan)
        topology["ethernet_links"] = _ethernet(
            ecus, used, ethernet_layout, speed_mbps, vlan, switch_ports,
            is_native_architecture_schema(schema_version), custom_edges,
        )
        if is_native_architecture_schema(schema_version):
            backbone["modeling_stage"] = "physical"
            if ethernet_layout == "ring":
                backbone["standby_link_refs"] = [topology["ethernet_links"][-1]["id"]]
        # Freeze the set of backbone controllers before adding local peripherals.
        for host in ecus[-zones:]:
            counts: Counter[str] = Counter()
            for kind in local_buses or []:
                family = "lin" if kind == "LIN" else "can"
                counts[family] += 1
                title = f"{host['name']} {kind.replace('_', ' ')} {counts[family]}"
                sensor = controller(f"{title} peripheral", "SMART_SENSOR")
                local = bus(kind, title, [host["id"], sensor])
                local["controller_names"] = {
                    host["id"]: f"{family}{counts[family]}",
                    sensor: f"{family}1",
                }
    elif (
        ethernet_layout or switch_ports is not None or local_buses or speed_mbps != 100 or vlan != 1
    ):
        raise ValueError("Select AUTOMOTIVE_ETHERNET to configure Ethernet and local buses.")
    else:
        channel = "lin1" if network == "LIN" else "can1"
        backbone["controller_names"] = dict.fromkeys(backbone["nodes"], channel)
    if additional_buses:
        counts = Counter(additional_buses)
        used_channels: dict[str, set[str]] = {node: set() for node in backbone["nodes"]}
        for existing_bus in networks:
            for node, channel in existing_bus.get("controller_names", {}).items():
                if node in used_channels:
                    used_channels[node].add(channel)
        for kind, count in sorted(counts.items()):
            family = "lin" if kind == "LIN" else "can"
            for i in range(1, count + 1):
                record = bus(kind, f"Additional {kind.replace('_', ' ')} {i}", backbone["nodes"])
                channels = {}
                for node in backbone["nodes"]:
                    index = 1
                    while f"{family}{index}" in used_channels[node]:
                        index += 1
                    channel = f"{family}{index}"
                    channels[node] = channel
                    used_channels[node].add(channel)
                record["controller_names"] = channels
    return TopologyFile.model_validate(topology).model_dump(mode="json", exclude_unset=True)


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
    ethernet_layout: str | None = None,
    speed_mbps: int = 100,
    vlan: int = 1,
    switch_ports: int | None = None,
    local_buses: list[str] | None = None,
    custom_edges: list[tuple[int, int]] | None = None,
    additional_buses: list[str] | None = None,
    schema_version: Literal["1.2", "1.3", "1.4", "1.5", "1.6"] = DEFAULT_SCHEMA_VERSION,
) -> Path:
    """Create an architecture in a new or empty directory and return its absolute path."""
    root = Path(path).expanduser().absolute()
    trims = _variants(variants or ["Default"])
    config = ArctionConfig(
        project_name=(root.name if name is None else name).strip(),
        schema_version=schema_version,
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
            architecture,
            zones,
            network,
            central=central,
            ethernet_layout=ethernet_layout,
            speed_mbps=speed_mbps,
            vlan=vlan,
            switch_ports=switch_ports,
            local_buses=local_buses,
            schema_version=config.schema_version,
            custom_edges=custom_edges,
            additional_buses=additional_buses,
        )
    elif (
        ethernet_layout
        or switch_ports is not None
        or local_buses
        or custom_edges
        or additional_buses
        or network != "CAN_FD"
        or speed_mbps != 100
        or vlan != 1
    ):
        raise ValueError("Choose an architecture before configuring networks.")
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
