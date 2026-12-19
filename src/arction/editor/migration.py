"""Preview and apply a recoverable legacy upgrade or Schema 1.2 wiring repair."""

from __future__ import annotations

import hashlib
import json
import shutil
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from arction.core.loader import (
    MAX_SUPPORTED_SCHEMA_VERSION,
    SUPPORTED_SCHEMA_VERSIONS,
    is_future_schema_version,
    legacy_electrical_fields,
    load_project,
    parse_schema_version,
    schema_at_least,
)
from arction.editor.documents import Record, parse, render
from arction.editor.persistence import Sources, Store, differences, read_sources
from arction.exporters.bundle import write_sha256_manifest
from arction.schema.architecture_resources import ChannelType, IOAllocation
from arction.schema.common import parse_port_ref
from arction.schema.project import NATIVE_SCHEMA_VERSIONS

ROLES = {
    "GPIO_IN": ChannelType.DI,
    "GPIO_OUT": ChannelType.DO,
    "ADC_IN": ChannelType.AI,
    "PWM_OUT": ChannelType.PWM,
    "HSD_OUT": ChannelType.HIGH_SIDE,
    "LSD_OUT": ChannelType.LOW_SIDE,
}


@dataclass
class MigrationPlan:
    root: Path
    from_version: str
    original: Sources
    proposed: Sources
    removed: dict[str, list[str]]
    warnings: list[str]
    replacements: list[Record] = field(default_factory=list)
    archive_groups: list[Record] = field(default_factory=list)
    blockers: list[str] = field(default_factory=list)
    to_version: str = MAX_SUPPORTED_SCHEMA_VERSION

    @property
    def changed_files(self) -> list[str]:
        return differences(self.original, self.proposed)

    def report(self) -> Record:
        return {
            "from_version": self.from_version,
            "to_version": self.to_version,
            "changed_files": self.changed_files,
            "removed": self.removed,
            "archive_groups": self.archive_groups,
            "replacements": self.replacements,
            "warnings": self.warnings,
            "blockers": self.blockers,
        }


def _is_universal_variants(value: object) -> bool:
    """Return True when variants is omitted or explicitly matches all variants."""
    if value is None or value == "" or value == "all":
        return True
    return isinstance(value, list) and (not value or value == ["all"])


def _rows(node: Record, field: str) -> list[tuple[int, Record]]:
    value = node.get(field)
    if not isinstance(value, list):
        return []
    return [(index, row) for index, row in enumerate(value) if isinstance(row, dict)]


def _describe(value: object) -> str:
    """Keep the review compact while identifying archived components and their pins."""
    if not isinstance(value, list):
        return str(value)
    descriptions = []
    for row in value:
        if not isinstance(row, dict):
            descriptions.append(str(row))
            continue
        parts = [str(row.get("id", "(unnamed)"))]
        for key in ("pins", "wires", "splices", "inline_connectors"):
            members = _rows(row, key)
            if members:
                names = [str(x.get("pin" if key == "pins" else "id", "?")) for _, x in members]
                parts.append(f"{key} ({', '.join(names)})")
        descriptions.append(" ".join(parts))
    return " · ".join(descriptions) or "(empty list)"


def _archive_fields(documents: dict[str, Record]) -> tuple[dict[str, list[str]], list[Record]]:
    removed: dict[str, list[str]] = {}
    groups: dict[str, list[Record]] = {}
    for name, doc in documents.items():
        fields = legacy_electrical_fields(doc, name)
        if not fields:
            continue
        removed[name] = [item.path for item in fields]
        for item in fields:
            group = ".".join(part for part in item.path.split(".") if not part.isdigit())
            groups.setdefault(group, []).append(
                {
                    "file": name,
                    "line": item.location.line,
                    "path": item.path,
                    "id": item.entity_id,
                    "detail": _describe(item.node[item.key]),
                }
            )
        # A YAML alias can refer to the same mapping at more than one location.
        for item in fields:
            item.node.pop(item.key, None)
    return removed, [{"field": key, "items": groups[key]} for key in sorted(groups)]


