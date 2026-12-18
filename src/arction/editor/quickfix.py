"""Previewable, safe diagnostic Quick-Fixes executed atomically via project.batch (VAL03)."""

from __future__ import annotations

import contextlib
import copy
import difflib
import ipaddress
import json
from typing import TYPE_CHECKING

from arction.editor.documents import Record, entities, parse, render
from arction.schema.common import E2EProfile

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession


def _find_issue(session: ProjectSession, issue_key: str) -> Record:
    for collection in (session.report.issues, session.report.release_blockers):
        for issue in collection:
            if issue.get("issue_key") == issue_key:
                return issue
    raise ValueError(f"Diagnostic '{issue_key}' not found in current revision.")


def _row_by_id(session: ProjectSession, entity_id: str) -> Record:
    row = next((r for r in session.rows if r["id"] == entity_id), None)
    if row is None:
        raise ValueError(f"Entity '{entity_id}' not found in project sources.")
    return row


def _deep_copy_data(data: Record) -> Record:
    return json.loads(json.dumps(data, ensure_ascii=False))  # type: ignore[no-any-return]


def _next_free_bit(frame_data: Record, sig_lengths: dict[str, int], width: int) -> int:
    dlc = int(frame_data.get("dlc", 8))
    max_bits = dlc * 8
    occupied: set[int] = set()
    for mapping in frame_data.get("signals", []) or []:
        if not isinstance(mapping, dict):
            continue
        start = int(mapping.get("start_bit", 0))
        sref = str(mapping.get("signal_ref", ""))
        length = sig_lengths.get(sref, 8)
        occupied.update(range(start, start + length))
    for bit in range(0, max_bits - width + 1, 8):
        if all(b not in occupied for b in range(bit, bit + width)):
            return bit
    for bit in range(0, max_bits - width + 1):
        if all(b not in occupied for b in range(bit, bit + width)):
            return bit
    raise ValueError(f"Frame has insufficient free payload bits for a {width}-bit E2E helper.")


def _next_free_private_ip(session: ProjectSession, subnet_octet: int = 10) -> str:
    used: set[str] = set()
    for row in session.rows:
        if row["kind"] == "ecus":
            ip_val = row["data"].get("ip_address")
            if isinstance(ip_val, str) and ip_val.strip():
                with contextlib.suppress(ValueError):
                    used.add(str(ipaddress.ip_address(ip_val.strip())))
    third = max(0, min(254, subnet_octet))
    for host in range(10, 250):
        candidate = f"10.0.{third}.{host}"
        if candidate not in used:
            return candidate
    raise ValueError("No free private IPv4 address available in 10.0.x.0/24.")


