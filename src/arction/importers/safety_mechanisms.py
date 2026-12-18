"""Safety mechanism importer (SAF03-AC1/AC2, ADR 0040).

Sources:

* ``project`` - entity descriptions containing ``SMxx [fm:...] text`` segments (several
  segments per description are separated by `` | ``);
* ``markdown`` - review tables whose rows start with ``|SMxx|`` (failure-mode IDs in
  backticks, last cell = detection and disposition requirement);
* ``csv`` / ``json`` - ``code``, ``failure_mode_ids``, ``text`` (or ``original_text``),
  optional ``name``, ``protected_element_refs``, ``description``.

Every record keeps its exact code and original text. Codes seen more than once are merged
(``failure_mode_ids`` are unioned, many-to-many) and reported as duplicates. Planning is
pure: callers decide how to persist the resulting rows.
"""

from __future__ import annotations

import csv
import io
import json
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

SOURCES = ("project", "markdown", "csv", "json")
_FM_PATTERN = r"fm:[a-z0-9_.:-]+::[a-z][a-z0-9_]*"
_FM_RE = re.compile(_FM_PATTERN)
_FM_STRICT = re.compile(rf"^{_FM_PATTERN}$")
_CODE_RE = re.compile(r"^([A-Z]+)(\d+)$")
_SEGMENT_RE = re.compile(
    r"(?<![A-Za-z0-9])(?P<code>SM\d+)\s*\[(?P<fms>[^\]]*)\]\s*(?P<text>.*?)"
    r"(?=\s+\|\s+|$)",
    re.DOTALL,
)
_MAX_NAME = 120


@dataclass(frozen=True)
class MechanismRecord:
    """One occurrence of a mechanism code in a source."""

    code: str
    failure_mode_ids: tuple[str, ...]
    original_text: str
    source_ref: str
    owner_ref: str | None = None
    name: str = ""
    description: str = ""
    protected_element_refs: tuple[str, ...] = ()


@dataclass
class MergedMechanism:
    code: str
    failure_mode_ids: list[str] = field(default_factory=list)
    original_text: str = ""
    name: str = ""
    description: str = ""
    owner_refs: list[str] = field(default_factory=list)
    protected_candidates: list[str] = field(default_factory=list)
    source_refs: list[str] = field(default_factory=list)


def code_sort_key(code: str) -> tuple[str, int, str]:
    match = _CODE_RE.match(code)
    return (match.group(1), int(match.group(2)), code) if match else (code, 0, code)


def _english(text: str) -> str:
    return text.split(" / ", 1)[0].strip()


def default_name(code: str, text: str) -> str:
    base = _english(text) or code
    if len(base) > _MAX_NAME:
        base = base[: _MAX_NAME - 1].rstrip() + "…"
    return base


def entity_of_failure_mode(fm_id: str) -> str | None:
    """``fm:bus.lin_3::bus_off`` -> ``bus:lin_3`` (inverse of ``make_failure_mode_id``)."""
    body = fm_id.removeprefix("fm:").split("::", 1)[0]
    prefix, sep, rest = body.partition(".")
    return f"{prefix}:{rest}" if sep and rest else None


# --------------------------------------------------------------------------------------
# Parsers
# --------------------------------------------------------------------------------------


def scan_descriptions(entries: Iterable[tuple[str, str]]) -> list[MechanismRecord]:
    """Scan ``(entity_id, description)`` pairs for ``SMxx [fm:...] text`` segments."""
    records: list[MechanismRecord] = []
    for entity_id, description in entries:
        if not isinstance(description, str) or "SM" not in description:
            continue
        for match in _SEGMENT_RE.finditer(description):
            fms = tuple(_FM_RE.findall(match.group("fms")))
            text = match.group("text").strip()
            records.append(
                MechanismRecord(
                    code=match.group("code"),
                    failure_mode_ids=fms,
                    original_text=text,
                    source_ref=entity_id,
                    owner_ref=entity_id,
                )
            )
    return records


def _cells(line: str) -> list[str]:
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|"):
        body = body[:-1]
    return [c.strip() for c in body.split("|")]