def _stage(documents: dict[str, Record]) -> list[Record]:
    replacements: list[Record] = []
    ports = {
        (ecu.get("id"), port.get("name")): port
        for document in documents.values()
        for _, ecu in _rows(document, "ecus")
        for _, port in _rows(ecu, "ethernet_ports")
        if isinstance(ecu.get("id"), str) and isinstance(port.get("name"), str)
    }
    links = [
        link for document in documents.values() for _, link in _rows(document, "ethernet_links")
    ]
    for name, document in documents.items():
        for _, network in _rows(document, "networks"):
            if network.get("bus_type") != "AUTOMOTIVE_ETHERNET":
                continue
            members, vlan = network.get("nodes", []), network.get("vlan_id")
            found = False
            for link in links:
                endpoints = []
                for key in ("a", "b"):
                    endpoint = link.get(key)
                    if not isinstance(endpoint, dict) or not isinstance(members, list):
                        continue
                    ecu, port_name = endpoint.get("ecu_ref"), endpoint.get("port")
                    if not isinstance(ecu, str) or not isinstance(port_name, str):
                        continue
                    port = ports.get((ecu, port_name))
                    if port is None:
                        continue
                    vlans = port.get("vlan_ids", [])
                    if isinstance(vlans, list) and (not vlans or vlan is None or vlan in vlans):
                        endpoints.append(ecu)
                if len(endpoints) == 2 and any(ecu in members for ecu in endpoints):
                    found = True
                    break
            if network.get("modeling_stage") is None:
                stage = "physical" if found else "logical"
                network["modeling_stage"] = stage
                replacements.append(
                    {
                        "kind": "modeling_stage",
                        "file": name,
                        "id": network.get("id"),
                        "value": stage,
                    }
                )
    return replacements


def _unique(matches: list[Record], description: str) -> Record:
    if len(matches) != 1:
        raise ValueError(f"Expected exactly one {description}, found {len(matches)}.")
    return matches[0]


def _required_text(mapping: Record, key: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str) or not value:
        raise ValueError(f"Missing or invalid {key}.")
    return value