def _build_fix_batch(
    session: ProjectSession,
    issue: Record,
    fix_id: str,
) -> tuple[list[Record], str, list[str]]:
    """Return `(batch_rows, summary, warnings)` without mutating session state."""
    warnings: list[str] = []
    entity_id = str(issue.get("id") or "")

    if fix_id == "set_signal_e2e_profile":
        row = _row_by_id(session, entity_id)
        data = _deep_copy_data(row["data"])
        data["e2e_profile"] = "PROFILE_01"
        return (
            [{"id": row["id"], "kind": row["kind"], "file": row["file"], "data": data}],
            f"Assign e2e_profile=PROFILE_01 to signal '{entity_id}'.",
            warnings,
        )

    if fix_id in {"add_frame_e2e_protection", "pack_frame_e2e_signals"}:
        frame_row = _row_by_id(session, entity_id)
        frame_data = _deep_copy_data(frame_row["data"])
        sig_rows = {r["id"]: r for r in session.rows if r["kind"] == "signals"}
        sig_lengths = {sid: int(r["data"].get("bit_length", 8)) for sid, r in sig_rows.items()}
        sig_file = next(
            (r["file"] for r in session.rows if r["kind"] == "signals"),
            "interfaces/signals.yaml",
        )

        # Determine target profile from first safety signal in frame or existing e2e_protection
        existing_e2e = frame_data.get("e2e_protection")
        profile = E2EProfile.PROFILE_01
        if isinstance(existing_e2e, dict) and existing_e2e.get("profile"):
            profile = E2EProfile(str(existing_e2e["profile"]))
        else:
            for m in frame_data.get("signals", []) or []:
                srow = sig_rows.get(str(m.get("signal_ref", "")))
                if srow and srow["data"].get("e2e_profile", "NONE") != "NONE":
                    profile = E2EProfile(str(srow["data"]["e2e_profile"]))
                    break

        crc_bits, cnt_bits = {
            E2EProfile.PROFILE_01: (8, 4),
            E2EProfile.PROFILE_04: (32, 16),
            E2EProfile.PROFILE_05: (16, 8),
            E2EProfile.PROFILE_11: (8, 4),
        }.get(profile, (8, 4))

        slug = entity_id.removeprefix("frm:")
        crc_id = (
            str(existing_e2e["crc_signal_ref"])
            if isinstance(existing_e2e, dict) and existing_e2e.get("crc_signal_ref")
            else f"sig:{slug}_e2e_crc"
        )
        cnt_id = (
            str(existing_e2e["counter_signal_ref"])
            if isinstance(existing_e2e, dict) and existing_e2e.get("counter_signal_ref")
            else f"sig:{slug}_e2e_cnt"
        )

        batch: list[Record] = []
        if crc_id not in sig_rows:
            batch.append(
                {
                    "create": True,
                    "kind": "signals",
                    "file": sig_file,
                    "data": {
                        "id": crc_id,
                        "name": f"{frame_data.get('name', slug)}_E2E_CRC",
                        "datatype": "uint8" if crc_bits <= 8 else (
                            "uint16" if crc_bits <= 16 else "uint32"
                        ),
                        "bit_length": crc_bits,
                        "asil": "QM",
                        "e2e_profile": "NONE",
                    },
                }
            )
            sig_lengths[crc_id] = crc_bits
        if cnt_id not in sig_rows:
            batch.append(
                {
                    "create": True,
                    "kind": "signals",
                    "file": sig_file,
                    "data": {
                        "id": cnt_id,
                        "name": f"{frame_data.get('name', slug)}_E2E_Counter",
                        "datatype": "uint8" if cnt_bits <= 8 else "uint16",
                        "bit_length": cnt_bits,
                        "asil": "QM",
                        "e2e_profile": "NONE",
                    },
                }
            )
            sig_lengths[cnt_id] = cnt_bits

        mappings = list(frame_data.get("signals", []) or [])
        packed = {str(m.get("signal_ref", "")) for m in mappings if isinstance(m, dict)}
        if crc_id not in packed:
            crc_bit = _next_free_bit(frame_data, sig_lengths, crc_bits)
            mappings.append({"signal_ref": crc_id, "start_bit": crc_bit})
            frame_data["signals"] = mappings
        if cnt_id not in packed:
            cnt_bit = _next_free_bit(frame_data, sig_lengths, cnt_bits)
            mappings.append({"signal_ref": cnt_id, "start_bit": cnt_bit})
            frame_data["signals"] = mappings

        if not isinstance(existing_e2e, dict):
            used_data_ids = {
                int(r["data"]["e2e_protection"]["data_id"])
                for r in session.rows
                if r["kind"] == "frames"
                and isinstance(r["data"].get("e2e_protection"), dict)
                and isinstance(r["data"]["e2e_protection"].get("data_id"), int)
            }
            next_data_id = 1
            while next_data_id in used_data_ids:
                next_data_id += 1
            frame_data["e2e_protection"] = {
                "profile": profile.value,
                "crc_signal_ref": crc_id,
                "counter_signal_ref": cnt_id,
                "data_id": next_data_id,
            }

        batch.append(
            {
                "id": frame_row["id"],
                "kind": frame_row["kind"],
                "file": frame_row["file"],
                "data": frame_data,
            }
        )
        return (
            batch,
            f"Configure {profile.value} e2e_protection with CRC & Counter on '{entity_id}'.",
            warnings,
        )

    if fix_id in {"assign_asil_partition", "segregate_ecu_partitions"}:
        target_alloc = _row_by_id(session, entity_id)
        ecu_ref = str(target_alloc["data"].get("ecu_ref", ""))
        comp_asils = {
            r["id"]: str(r["data"].get("asil", "QM"))
            for r in session.rows
            if r["kind"] == "logical_components"
        }
        ecu_allocs = [
            r
            for r in session.rows
            if r["kind"] == "software_allocations" and r["data"].get("ecu_ref") == ecu_ref
        ]
        target_rows = [target_alloc] if fix_id == "assign_asil_partition" else ecu_allocs
        batch = []
        for alloc_row in target_rows:
            comp_id = str(alloc_row["data"].get("component_ref", ""))
            asil = comp_asils.get(comp_id, "QM")
            part_name = f"part_{asil.lower()}"
            data = _deep_copy_data(alloc_row["data"])
            if (
                data.get("partition") != part_name
                or data.get("partition_asil") != asil
            ):
                data["partition"] = part_name
                data["partition_asil"] = asil
                batch.append(
                    {
                        "id": alloc_row["id"],
                        "kind": alloc_row["kind"],
                        "file": alloc_row["file"],
                        "data": data,
                    }
                )
        if not batch:
            raise ValueError("Selected allocation(s) already declare segregated partitions.")
        warnings.append(
            "Assigned ASIL-segregated partitions without changing component ASIL; "
            "FFI evidence still requires engineering review."
        )
        return (
            batch,
            f"Assign segregated ASIL partition(s) on ECU '{ecu_ref}'.",
            warnings,
        )

    if fix_id == "assign_ecu_ip":
        dep_chain = issue.get("dependency_chain") or []
        ecu_id = entity_id
        if not ecu_id.startswith("ecu:"):
            for link in dep_chain:
                if isinstance(link, dict) and str(link.get("id", "")).startswith("ecu:"):
                    ecu_id = str(link["id"])
                    break
        ecu_row = _row_by_id(session, ecu_id)
        data = _deep_copy_data(ecu_row["data"])
        new_ip = _next_free_private_ip(session, subnet_octet=10)
        data["ip_address"] = new_ip
        return (
            [{"id": ecu_row["id"], "kind": ecu_row["kind"], "file": ecu_row["file"], "data": data}],
            f"Assign unique private IP {new_ip} to ECU '{ecu_id}'.",
            warnings,
        )

    if fix_id == "sync_binding_vlan":
        bind_row = _row_by_id(session, entity_id)
        data = _deep_copy_data(bind_row["data"])
        sb = data.get("service_binding")
        if not isinstance(sb, dict):
            raise ValueError(f"Entity '{entity_id}' does not contain a service_binding.")
        bus_id = str(sb.get("bus_ref", ""))
        bus_row = _row_by_id(session, bus_id)
        vlan_id = bus_row["data"].get("vlan_id")
        if not isinstance(vlan_id, int):
            raise ValueError(f"Bus '{bus_id}' has no integer vlan_id configured.")
        sb["vlan_id"] = vlan_id
        return (
            [
                {
                    "id": bind_row["id"],
                    "kind": bind_row["kind"],
                    "file": bind_row["file"],
                    "data": data,
                }
            ],
            f"Sync service_binding.vlan_id to {vlan_id} matching bus '{bus_id}'.",
            warnings,
        )

    if fix_id == "set_network_physical":
        bus_row = _row_by_id(session, entity_id)
        data = _deep_copy_data(bus_row["data"])
        data["modeling_stage"] = "physical"
        return (
            [{"id": bus_row["id"], "kind": bus_row["kind"], "file": bus_row["file"], "data": data}],
            f"Set modeling_stage='physical' on network '{entity_id}'.",
            warnings,
        )

    raise ValueError(f"Unsupported quick fix '{fix_id}'.")