def parse_markdown(text: str, *, source: str = "markdown") -> list[MechanismRecord]:
    """Parse table rows whose first cell is a mechanism code (``|SM01|...|``)."""
    records: list[MechanismRecord] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        if not line.lstrip().startswith("|"):
            continue
        cells = _cells(line)
        if len(cells) < 2 or not re.fullmatch(r"SM\d+", cells[0]):
            continue
        fms = tuple(dict.fromkeys(_FM_RE.findall(line)))
        element = re.split(r"<br\s*/?>", cells[1])[0].strip().strip("`")
        middle = [c for c in cells[2:-1] if c]
        original = cells[-1] if len(cells) > 2 else ""
        description = " | ".join(middle)
        records.append(
            MechanismRecord(
                code=cells[0],
                failure_mode_ids=fms,
                original_text=original,
                source_ref=f"{source}:{lineno}",
                name=f"{element}: {default_name(cells[0], original)}" if element else "",
                description=description,
            )
        )
    return records


def _split_list(value: Any) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, list):
        return tuple(str(v).strip() for v in value if str(v).strip())
    return tuple(v for v in re.split(r"[;,\s]+", str(value)) if v)


def _record_from_mapping(row: Mapping[str, Any], source_ref: str) -> MechanismRecord:
    code = str(row.get("code") or "").strip()
    if not code:
        raise ValueError(f"{source_ref}: missing 'code'")
    text = row.get("original_text", row.get("text", ""))
    return MechanismRecord(
        code=code,
        failure_mode_ids=_split_list(row.get("failure_mode_ids")),
        original_text=str(text or ""),
        source_ref=source_ref,
        name=str(row.get("name") or ""),
        description=str(row.get("description") or ""),
        protected_element_refs=_split_list(row.get("protected_element_refs")),
    )


def parse_csv(text: str, *, source: str = "csv") -> list[MechanismRecord]:
    reader = csv.DictReader(io.StringIO(text))
    if reader.fieldnames is None or "code" not in reader.fieldnames:
        raise ValueError("CSV mechanism import needs a header row with a 'code' column.")
    return [
        _record_from_mapping(row, f"{source}:{index}")
        for index, row in enumerate(reader, start=2)
        if any((v or "").strip() for v in row.values())
    ]


def parse_json(text: str, *, source: str = "json") -> list[MechanismRecord]:
    try:
        raw = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON mechanism list: {exc}") from exc
    if isinstance(raw, dict):
        raw = raw.get("safety_mechanisms", raw.get("mechanisms"))
    if not isinstance(raw, list) or not all(isinstance(r, dict) for r in raw):
        raise ValueError("JSON mechanism import expects a list of objects with 'code'.")
    return [_record_from_mapping(r, f"{source}[{i}]") for i, r in enumerate(raw)]


# --------------------------------------------------------------------------------------
# Planning
# --------------------------------------------------------------------------------------


def expected_codes_from(spec: Any, found: Iterable[str]) -> list[str]:
    """Expected codes: explicit list, ``"SM01-SM76"`` range, or the found code range."""
    if isinstance(spec, list):
        return sorted({str(c) for c in spec}, key=code_sort_key)
    if isinstance(spec, str) and spec.strip():
        match = re.fullmatch(r"\s*([A-Z]+)(\d+)\s*-\s*([A-Z]+)?(\d+)\s*", spec)
        if match is None:
            raise ValueError("expected_codes must be a list or a range like 'SM01-SM76'.")
        prefix, start, end = match.group(1), match.group(2), match.group(4)
        width = len(start)
        return [f"{prefix}{n:0{width}d}" for n in range(int(start), int(end) + 1)]
    numbered = [m for m in (_CODE_RE.match(c) for c in found) if m]
    if not numbered:
        return sorted(set(found), key=code_sort_key)
    prefix = numbered[0].group(1)
    width = max(len(m.group(2)) for m in numbered)
    nums = [int(m.group(2)) for m in numbered if m.group(1) == prefix]
    return [f"{prefix}{n:0{width}d}" for n in range(min(nums), max(nums) + 1)]


@dataclass
class ImportPlan:
    rows: list[dict[str, Any]]
    report: dict[str, Any]


