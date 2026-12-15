"""Plan and explicitly apply a recoverable, in-place legacy schema upgrade."""

from __future__ import annotations

import hashlib
import json
import shutil
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from arction.core.loader import load_project
from arction.editor.documents import Record, parse, render
from arction.editor.persistence import Sources, Store, differences, read_sources
from arction.exporters.bundle import write_sha256_manifest
from arction.schema.architecture_resources import ChannelType
from arction.schema.common import parse_port_ref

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

    @property
    def changed_files(self) -> list[str]:
        return differences(self.original, self.proposed)

    def report(self) -> Record:
        return {
            "from_version": self.from_version,
            "to_version": "1.2",
            "changed_files": self.changed_files,
            "removed": self.removed,
            "replacements": self.replacements,
            "warnings": self.warnings,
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


def _strip(doc: Record) -> list[str]:
    removed: list[str] = []

    def remove(row: object, prefix: str, *fields: str) -> None:
        if isinstance(row, dict):
            for attr in fields:
                if attr in row:
                    removed.append(prefix + attr)
                    del row[attr]

    remove(doc, "", "harnesses", "pinout_mappings")
    for i, ecu in _rows(doc, "ecus"):
        scope = f"ecus.{i}."
        remove(ecu, scope, "connectors")
        for power_field in ("power_in", "power_in_redundant"):
            remove(ecu.get(power_field), scope + power_field + ".", "connector_id", "pin")
        for j, port in _rows(ecu, "ethernet_ports"):
            remove(port, scope + f"ethernet_ports.{j}.", "connector_id", "pins")
    for i, link in _rows(doc, "ethernet_links"):
        remove(link, f"ethernet_links.{i}.", "harness_ref")
    for i, domain in _rows(doc, "power_domains"):
        for j, channel in _rows(domain, "channels"):
            remove(channel, f"power_domains.{i}.channels.{j}.", "wire_gauge_mm2", "output_terminal")
    return removed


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
    all_ids = {
        row["id"]
        for doc in items
        for key in doc
        for _, row in _rows(doc, key)
        if isinstance(row.get("id"), str)
    }
    for file_name, doc, mapping in mappings:
        try:
            identifier, ref, ecu_ref = (mapping[k] for k in ("id", "logical_ref", "ecu_ref"))
            component_id, direction, port_name = parse_port_ref(ref)
            role = mapping.get("expected_role")
            if not isinstance(role, str):
                raise ValueError
            kind = ROLES[role]
            if kind.direction != direction or not _is_universal_variants(mapping.get("variants")):
                raise ValueError
            (ecu,) = [row for row in ecus if row.get("id") == ecu_ref]
            (component,) = [row for row in components if row.get("id") == component_id]
            (port,) = [
                p for _, p in _rows(component, "inputs" if direction == "in" else "outputs")
                if p.get("name") == port_name and p.get("hardware_io") == kind
            ]
            if (
                not _is_universal_variants(port.get("variants"))
                or not _is_universal_variants(component.get("variants"))
                or not _is_universal_variants(ecu.get("variants"))
            ):
                raise ValueError
            (allocation,) = [row for row in software if row.get("component_ref") == component_id]
            if allocation.get("ecu_ref") != ecu_ref or not _is_universal_variants(
                allocation.get("variants")
            ):
                raise ValueError
            (connector,) = [
                row for _, row in _rows(ecu, "connectors")
                if row.get("id") == mapping.get("connector_id")
            ]
            (pin,) = [
                row for _, row in _rows(connector, "pins")
                if row.get("pin") == mapping.get("pin")
                and row.get("role") == mapping["expected_role"]
            ]
            (channel,) = [
                row for _, row in _rows(ecu, "hardware_channels")
                if row.get("channel_type") == kind and row.get("name") == pin.get("pin")
            ]
            if sum(
                1 for _, _, candidate in mappings
                if candidate.get("logical_ref") == ref
                or all(
                    candidate.get(k) == mapping.get(k) for k in ("ecu_ref", "connector_id", "pin")
                )
            ) != 1:
                raise ValueError
            if any(
                alloc.get("port_ref") == ref
                or (alloc.get("ecu_ref") == ecu_ref and alloc.get("channel") == channel["name"])
                for alloc in occupied
            ):
                raise ValueError
            new_id = "alloc:" + identifier.split(":", 1)[1]
            if new_id in all_ids:
                raise ValueError
            allocation = {
                "id": new_id,
                "name": mapping.get("name") or f"{ref} -> {ecu_ref}.{channel['name']}",
                "ecu_ref": ecu_ref,
                "port_ref": ref,
                "channel_type": kind.value,
                "channel": channel["name"],
            }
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
                    "channel": channel["name"],
                }
            )
        except (ValueError, KeyError, TypeError, IndexError, AttributeError):
            warnings.append(
                f"Archived pinout {mapping.get('id', '(unnamed)')} "
                "without inferring an I/O allocation."
            )
    return warnings, replacements


def preview_migration(root: Path) -> MigrationPlan:
    root = root.resolve(strict=True)
    if root.is_file() and root.name == "arction.yaml":
        root = root.parent
    original = read_sources(root)
    documents = {name: parse(text) for name, text in original.items()}
    config = documents["arction.yaml"]
    version = config.get("schema_version", "1.0")
    if version not in ("1.0", "1.1"):
        raise ValueError(f"Cannot migrate schema {version!r}; expected 1.0 or 1.1.")
    before = {name: render(doc, original[name]) for name, doc in documents.items()}
    config["schema_version"] = "1.2"
    warnings, io_replacements = _convert_io(documents)
    removed = {}
    for name, doc in documents.items():
        fields = _strip(doc)
        if fields:
            removed[name] = fields
            warnings.append(f"Archived legacy electrical data from {name}.")
    stage_replacements = _stage(documents)
    proposed = {}
    for name, doc in documents.items():
        result = render(doc, original[name])
        proposed[name] = original[name] if before[name] == result else result
    return MigrationPlan(
        root,
        version,
        original,
        proposed,
        removed,
        warnings,
        [*io_replacements, *stage_replacements],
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
    store = Store(plan.root)
    if store.journal.exists() or store.snapshot.exists():
        raise ValueError(
            "Resolve workspace recovery and save or discard any drafts before migration."
        )
    backup_root = plan.root.with_name(plan.root.name + "-backups")
    if backup_root.is_symlink() or backup_root.resolve() != backup_root:
        raise ValueError("Linked backup locations are not supported.")
    timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    backup = backup_root / f"pre-schema-1.2-{timestamp}-{uuid4().hex[:8]}"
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
        documents = {name: parse(text) for name, text in sources.items()}
        if documents["arction.yaml"].get("schema_version") != "1.2":
            raise ValueError("Migrated source did not declare schema 1.2.")
        if any(_strip(doc) for doc in documents.values()):
            raise ValueError("Migrated source retained detailed electrical data.")
        reloaded = load_project(plan.root, sources=sources)
        if reloaded.errors:
            first = reloaded.errors[0].format()
            raise ValueError(f"Migrated project failed Schema 1.2 validation: {first}")

    store.commit(plan.original, plan.proposed, verify)
    return backup
