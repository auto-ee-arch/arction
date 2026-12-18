"""Declarative AUTOSAR E2E Profile specification table and batch configuration wizard (NET04)."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from arction.drc.network import occupied_bits
from arction.editor.documents import Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.schema.common import E2EProfile
from arction.schema.interfaces import VALID_CAN_FD_DLCS

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

DataIdScope = Literal["global", "bus", "frame_group"]
ReceiverPolicy = Literal["strict", "monitor", "pass_through"]
ForwardingMode = Literal["terminate", "pass_through"]


@dataclass(frozen=True)
class E2EProfileSpec:
    """Authoritative bit-layout specification for an AUTOSAR E2E Profile."""

    profile: E2EProfile
    min_dlc: int
    crc_bits: int
    crc_start_bit: int
    crc_datatype: str
    counter_bits: int
    counter_start_bit: int
    counter_datatype: str
    payload_start_bit: int
    byte_order: Literal["intel", "motorola"] = "intel"


E2E_PROFILE_SPECS: dict[E2EProfile, E2EProfileSpec] = {
    E2EProfile.PROFILE_01: E2EProfileSpec(
        profile=E2EProfile.PROFILE_01,
        min_dlc=2,
        crc_bits=8,
        crc_start_bit=0,
        crc_datatype="uint8",
        counter_bits=4,
        counter_start_bit=8,
        counter_datatype="uint8",
        payload_start_bit=16,
    ),
    E2EProfile.PROFILE_04: E2EProfileSpec(
        profile=E2EProfile.PROFILE_04,
        min_dlc=12,
        crc_bits=32,
        crc_start_bit=64,
        crc_datatype="uint32",
        counter_bits=16,
        counter_start_bit=16,
        counter_datatype="uint16",
        payload_start_bit=96,
    ),
    E2EProfile.PROFILE_05: E2EProfileSpec(
        profile=E2EProfile.PROFILE_05,
        min_dlc=4,
        crc_bits=16,
        crc_start_bit=0,
        crc_datatype="uint16",
        counter_bits=8,
        counter_start_bit=16,
        counter_datatype="uint8",
        payload_start_bit=24,
    ),
    E2EProfile.PROFILE_11: E2EProfileSpec(
        profile=E2EProfile.PROFILE_11,
        min_dlc=2,
        crc_bits=8,
        crc_start_bit=0,
        crc_datatype="uint8",
        counter_bits=4,
        counter_start_bit=8,
        counter_datatype="uint8",
        payload_start_bit=16,
    ),
}


def _copy(data: Record) -> Record:
    return json.loads(json.dumps(data, ensure_ascii=False))  # type: ignore[no-any-return]


def _frame_scope_key(
    frame_id: str,
    scope: DataIdScope,
    frame_to_bus: dict[str, str],
    frame_to_group: dict[str, str],
) -> str:
    if scope == "global":
        return "global"
    if scope == "frame_group":
        return frame_to_group.get(frame_id, frame_id)
    return frame_to_bus.get(frame_id, "__unbound__")


def _discover_target_frames(
    session: ProjectSession,
    explicit_frame_ids: list[str] | None,
    forwarding_mode: ForwardingMode,
) -> list[str]:
    sig_rows = {r["id"]: r for r in session.rows if r["kind"] == "signals"}
    frame_rows = {r["id"]: r for r in session.rows if r["kind"] == "frames"}
    if explicit_frame_ids is not None:
        unknown = [fid for fid in explicit_frame_ids if fid not in frame_rows]
        if unknown:
            raise ValueError(f"Unknown frame(s): {', '.join(unknown)}")
        targets = list(dict.fromkeys(explicit_frame_ids))
    else:
        targets = []
        for fid, frow in sorted(frame_rows.items()):
            sigs = frow["data"].get("signals") or []
            has_safety = any(
                str(
                    sig_rows.get(str(m.get("signal_ref", "")), {})
                    .get("data", {})
                    .get("asil", "QM")
                )
                != "QM"
                or str(
                    sig_rows.get(str(m.get("signal_ref", "")), {})
                    .get("data", {})
                    .get("e2e_profile", "NONE")
                )
                != "NONE"
                for m in sigs
                if isinstance(m, dict)
            )
            if has_safety or str(frow["data"].get("asil", "QM")) != "QM":
                targets.append(fid)

    if forwarding_mode == "terminate":
        # Include gateway-forwarded target frames carrying any safety signal / target frame
        target_set = set(targets)
        safety_sigs = {
            sid
            for sid, r in sig_rows.items()
            if str(r["data"].get("asil", "QM")) != "QM"
            or str(r["data"].get("e2e_profile", "NONE")) != "NONE"
        }
        for row in session.rows:
            if row["kind"] != "signal_routings":
                continue
            rdata = row["data"]
            tf = rdata.get("target_frame_ref")
            if not isinstance(tf, str) or tf not in frame_rows or tf in target_set:
                continue
            if (
                rdata.get("frame_ref") in target_set
                or rdata.get("signal_ref") in safety_sigs
            ):
                targets.append(tf)
                target_set.add(tf)
    return targets


def _plan_batch_e2e(session: ProjectSession, params: Record) -> tuple[list[Record], Record]:
    """Compute preview and batch_rows for batch E2E configuration without mutating state."""
    profile_raw = str(params.get("profile") or "PROFILE_01")
    try:
        profile = E2EProfile(profile_raw)
    except ValueError as exc:
        raise ValueError(f"Unsupported E2E profile {profile_raw!r}.") from exc
    if profile not in E2E_PROFILE_SPECS:
        raise ValueError(f"E2E profile {profile.value!r} cannot be used for protection.")
    spec = E2E_PROFILE_SPECS[profile]

    scope_raw = str(params.get("data_id_scope") or "bus")
    if scope_raw not in ("global", "bus", "frame_group"):
        raise ValueError(f"Invalid data_id_scope {scope_raw!r}.")
    scope: DataIdScope = scope_raw  # type: ignore[assignment]

    recv_raw = str(params.get("receiver_policy") or "strict")
    if recv_raw not in ("strict", "monitor", "pass_through"):
        raise ValueError(f"Invalid receiver_policy {recv_raw!r}.")
    receiver_policy: ReceiverPolicy = recv_raw  # type: ignore[assignment]

    fwd_raw = str(params.get("forwarding_mode") or "terminate")
    if fwd_raw not in ("terminate", "pass_through"):
        raise ValueError(f"Invalid forwarding_mode {fwd_raw!r}.")
    forwarding_mode: ForwardingMode = fwd_raw  # type: ignore[assignment]

    raw_frame_ids = params.get("frame_ids")
    explicit_ids: list[str] | None = (
        [str(x) for x in raw_frame_ids] if isinstance(raw_frame_ids, list) else None
    )
    target_frame_ids = _discover_target_frames(session, explicit_ids, forwarding_mode)

    data_id_start = int(params.get("data_id_start", 1))
    if data_id_start < 0:
        raise ValueError("data_id_start must be >= 0.")
    raw_map = params.get("data_id_map") or {}
    data_id_map: dict[str, int] = {
        str(k): int(v) for k, v in raw_map.items() if isinstance(v, int) and not isinstance(v, bool)
    }
    repack_payload = bool(params.get("repack_payload", True))

    sig_rows = {r["id"]: r for r in session.rows if r["kind"] == "signals"}
    frame_rows = {r["id"]: r for r in session.rows if r["kind"] == "frames"}
    sig_file = next(
        (r["file"] for r in session.rows if r["kind"] == "signals"),
        "interfaces/signals.yaml",
    )

    frame_to_bus: dict[str, str] = {}
    for row in session.rows:
        if row["kind"] == "communication_bindings":
            fb = row["data"].get("frame_binding")
            if isinstance(fb, dict) and isinstance(fb.get("frame_ref"), str):
                frame_to_bus.setdefault(fb["frame_ref"], str(fb.get("bus_ref", "__unbound__")))

    frame_to_group: dict[str, str] = {}
    for fid, frow in frame_rows.items():
        sigs = frow["data"].get("signals") or []
        pdu_ids = [str(m["pdu_id"]) for m in sigs if isinstance(m, dict) and m.get("pdu_id")]
        if pdu_ids:
            frame_to_group[fid] = pdu_ids[0]
    for row in session.rows:
        if row["kind"] == "signal_routings":
            rf = row["data"].get("frame_ref")
            tf = row["data"].get("target_frame_ref")
            if isinstance(rf, str) and isinstance(tf, str):
                grp = frame_to_group.get(rf, f"grp:{rf}")
                frame_to_group.setdefault(rf, grp)
                frame_to_group.setdefault(tf, grp)

    # Track Data IDs already used by non-target frames in each scope
    target_set = set(target_frame_ids)
    used_data_ids: dict[str, dict[int, str]] = {}
    for fid, frow in frame_rows.items():
        if fid in target_set:
            continue
        e2e = frow["data"].get("e2e_protection")
        if isinstance(e2e, dict) and isinstance(e2e.get("data_id"), int):
            skey = _frame_scope_key(fid, scope, frame_to_bus, frame_to_group)
            used_data_ids.setdefault(skey, {})[int(e2e["data_id"])] = fid

    batch_rows: list[Record] = []
    created_sig_ids: set[str] = set()
    updated_sig_ids: set[str] = set()
    conflicts: list[str] = []
    frame_plans: list[Record] = []
    schema_ver = str(session.rows[0]["data"].get("schema_version", "1.0"))

    next_auto_id = data_id_start

    for fid in target_frame_ids:
        frow = frame_rows[fid]
        fdata = _copy(frow["data"])
        dlc = int(fdata.get("dlc", 8))
        bus_type = str(fdata.get("bus_type", "CAN"))
        if dlc < spec.min_dlc:
            conflicts.append(
                f"Frame '{fid}' dlc={dlc} is smaller than minimum dlc={spec.min_dlc} "
                f"required by {profile.value}."
            )
            continue

        skey = _frame_scope_key(fid, scope, frame_to_bus, frame_to_group)
        existing_e2e = fdata.get("e2e_protection")
        if fid in data_id_map:
            chosen_did = data_id_map[fid]
        elif isinstance(existing_e2e, dict) and isinstance(existing_e2e.get("data_id"), int):
            chosen_did = int(existing_e2e["data_id"])
        else:
            scope_used = used_data_ids.get(skey, {})
            while next_auto_id in scope_used:
                next_auto_id += 1
            chosen_did = next_auto_id
            next_auto_id += 1

        # Reject duplicate Data ID collisions in the selected scope (NET04-AC2)
        scope_bucket = used_data_ids.setdefault(skey, {})
        if chosen_did in scope_bucket and scope_bucket[chosen_did] != fid:
            conflicts.append(
                f"Data ID {chosen_did} collision in scope '{scope}' ({skey}): "
                f"frame '{fid}' conflicts with '{scope_bucket[chosen_did]}'."
            )
            continue
        scope_bucket[chosen_did] = fid

        slug = fid.removeprefix("frm:")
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

        reused_crc = crc_id in sig_rows
        reused_cnt = cnt_id in sig_rows

        if not reused_crc and crc_id not in created_sig_ids:
            batch_rows.append(
                {
                    "create": True,
                    "kind": "signals",
                    "file": sig_file,
                    "data": {
                        "id": crc_id,
                        "name": f"{fdata.get('name', slug)}_E2E_CRC",
                        "datatype": spec.crc_datatype,
                        "bit_length": spec.crc_bits,
                        "asil": "QM",
                        "e2e_profile": "NONE",
                    },
                }
            )
            created_sig_ids.add(crc_id)

        if not reused_cnt and cnt_id not in created_sig_ids:
            batch_rows.append(
                {
                    "create": True,
                    "kind": "signals",
                    "file": sig_file,
                    "data": {
                        "id": cnt_id,
                        "name": f"{fdata.get('name', slug)}_E2E_Counter",
                        "datatype": spec.counter_datatype,
                        "bit_length": spec.counter_bits,
                        "asil": "QM",
                        "e2e_profile": "NONE",
                    },
                }
            )
            created_sig_ids.add(cnt_id)

        mappings = [m for m in (fdata.get("signals") or []) if isinstance(m, dict)]
        by_sref = {str(m.get("signal_ref")): m for m in mappings}

        # Check if frame is already validly protected with same settings (idempotency NET04-AC3)
        crc_present = crc_id in by_sref
        cnt_present = cnt_id in by_sref

        crc_bits_set = set(occupied_bits(spec.crc_start_bit, spec.crc_bits, spec.byte_order))
        cnt_bits_set = set(
            occupied_bits(spec.counter_start_bit, spec.counter_bits, spec.byte_order)
        )
        header_bits = crc_bits_set | cnt_bits_set
        max_bits = dlc * 8

        # Build updated mappings: place CRC & Counter at profile offsets if not already packed
        new_mappings: list[Record] = []
        if crc_present:
            new_mappings.append(_copy(by_sref[crc_id]))
        else:
            new_mappings.append(
                {
                    "signal_ref": crc_id,
                    "start_bit": spec.crc_start_bit,
                    "byte_order": spec.byte_order,
                }
            )
        if cnt_present:
            new_mappings.append(_copy(by_sref[cnt_id]))
        else:
            new_mappings.append(
                {
                    "signal_ref": cnt_id,
                    "start_bit": spec.counter_start_bit,
                    "byte_order": spec.byte_order,
                }
            )

        occupied: set[int] = set()
        for hdr in new_mappings:
            h_sref = str(hdr["signal_ref"])
            h_len = spec.crc_bits if h_sref == crc_id else spec.counter_bits
            h_order: Literal["intel", "motorola"] = (
                "intel" if hdr.get("byte_order") == "intel" else "motorola"
            )
            occupied.update(occupied_bits(int(hdr["start_bit"]), h_len, h_order))

        # Keep/repack payload signals starting at spec.payload_start_bit when overlapping header
        payload_conflict = False
        for m in mappings:
            sref = str(m.get("signal_ref", ""))
            if sref in {crc_id, cnt_id}:
                continue
            m_copy = _copy(m)
            blen = int(sig_rows.get(sref, {}).get("data", {}).get("bit_length", 8))
            m_order: Literal["intel", "motorola"] = (
                "intel" if m_copy.get("byte_order") == "intel" else "motorola"
            )
            cur_bits = set(occupied_bits(int(m_copy.get("start_bit", 0)), blen, m_order))
            if cur_bits & occupied or any(b >= max_bits for b in cur_bits):
                if bool(m_copy.get("locked", False)) or not repack_payload:
                    conflicts.append(
                        f"Frame '{fid}' signal '{sref}' collides with {profile.value} header "
                        "and cannot be moved (locked or repack_payload=false)."
                    )
                    payload_conflict = True
                    break
                # Find first free slot at or after spec.payload_start_bit
                placed_bit: int | None = None
                for cand in range(spec.payload_start_bit, max_bits):
                    c_bits = occupied_bits(cand, blen, m_order)
                    if all(0 <= b < max_bits and b not in occupied for b in c_bits):
                        placed_bit = cand
                        break
                if placed_bit is None:
                    min_req = max(dlc + 2, spec.min_dlc)
                    if bus_type == "CAN_FD":
                        min_req = next(
                            (d for d in sorted(VALID_CAN_FD_DLCS) if d >= min_req), 64
                        )
                    conflicts.append(
                        f"Frame '{fid}' has insufficient free bits to pack '{sref}' alongside "
                        f"{profile.value} header (dlc={dlc}; try dlc >= {min_req})."
                    )
                    payload_conflict = True
                    break
                m_copy["start_bit"] = placed_bit
                cur_bits = set(occupied_bits(placed_bit, blen, m_order))
            occupied.update(cur_bits)
            new_mappings.append(m_copy)

        if payload_conflict:
            continue

        # Ensure safety payload signals in this frame declare matching e2e_profile
        for m in new_mappings:
            sref = str(m.get("signal_ref", ""))
            if sref in {crc_id, cnt_id} or sref not in sig_rows or sref in updated_sig_ids:
                continue
            srow = sig_rows[sref]
            if str(srow["data"].get("asil", "QM")) != "QM" and (
                str(srow["data"].get("e2e_profile", "NONE")) != profile.value
            ):
                sdata = _copy(srow["data"])
                sdata["e2e_profile"] = profile.value
                batch_rows.append(
                    {"id": srow["id"], "kind": "signals", "file": srow["file"], "data": sdata}
                )
                updated_sig_ids.add(sref)

        e2e_payload: Record = {
            "profile": profile.value,
            "data_id": chosen_did,
            "crc_signal_ref": crc_id,
            "counter_signal_ref": cnt_id,
        }
        if schema_ver != "1.2":
            e2e_payload["data_id_scope"] = scope
            e2e_payload["receiver_policy"] = receiver_policy
            e2e_payload["forwarding_mode"] = forwarding_mode

        fdata["e2e_protection"] = e2e_payload
        fdata["signals"] = new_mappings

        # Only enqueue frame update when something actually changed (idempotency NET04-AC3)
        changed_frame = json.dumps(fdata, sort_keys=True) != json.dumps(
            frow["data"], sort_keys=True
        )
        if changed_frame:
            batch_rows.append(
                {"id": frow["id"], "kind": "frames", "file": frow["file"], "data": fdata}
            )

        frame_plans.append(
            {
                "frame_id": fid,
                "profile": profile.value,
                "data_id": chosen_did,
                "data_id_scope": scope,
                "crc_signal_ref": crc_id,
                "counter_signal_ref": cnt_id,
                "reused_crc": reused_crc,
                "reused_counter": reused_cnt,
                "changed": changed_frame,
                "header_bits": sorted(header_bits),
                "signals": new_mappings,
            }
        )

    diff_text, changes = _simulate_batch_diff(session, batch_rows) if batch_rows else ("", [])
    report: Record = {
        "applied": False,
        "profile": profile.value,
        "data_id_scope": scope,
        "receiver_policy": receiver_policy,
        "forwarding_mode": forwarding_mode,
        "target_frame_count": len(target_frame_ids),
        "changed_count": len(batch_rows),
        "frames": frame_plans,
        "conflicts": conflicts,
        "changes": changes,
        "diff": diff_text,
    }
    return batch_rows, report


def preview_batch_e2e(session: ProjectSession, params: Record) -> Record:
    """Preview batch E2E protection configuration without modifying session state (NET04)."""
    _, report = _plan_batch_e2e(session, params)
    return report


def apply_batch_e2e(session: ProjectSession, params: Record) -> Record:
    """Apply batch E2E protection atomically via project.batch (single undo step, NET04)."""
    session._require_writable()
    batch_rows, report = _plan_batch_e2e(session, params)
    if report["conflicts"]:
        raise ValueError(str(report["conflicts"][0]))
    if batch_rows:
        state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
    else:
        state = session.state()
    return {**report, "applied": True, "state": state}