def _convert_io(documents: dict[str, Record]) -> tuple[list[str], list[Record]]:
    warnings: list[str] = []
    replacements: list[Record] = []
    items = list(documents.values())
    ecus = [ecu for doc in items for _, ecu in _rows(doc, "ecus")]
    components = [comp for doc in items for _, comp in _rows(doc, "logical_components")]
    software = [alloc for doc in items for _, alloc in _rows(doc, "software_allocations")]
    mappings = [
        (file_name, doc, m)
        for file_name, doc in documents.items()
        for _, m in _rows(doc, "pinout_mappings")
    ]
    occupied = [alloc for doc in items for _, alloc in _rows(doc, "io_allocations")]
    references = Counter(str(m.get("logical_ref")) for _, _, m in mappings)
    pinouts = Counter(str(m.get("id")) for _, _, m in mappings)
    # Native channel names are local to an ECU, even across different connectors.
    channels = Counter((str(m.get("ecu_ref")), str(m.get("pin"))) for _, _, m in mappings)
    all_ids = {
        row["id"]
        for doc in items
        for key in doc
        for _, row in _rows(doc, key)
        if isinstance(row.get("id"), str)
    }
    for file_name, doc, mapping in mappings:
        try:
            identifier = _required_text(mapping, "id")
            ref = _required_text(mapping, "logical_ref")
            ecu_ref = _required_text(mapping, "ecu_ref")
            pin_name = _required_text(mapping, "pin")
            connector_id = _required_text(mapping, "connector_id")
            if not identifier.startswith("pinout:") or pinouts[identifier] != 1:
                raise ValueError("Invalid or duplicate pinout ID.")
            role = mapping.get("expected_role")
            if not isinstance(role, str) or role not in ROLES:
                raise ValueError(f"Pin role {role!r} has no hardware I/O equivalent.")
            component_id, direction, port_name = parse_port_ref(ref)
            kind = ROLES[role]
            if kind.direction != direction:
                raise ValueError("Pin direction conflicts with the logical port.")
            if references[ref] != 1 or channels[(ecu_ref, pin_name)] != 1:
                raise ValueError("Multiple pinouts target the same port or ECU channel.")
            ecu = _unique([row for row in ecus if row.get("id") == ecu_ref], "matching ECU")
            component = _unique(
                [row for row in components if row.get("id") == component_id], "logical component"
            )
            port = _unique(
                [
                    p
                    for _, p in _rows(component, "inputs" if direction == "in" else "outputs")
                    if p.get("name") == port_name
                ],
                "matching port",
            )
            deployment = _unique(
                [row for row in software if row.get("component_ref") == component_id],
                "software deployment",
            )
            if deployment.get("ecu_ref") != ecu_ref:
                raise ValueError("Software is deployed to a different ECU.")
            if any(
                not _is_universal_variants(item.get("variants"))
                for item in (mapping, port, component, ecu, deployment)
            ):
                raise ValueError("Variant-specific assignments need manual review.")
            connector = _unique(
                [row for _, row in _rows(ecu, "connectors") if row.get("id") == connector_id],
                "matching connector",
            )
            pin = _unique(
                [row for _, row in _rows(connector, "pins") if row.get("pin") == pin_name],
                "matching pin",
            )
            channel = _unique(
                [row for _, row in _rows(ecu, "hardware_channels") if row.get("name") == pin_name],
                "matching hardware channel",
            )
            if (
                pin.get("role") != role
                or port.get("hardware_io") != kind
                or (channel.get("channel_type") != kind)
            ):
                raise ValueError("Pin role, port and channel types do not match.")
            if any(
                alloc.get("port_ref") == ref
                or (alloc.get("ecu_ref") == ecu_ref and alloc.get("channel") == channel["name"])
                for alloc in occupied
            ):
                raise ValueError("The logical port or ECU channel is already allocated.")
            new_id = "alloc:" + identifier.split(":", 1)[1]
            if new_id in all_ids:
                raise ValueError(f"Allocation ID {new_id} is already in use.")
            allocation: Record = {
                **{
                    k: mapping[k]
                    for k in ("asil", "description", "tags", "req_refs", "variants")
                    if k in mapping
                },
                "id": new_id,
                "name": mapping.get("name") or f"{ref} -> {ecu_ref}.{channel['name']}",
                "ecu_ref": ecu_ref,
                "port_ref": ref,
                "channel_type": kind.value,
                "channel": channel["name"],
            }
            IOAllocation.model_validate(allocation)
            if not isinstance(doc.get("io_allocations", []), list):
                raise ValueError("The destination I/O allocation list is invalid.")
            doc.setdefault("io_allocations", []).append(allocation)
            occupied.append(allocation)
            all_ids.add(new_id)
            replacements.append(
                {
                    "kind": "io_allocation",
                    "file": file_name,
                    "from_id": identifier,
                    "id": new_id,
                    "ecu_ref": ecu_ref,
                    "port_ref": ref,
                    "channel": channel["name"],
                    "channel_type": kind.value,
                }
            )
        except ValueError as exc:
            warnings.append(
                f"{file_name} · {mapping.get('id', '(unnamed)')} will be archived "
                f"without an I/O allocation. {exc}"
            )
    return warnings, replacements