def plan_mechanism_import(
    records: list[MechanismRecord],
    *,
    existing: Mapping[str, str],
    entity_exists: Callable[[str], bool],
    expected: Any = None,
) -> ImportPlan:
    """Build new SafetyMechanism data rows plus the verification report.

    ``existing`` maps mechanism ID -> code of mechanisms already in the project; codes
    already present are never re-created or overwritten (idempotent re-runs).
    """
    merged: dict[str, MergedMechanism] = {}
    occurrences: dict[str, int] = {}
    conflicts: set[str] = set()
    invalid_fms: list[dict[str, str]] = []
    for rec in records:
        occurrences[rec.code] = occurrences.get(rec.code, 0) + 1
        item = merged.get(rec.code)
        if item is None:
            item = merged[rec.code] = MergedMechanism(
                code=rec.code,
                original_text=rec.original_text,
                name=rec.name,
                description=rec.description,
            )
        elif rec.original_text and rec.original_text != item.original_text:
            conflicts.add(rec.code)
        for fm in rec.failure_mode_ids:
            if not _FM_STRICT.match(fm):
                invalid_fms.append({"code": rec.code, "failure_mode_id": fm})
            elif fm not in item.failure_mode_ids:
                item.failure_mode_ids.append(fm)
        if rec.owner_ref and rec.owner_ref not in item.owner_refs:
            item.owner_refs.append(rec.owner_ref)
        for ref in rec.protected_element_refs:
            if ref not in item.protected_candidates:
                item.protected_candidates.append(ref)
        item.source_refs.append(rec.source_ref)

    existing_codes = {code: mid for mid, code in existing.items() if code}
    taken_ids = set(existing)
    rows: list[dict[str, Any]] = []
    already: list[str] = []
    unresolved: list[dict[str, str]] = []
    for code in sorted(merged, key=code_sort_key):
        item = merged[code]
        if code in existing_codes:
            already.append(code)
            continue
        candidates: list[str] = list(item.protected_candidates)
        for fm in item.failure_mode_ids:
            ent = entity_of_failure_mode(fm)
            if ent and ent not in candidates:
                candidates.append(ent)
        protected = [ref for ref in candidates if entity_exists(ref)]
        if not protected:
            protected = [ref for ref in item.owner_refs if entity_exists(ref)]
        for ref in candidates:
            if ref not in protected:
                unresolved.append({"code": code, "element_ref": ref})
        base = "smech:" + (re.sub(r"[^a-z0-9_]", "_", code.lower()) or "mechanism")
        if not re.match(r"^smech:[a-z]", base):
            base = "smech:sm_" + base.removeprefix("smech:")
        mech_id, n = base, 2
        while mech_id in taken_ids:
            mech_id, n = f"{base}_{n}", n + 1
        taken_ids.add(mech_id)
        data: dict[str, Any] = {
            "id": mech_id,
            "code": code,
            "name": item.name or default_name(code, item.original_text),
        }
        if protected:
            data["protected_element_refs"] = protected
        if item.failure_mode_ids:
            data["failure_mode_ids"] = list(item.failure_mode_ids)
        data["status"] = "planned"
        data["original_text"] = item.original_text
        if item.description:
            data["description"] = item.description
        rows.append(data)

    found = sorted(merged, key=code_sort_key)
    expected_list = expected_codes_from(expected, found)
    expected_set = set(expected_list)
    found_set = set(found)
    missing = [c for c in expected_list if c not in found_set]
    unexpected = [c for c in found if c not in expected_set]
    duplicates = [
        {"code": c, "occurrences": occurrences[c], "conflicting_text": c in conflicts}
        for c in sorted(occurrences, key=code_sort_key)
        if occurrences[c] > 1
    ]
    matched = len(expected_set & found_set)
    report = {
        "expected_count": len(expected_list),
        "found_count": len(found),
        "matched_count": matched,
        "ratio": f"{matched}/{len(expected_list)}",
        "complete": not missing,
        "expected_codes": expected_list,
        "found_codes": found,
        "imported_codes": [r["code"] for r in rows],
        "already_present_codes": already,
        "missing_codes": missing,
        "unexpected_codes": unexpected,
        "duplicates": duplicates,
        "invalid_failure_mode_ids": invalid_fms,
        "unresolved_elements": unresolved,
        "failure_mode_links": sum(len(r.get("failure_mode_ids", [])) for r in rows),
    }
    return ImportPlan(rows, report)