def _simulate_batch_diff(
    session: ProjectSession, batch_rows: list[Record]
) -> tuple[str, list[Record]]:
    """Simulate a project.batch in memory to build unified diff & structured field changes."""
    docs = {k: parse(v) for k, v in session.sources.items()}
    rows = entities(docs)
    by_id = {r["id"]: r for r in rows}
    changes: list[Record] = []

    for entry in batch_rows:
        is_create = bool(entry.get("create") or not entry.get("id"))
        if is_create:
            changes.append(
                {
                    "action": "create",
                    "id": entry["data"].get("id", ""),
                    "kind": entry["kind"],
                    "file": entry["file"],
                    "after": copy.deepcopy(entry["data"]),
                }
            )
        else:
            prev = by_id.get(entry["id"])
            before_data = _deep_copy_data(prev["data"]) if prev else {}
            changes.append(
                {
                    "action": "update",
                    "id": entry["id"],
                    "kind": entry["kind"],
                    "file": entry["file"],
                    "before": before_data,
                    "after": copy.deepcopy(entry["data"]),
                }
            )
        session._put(docs, by_id, entry, is_create)

    diff_chunks: list[str] = []
    for name, doc in docs.items():
        source = session.sources.get(name, "")
        if name not in session.sources or json.dumps(doc) != json.dumps(parse(source)):
            text = render(doc, source)
            diff_chunks.extend(
                difflib.unified_diff(
                    source.splitlines(True),
                    text.splitlines(True),
                    fromfile="a/" + name,
                    tofile="b/" + name,
                )
            )
    return "".join(diff_chunks), changes


def preview_fix(session: ProjectSession, issue_key: str, fix_id: str) -> Record:
    """Preview a safe diagnostic quick-fix without modifying session state."""
    issue = _find_issue(session, issue_key)
    batch_rows, summary, warnings = _build_fix_batch(session, issue, fix_id)
    diff_text, changes = _simulate_batch_diff(session, batch_rows)
    affected_ids = sorted(
        {
            str(entry.get("id") or entry.get("data", {}).get("id") or "")
            for entry in batch_rows
            if entry.get("id") or entry.get("data", {}).get("id")
        }
    )
    return {
        "issue_key": issue_key,
        "fix_id": fix_id,
        "summary": summary,
        "changes": changes,
        "diff": diff_text,
        "affected_ids": affected_ids,
        "warnings": warnings,
    }


def apply_fix(session: ProjectSession, issue_key: str, fix_id: str) -> Record:
    """Apply a previewed diagnostic quick-fix atomically via project.batch (single undo)."""
    session._require_writable()
    issue = _find_issue(session, issue_key)
    batch_rows, summary, warnings = _build_fix_batch(session, issue, fix_id)
    affected_ids = sorted(
        {
            str(entry.get("id") or entry.get("data", {}).get("id") or "")
            for entry in batch_rows
            if entry.get("id") or entry.get("data", {}).get("id")
        }
    )
    state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
    return {
        "applied": True,
        "issue_key": issue_key,
        "fix_id": fix_id,
        "summary": summary,
        "affected_ids": affected_ids,
        "warnings": warnings,
        "state": state,
    }