def _convert_bitrates_to_bps(documents: dict[str, Record]) -> list[Record]:
    """Convert NetworkBus bitrate_kbps / data_bitrate_kbps to exact integer bit/s (ADR 0034)."""
    replacements: list[Record] = []
    for name, doc in sorted(documents.items()):
        if not name.startswith("topology/"):
            continue
        for _, network in _rows(doc, "networks"):
            bus_id = network.get("id")
            if "bitrate_kbps" in network and "bitrate_bps" not in network:
                kbps = network.get("bitrate_kbps")
                if isinstance(kbps, (int, float)) and not isinstance(kbps, bool) and kbps > 0:
                    bps = round(kbps * 1000)
                    network["bitrate_bps"] = bps
                    network.pop("bitrate_kbps", None)
                    replacements.append(
                        {
                            "kind": "bitrate_bps",
                            "file": name,
                            "id": bus_id,
                            "from_bitrate_kbps": kbps,
                            "bitrate_bps": bps,
                        }
                    )
            if "data_bitrate_kbps" in network and "data_bitrate_bps" not in network:
                dkbps = network.get("data_bitrate_kbps")
                if isinstance(dkbps, (int, float)) and not isinstance(dkbps, bool) and dkbps > 0:
                    dbps = round(dkbps * 1000)
                    network["data_bitrate_bps"] = dbps
                    network.pop("data_bitrate_kbps", None)
                    replacements.append(
                        {
                            "kind": "data_bitrate_bps",
                            "file": name,
                            "id": bus_id,
                            "from_data_bitrate_kbps": dkbps,
                            "data_bitrate_bps": dbps,
                        }
                    )
    return replacements


def preview_migration(
    root: Path,
    *,
    expected_sources: Sources | None = None,
    target_version: str | None = None,
) -> MigrationPlan:
    root = root.resolve(strict=True)
    if root.is_file() and root.name == "arction.yaml":
        root = root.parent
    original = read_sources(root)
    if expected_sources is not None and original != expected_sources:
        raise ValueError("Files changed outside Studio. Review external changes before migration.")
    documents = {name: parse(text) for name, text in original.items()}
    config = documents["arction.yaml"]
    version = str(config.get("schema_version", "1.0"))
    if is_future_schema_version(version):
        raise ValueError(
            f"LOAD-FUTURE-SCHEMA: Cannot migrate schema {version!r} "
            f"(newer than supported maximum {MAX_SUPPORTED_SCHEMA_VERSION!r}). "
            "Upgrade expected 1.0, 1.1, 1.2, 1.3, 1.4 or 1.5. "
            "Wiring repair requires 1.2, 1.3, 1.4, 1.5 or 1.6."
        )
    if version not in SUPPORTED_SCHEMA_VERSIONS:
        raise ValueError(
            f"Cannot migrate schema {version!r}. "
            "Upgrade expected 1.0, 1.1, 1.2, 1.3, 1.4 or 1.5. "
            "Wiring repair requires 1.2, 1.3, 1.4, 1.5 or 1.6."
        )
    # Without an explicit target, legacy 1.0/1.1 projects upgrade to the latest schema while
    # native 1.2+ projects stay at their version (wiring repair only): upgrading a native
    # project is always an explicit opt-in (ADR 0039, no forced migration).
    to_version = target_version or (
        version if version in NATIVE_SCHEMA_VERSIONS else MAX_SUPPORTED_SCHEMA_VERSION
    )
    if to_version not in NATIVE_SCHEMA_VERSIONS:
        raise ValueError(
            f"Unsupported migration target_version {to_version!r}; "
            "use '1.2', '1.3', '1.4', '1.5' or '1.6'."
        )
    from_tuple = parse_schema_version(version)
    to_tuple = parse_schema_version(to_version)
    if from_tuple is not None and to_tuple is not None and to_tuple < from_tuple:
        raise ValueError(f"Cannot downgrade schema from {version!r} to {to_version!r}.")

    before = {name: render(doc, original[name]) for name, doc in documents.items()}
    warnings, replacements = _convert_io(documents)
    removed, groups = _archive_fields(
        {
            name: doc
            for name, doc in documents.items()
            if name.startswith(("topology/", "deployment/"))
        }
    )
    if version in ("1.0", "1.1"):
        replacements.extend(_stage(documents))
    if schema_at_least(to_version, "1.3"):
        # 1.2 -> 1.3/1.4 introduces exact integer bit rates (ADR 0034). Schema 1.3 -> 1.4
        # is purely additive (ADR 0039): only the declared schema_version changes.
        replacements.extend(_convert_bitrates_to_bps(documents))
    if version != to_version:
        config["schema_version"] = to_version
    proposed = {}
    for name, doc in documents.items():
        result = render(doc, original[name])
        proposed[name] = original[name] if before[name] == result else result
    blockers = [error.format() for error in load_project(root, sources=proposed).errors]
    return MigrationPlan(
        root,
        version,
        original,
        proposed,
        removed,
        warnings,
        replacements,
        groups,
        blockers,
        to_version=to_version,
    )


def _project_files(root: Path) -> dict[str, Path]:
    files = {}
    for path in root.rglob("*"):
        relative = path.relative_to(root)
        if relative.parts[0] == ".git":
            continue
        if path.is_symlink() or path.resolve() != path:
            raise ValueError(f"Cannot back up linked project entry: {relative}")
        if path.is_file():
            files[relative.as_posix()] = path
        elif not path.is_dir():
            raise ValueError(f"Cannot back up special project entry: {relative}")
    return files


def apply_migration(plan: MigrationPlan, *, confirmed: bool = False) -> Path:
    if confirmed is not True:
        raise ValueError("Confirm the migration preview before changing the project.")
    if read_sources(plan.root) != plan.original:
        raise ValueError("Project changed after preview; preview the migration again.")
    if plan.blockers:
        raise ValueError(f"Resolve migration errors before applying changes. {plan.blockers[0]}")
    if not plan.changed_files:
        if plan.from_version == plan.to_version:
            raise ValueError("No legacy wiring fields to repair.")
        raise ValueError(f"Project is already at Schema {plan.to_version}; no changes to apply.")
    store = Store(plan.root)
    if store.journal.exists() or store.snapshot.exists():
        raise ValueError(
            "Resolve workspace recovery and save or discard any drafts before migration."
        )
    backup_root = plan.root.with_name(plan.root.name + "-backups")
    if backup_root.is_symlink() or backup_root.resolve() != backup_root:
        raise ValueError("Linked backup locations are not supported.")
    timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    prefix = (
        "pre-wiring-repair"
        if plan.from_version == plan.to_version
        else f"pre-schema-{plan.to_version}"
    )
    backup = backup_root / f"{prefix}-{timestamp}-{uuid4().hex[:8]}"
    backup.mkdir(mode=0o700, parents=True)
    original_dir = backup / "original-project"
    archive_dir = backup / "electrical-data"
    archive_dir.mkdir()
    original_dir.mkdir()
    originals = _project_files(plan.root)
    for name, source in originals.items():
        target = original_dir / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    if originals != _project_files(plan.root):
        raise ValueError(
            "Project files changed while creating the backup; no migration was applied."
        )
    for name, source in originals.items():
        if source.read_bytes() != (original_dir / name).read_bytes():
            raise ValueError(f"Could not verify the backup of {name}; no migration was applied.")
    for name, original in plan.original.items():
        if (original_dir / name).read_bytes() != original.encode("utf-8"):
            raise ValueError(f"Project source changed while backing up {name}; preview again.")
    for name in plan.removed:
        target = archive_dir / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(original_dir / name, target)
        if target.read_bytes() != plan.original[name].encode("utf-8"):
            raise ValueError(f"Could not verify the electrical archive of {name}.")
    (backup / "migration-report.json").write_text(
        json.dumps(plan.report(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    manifest_path = write_sha256_manifest(backup)
    for line in manifest_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        expected, _, rel = line.partition("  ")
        target_file = backup / rel
        if not target_file.is_file():
            raise ValueError(f"Backup manifest verification failed: missing {rel}")
        actual = hashlib.sha256(target_file.read_bytes()).hexdigest()
        if actual != expected:
            raise ValueError(f"Backup manifest verification failed: checksum mismatch for {rel}")

    def verify(sources: Sources) -> None:
        reloaded = load_project(plan.root, sources=sources)
        if reloaded.errors:
            first = reloaded.errors[0].format()
            raise ValueError(
                f"Migrated project failed Schema {plan.to_version} validation: {first}"
            )
        if reloaded.config.schema_version != plan.to_version:
            raise ValueError(f"Migrated source did not declare schema {plan.to_version}.")

    store.commit(plan.original, plan.proposed, verify)
    return backup
