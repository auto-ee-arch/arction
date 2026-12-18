"""Transparent FMEDA engine with versioned ISO 26262-5:2018 hardware metrics (SAF06, ADR 0041).

Formula version ``ISO26262-5-2018-v1`` (ISO 26262-5:2018 clauses 8, 9 and Annex C).
Unit: FIT = failures per 1e9 device hours. Percentages are 0-100.

For a hardware element with total failure rate ``lambda`` (``FmedaEntry.total_fit``) and a
failure mode ``m`` with distribution ``d_m`` (``distribution_pct``/100), the failure-mode rate
is ``lambda_m = lambda * d_m``. With ``DC_m = dc_pct/100`` and ``LDC_m = latent_dc_pct/100``
(coverage of the resulting multiple-point faults by latent-fault detection/perception), each
mode contributes by ``classification``:

=============  ================================================================================
safe           ``lambda_S += lambda_m``
single_point   ``lambda_SPF += lambda_m`` (no safety mechanism can prevent the violation)
residual       ``lambda_RF += lambda_m * (1 - DC_m)``; the covered share is a multiple-point
               fault: ``lambda_MPF_D += lambda_m * DC_m * LDC_m`` and
               ``lambda_MPF_L += lambda_m * DC_m * (1 - LDC_m)``
latent         ``lambda_MPF_L += lambda_m`` (multiple-point fault, neither detected nor
               perceived)
multipoint     ``lambda_MPF_D += lambda_m * LDC_m``; ``lambda_MPF_L += lambda_m * (1 - LDC_m)``
=============  ================================================================================

Because the distributions of an entry sum to 100 %, ``lambda = lambda_S + lambda_SPF +
lambda_RF + lambda_MPF_D + lambda_MPF_L``. For a scope (entry, safety goal or project) the
sums are added over all entries and:

* ``spfm_pct = 100 * (1 - (lambda_SPF + lambda_RF) / lambda)``   (single-point fault metric)
* ``lfm_pct  = 100 * (1 - lambda_MPF_L / (lambda - lambda_SPF - lambda_RF))``  (latent fault
  metric)
* ``dc_pct   = 100 * (1 - (lambda_SPF + lambda_RF) / lambda_PV)`` where ``lambda_PV`` is the
  summed rate of ``single_point`` and ``residual`` modes (faults with the potential to violate
  the safety goal directly); i.e. the rate-weighted residual-fault diagnostic coverage.
* ``pmhf_fit = lambda_SPF + lambda_RF``: first-order PMHF contribution of single-point and
  residual faults. Dual-point (latent) contributions need exposure/lifetime data and are not
  included; ``pmhf_method`` states this explicitly.

A metric whose denominator is 0 is ``None`` (``undefined``), never 0 or 100.

Input completeness (``DRC-SAF-009``)
------------------------------------
Calculation of an entry is blocked and every gap is listed when ``total_fit`` is missing or its
provenance is ``unknown``; an entry has no failure modes; a ``distribution_pct`` is missing or a
mode provenance is ``unknown``; ``sum(distribution_pct)`` differs from 100 by more than 1e-6;
a ``residual`` mode lacks ``dc_pct``; a covered residual mode (``dc_pct`` > 0) lacks
``mechanism_ref``, ``latent_dc_pct``, ``diagnostic_interval_ms`` or ``ftti_ms``, or its
diagnostic interval exceeds its FTTI; a ``multipoint`` mode lacks ``latent_dc_pct``; or a
covered multipoint mode lacks ``diagnostic_interval_ms``. Unknown values are never treated as
0 and DC is never derived from review/disposition counts or mechanism templates: only the
explicit per-mode ``dc_pct`` counts. A scope (safety goal / project) is blocked when any of its
entries is blocked.
"""

from __future__ import annotations

import csv
import io
import json
from fractions import Fraction
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel, Field, ValidationError

from arction.schema.safety import FmedaEntry, FmedaMode

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

FORMULA_VERSION = "ISO26262-5-2018-v1"
DISTRIBUTION_TOLERANCE = 1e-6
UNITS: dict[str, str] = {
    "lambda": "FIT (failures per 1e9 h)",
    "pmhf_fit": "FIT (failures per 1e9 h)",
    "dc_pct": "%",
    "spfm_pct": "%",
    "lfm_pct": "%",
    "diagnostic_interval_ms": "ms",
    "ftti_ms": "ms",
}
FORMULAS: dict[str, str] = {
    "lambda_m": "lambda_total * distribution_pct / 100",
    "lambda_s": "sum(lambda_m | safe)",
    "lambda_spf": "sum(lambda_m | single_point)",
    "lambda_rf": "sum(lambda_m * (1 - dc_pct/100) | residual)",
    "lambda_mpf_d": (
        "sum(lambda_m * dc_pct/100 * latent_dc_pct/100 | residual) + "
        "sum(lambda_m * latent_dc_pct/100 | multipoint)"
    ),
    "lambda_mpf_l": (
        "sum(lambda_m * dc_pct/100 * (1 - latent_dc_pct/100) | residual) + "
        "sum(lambda_m * (1 - latent_dc_pct/100) | multipoint) + sum(lambda_m | latent)"
    ),
    "spfm_pct": "100 * (1 - (lambda_spf + lambda_rf) / lambda_total)",
    "lfm_pct": "100 * (1 - lambda_mpf_l / (lambda_total - lambda_spf - lambda_rf))",
    "dc_pct": "100 * (1 - (lambda_spf + lambda_rf) / sum(lambda_m | single_point, residual))",
    "pmhf_fit": "lambda_spf + lambda_rf",
}
PMHF_METHOD = "first_order_spf_rf"
UNASSIGNED_GOAL = "unassigned"

GapCode = Literal[
    "total_fit_missing",
    "fit_provenance_unknown",
    "no_failure_modes",
    "distribution_missing",
    "distribution_sum",
    "mode_provenance_unknown",
    "dc_missing",
    "mechanism_missing",
    "latent_dc_missing",
    "diagnostic_interval_missing",
    "ftti_missing",
    "diagnostic_interval_exceeds_ftti",
]
# Gaps that indicate inconsistent (not merely incomplete) data.
INCONSISTENT_GAPS: frozenset[str] = frozenset(
    {"distribution_sum", "diagnostic_interval_exceeds_ftti"}
)


class FmedaGap(BaseModel):
    entry_id: str
    mode: str | None = None
    code: GapCode
    field: str
    message: str


class FmedaMetrics(BaseModel):
    """Intermediate sums and final metrics (``None`` when blocked or undefined)."""

    lambda_total: float | None = None
    lambda_s: float | None = None
    lambda_spf: float | None = None
    lambda_rf: float | None = None
    lambda_mpf_d: float | None = None
    lambda_mpf_l: float | None = None
    lambda_pv: float | None = None
    dc_pct: float | None = None
    spfm_pct: float | None = None
    lfm_pct: float | None = None
    pmhf_fit: float | None = None


class FmedaProvenanceSummary(BaseModel):
    entry_fit_provenance: dict[str, int] = Field(default_factory=dict)
    mode_provenance: dict[str, int] = Field(default_factory=dict)
    fit_by_mode_provenance: dict[str, float] = Field(default_factory=dict)


class FmedaEntryResult(BaseModel):
    id: str
    element_ref: str
    safety_goal_ref: str | None = None
    status: Literal["computed", "blocked"]
    gaps: list[FmedaGap] = Field(default_factory=list)
    metrics: FmedaMetrics = Field(default_factory=FmedaMetrics)
    provenance: FmedaProvenanceSummary = Field(default_factory=FmedaProvenanceSummary)


class FmedaScopeResult(BaseModel):
    scope: str
    entry_ids: list[str] = Field(default_factory=list)
    status: Literal["computed", "blocked", "empty"]
    blocked_entries: list[str] = Field(default_factory=list)
    metrics: FmedaMetrics = Field(default_factory=FmedaMetrics)
    provenance: FmedaProvenanceSummary = Field(default_factory=FmedaProvenanceSummary)


class FmedaReport(BaseModel):
    formula_version: str = FORMULA_VERSION
    units: dict[str, str] = Field(default_factory=lambda: dict(UNITS))
    formulas: dict[str, str] = Field(default_factory=lambda: dict(FORMULAS))
    pmhf_method: str = PMHF_METHOD
    entries: list[FmedaEntryResult] = Field(default_factory=list)
    goals: list[FmedaScopeResult] = Field(default_factory=list)
    overall: FmedaScopeResult = Field(
        default_factory=lambda: FmedaScopeResult(scope="project", status="empty")
    )
    gap_count: int = 0
    note: str = (
        "Metrics are computed only from explicit FMEDA inputs. Structural SPF counts and "
        "review dispositions are never used as diagnostic coverage."
    )


def _q(value: float) -> Fraction:
    """Exact rational of a decimal input (``str`` avoids binary float artefacts)."""
    return Fraction(str(value))


class _Sums:
    def __init__(self) -> None:
        self.total = Fraction(0)
        self.s = Fraction(0)
        self.spf = Fraction(0)
        self.rf = Fraction(0)
        self.mpf_d = Fraction(0)
        self.mpf_l = Fraction(0)
        self.pv = Fraction(0)

    def add(self, other: _Sums) -> None:
        self.total += other.total
        self.s += other.s
        self.spf += other.spf
        self.rf += other.rf
        self.mpf_d += other.mpf_d
        self.mpf_l += other.mpf_l
        self.pv += other.pv

    def metrics(self) -> FmedaMetrics:
        hundred = Fraction(100)
        viol = self.spf + self.rf
        spfm = hundred * (1 - viol / self.total) if self.total else None
        lfm_den = self.total - viol
        lfm = hundred * (1 - self.mpf_l / lfm_den) if lfm_den else None
        dc = hundred * (1 - viol / self.pv) if self.pv else None
        return FmedaMetrics(
            lambda_total=float(self.total),
            lambda_s=float(self.s),
            lambda_spf=float(self.spf),
            lambda_rf=float(self.rf),
            lambda_mpf_d=float(self.mpf_d),
            lambda_mpf_l=float(self.mpf_l),
            lambda_pv=float(self.pv),
            dc_pct=None if dc is None else float(dc),
            spfm_pct=None if spfm is None else float(spfm),
            lfm_pct=None if lfm is None else float(lfm),
            pmhf_fit=float(viol),
        )


def entry_gaps(entry: FmedaEntry) -> list[FmedaGap]:
    """List every input gap of one FMEDA entry (empty when computable)."""
    gaps: list[FmedaGap] = []

    def gap(code: GapCode, fld: str, msg: str, mode: FmedaMode | None = None) -> None:
        gaps.append(
            FmedaGap(
                entry_id=entry.id,
                mode=mode.mode if mode is not None else None,
                code=code,
                field=fld,
                message=msg,
            )
        )

    if entry.total_fit is None:
        gap("total_fit_missing", "total_fit", f"{entry.id}: total_fit (FIT) is missing")
    if entry.fit_provenance == "unknown":
        gap(
            "fit_provenance_unknown",
            "fit_provenance",
            f"{entry.id}: total_fit provenance is 'unknown'; set estimated, supplier or verified",
        )
    if not entry.failure_modes:
        gap("no_failure_modes", "failure_modes", f"{entry.id}: no failure modes defined")
    total_dist = Fraction(0)
    dist_complete = True
    for m in entry.failure_modes:
        label = f"{entry.id}/{m.mode}"
        if m.distribution_pct is None:
            dist_complete = False
            gap("distribution_missing", "distribution_pct", f"{label}: distribution_pct missing", m)
        else:
            total_dist += _q(m.distribution_pct)
        if m.provenance == "unknown":
            gap(
                "mode_provenance_unknown",
                "provenance",
                f"{label}: provenance is 'unknown'; set estimated, supplier or verified",
                m,
            )
        covered = False
        if m.classification == "residual":
            if m.dc_pct is None:
                gap("dc_missing", "dc_pct", f"{label}: residual mode requires explicit dc_pct", m)
            elif m.dc_pct > 0:
                covered = True
                if m.mechanism_ref is None:
                    gap(
                        "mechanism_missing",
                        "mechanism_ref",
                        f"{label}: dc_pct > 0 requires the covering mechanism_ref",
                        m,
                    )
                if m.latent_dc_pct is None:
                    gap(
                        "latent_dc_missing",
                        "latent_dc_pct",
                        f"{label}: covered residual share needs latent_dc_pct for LFM",
                        m,
                    )
                if m.ftti_ms is None:
                    gap("ftti_missing", "ftti_ms", f"{label}: dc_pct > 0 requires ftti_ms", m)
        elif m.classification == "multipoint":
            if m.latent_dc_pct is None:
                gap(
                    "latent_dc_missing",
                    "latent_dc_pct",
                    f"{label}: multipoint mode requires latent_dc_pct",
                    m,
                )
            elif m.latent_dc_pct > 0:
                covered = True
        if covered and m.diagnostic_interval_ms is None:
            gap(
                "diagnostic_interval_missing",
                "diagnostic_interval_ms",
                f"{label}: diagnostic coverage requires diagnostic_interval_ms",
                m,
            )
        if (
            m.classification == "residual"
            and covered
            and m.diagnostic_interval_ms is not None
            and m.ftti_ms is not None
            and m.diagnostic_interval_ms > m.ftti_ms
        ):
            gap(
                "diagnostic_interval_exceeds_ftti",
                "diagnostic_interval_ms",
                (
                    f"{label}: diagnostic_interval_ms {m.diagnostic_interval_ms:g} exceeds "
                    f"ftti_ms {m.ftti_ms:g}; the coverage cannot be credited"
                ),
                m,
            )
    if entry.failure_modes and dist_complete and abs(total_dist - 100) > _q(DISTRIBUTION_TOLERANCE):
        gap(
            "distribution_sum",
            "distribution_pct",
            f"{entry.id}: distribution_pct sums to {float(total_dist):g} %, expected 100 %",
        )
    return gaps


def _entry_sums(entry: FmedaEntry) -> _Sums:
    sums = _Sums()
    assert entry.total_fit is not None
    lam = _q(entry.total_fit)
    sums.total = lam
    for m in entry.failure_modes:
        assert m.distribution_pct is not None
        lm = lam * _q(m.distribution_pct) / 100
        dc = _q(m.dc_pct) / 100 if m.dc_pct is not None else Fraction(0)
        ldc = _q(m.latent_dc_pct) / 100 if m.latent_dc_pct is not None else Fraction(0)
        if m.classification == "safe":
            sums.s += lm
        elif m.classification == "single_point":
            sums.spf += lm
            sums.pv += lm
        elif m.classification == "residual":
            sums.pv += lm
            sums.rf += lm * (1 - dc)
            sums.mpf_d += lm * dc * ldc
            sums.mpf_l += lm * dc * (1 - ldc)
        elif m.classification == "latent":
            sums.mpf_l += lm
        else:  # multipoint
            sums.mpf_d += lm * ldc
            sums.mpf_l += lm * (1 - ldc)
    return sums


def _provenance(entries: list[FmedaEntry]) -> FmedaProvenanceSummary:
    entry_prov: dict[str, int] = {}
    mode_prov: dict[str, int] = {}
    fit_prov: dict[str, Fraction] = {}
    for e in entries:
        entry_prov[e.fit_provenance] = entry_prov.get(e.fit_provenance, 0) + 1
        for m in e.failure_modes:
            mode_prov[m.provenance] = mode_prov.get(m.provenance, 0) + 1
            if e.total_fit is not None and m.distribution_pct is not None:
                fit_prov[m.provenance] = (
                    fit_prov.get(m.provenance, Fraction(0))
                    + _q(e.total_fit) * _q(m.distribution_pct) / 100
                )
    return FmedaProvenanceSummary(
        entry_fit_provenance=dict(sorted(entry_prov.items())),
        mode_provenance=dict(sorted(mode_prov.items())),
        fit_by_mode_provenance={k: float(v) for k, v in sorted(fit_prov.items())},
    )


def _scope(
    name: str, entries: list[FmedaEntry], results: dict[str, FmedaEntryResult],
    sums: dict[str, _Sums],
) -> FmedaScopeResult:
    if not entries:
        return FmedaScopeResult(scope=name, status="empty")
    ids = [e.id for e in entries]
    blocked = [i for i in ids if results[i].status == "blocked"]
    prov = _provenance(entries)
    if blocked:
        return FmedaScopeResult(
            scope=name, entry_ids=ids, status="blocked", blocked_entries=blocked, provenance=prov
        )
    total = _Sums()
    for i in ids:
        total.add(sums[i])
    return FmedaScopeResult(
        scope=name, entry_ids=ids, status="computed", metrics=total.metrics(), provenance=prov
    )


def compute_fmeda(entries: list[FmedaEntry]) -> FmedaReport:
    """Compute FMEDA metrics for ``entries`` (deterministic, sorted by entry id)."""
    ordered = sorted(entries, key=lambda e: e.id)
    results: dict[str, FmedaEntryResult] = {}
    sums: dict[str, _Sums] = {}
    for e in ordered:
        gaps = entry_gaps(e)
        if gaps:
            results[e.id] = FmedaEntryResult(
                id=e.id,
                element_ref=e.element_ref,
                safety_goal_ref=e.safety_goal_ref,
                status="blocked",
                gaps=gaps,
                provenance=_provenance([e]),
            )
            continue
        s = _entry_sums(e)
        sums[e.id] = s
        results[e.id] = FmedaEntryResult(
            id=e.id,
            element_ref=e.element_ref,
            safety_goal_ref=e.safety_goal_ref,
            status="computed",
            metrics=s.metrics(),
            provenance=_provenance([e]),
        )
    by_goal: dict[str, list[FmedaEntry]] = {}
    for e in ordered:
        by_goal.setdefault(e.safety_goal_ref or UNASSIGNED_GOAL, []).append(e)
    return FmedaReport(
        entries=[results[e.id] for e in ordered],
        goals=[_scope(k, by_goal[k], results, sums) for k in sorted(by_goal)],
        overall=_scope("project", ordered, results, sums),
        gap_count=sum(len(r.gaps) for r in results.values()),
    )


def analyze_fmeda(graph: ArchitectureGraph) -> FmedaReport:
    """Compute FMEDA metrics for every ``fmeda_entries`` record of ``graph``."""
    return compute_fmeda(list(graph.fmeda_entries.values()))


# --------------------------------------------------------------------------------------
# External / supplier FMEDA import (CSV or JSON)
# --------------------------------------------------------------------------------------

CSV_COLUMNS: tuple[str, ...] = (
    "entry_id",
    "element_ref",
    "safety_goal_ref",
    "total_fit",
    "fit_provenance",
    "source",
    "mode",
    "distribution_pct",
    "classification",
    "mechanism_ref",
    "dc_pct",
    "latent_dc_pct",
    "diagnostic_interval_ms",
    "ftti_ms",
    "provenance",
)
_ENTRY_FIELDS = ("element_ref", "safety_goal_ref", "total_fit", "fit_provenance", "source")
_MODE_FIELDS = (
    "mode",
    "distribution_pct",
    "classification",
    "mechanism_ref",
    "dc_pct",
    "latent_dc_pct",
    "diagnostic_interval_ms",
    "ftti_ms",
    "provenance",
)
_NUMERIC = {
    "total_fit",
    "distribution_pct",
    "dc_pct",
    "latent_dc_pct",
    "diagnostic_interval_ms",
    "ftti_ms",
}
# Explicit "unknown" spellings are imported as missing (None), never as 0.
_UNKNOWN_CELLS = {"", "unknown", "n/a", "na", "-", "?", "tbd"}


class FmedaImportResult(BaseModel):
    entries: list[FmedaEntry] = Field(default_factory=list)
    errors: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


def _cell(value: object) -> object:
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        return None if text.lower() in _UNKNOWN_CELLS else text
    return value


def _parse_csv(text: str, result: FmedaImportResult) -> list[dict[str, Any]]:
    reader = csv.DictReader(io.StringIO(text))
    header = [h.strip() for h in (reader.fieldnames or [])]
    missing = [c for c in ("entry_id", "element_ref", "mode", "classification") if c not in header]
    if missing:
        result.errors.append(f"CSV header is missing required column(s): {', '.join(missing)}")
        return []
    unknown = sorted(set(header) - set(CSV_COLUMNS))
    if unknown:
        result.warnings.append(f"Ignored unknown CSV column(s): {', '.join(unknown)}")
    entries: dict[str, dict[str, Any]] = {}
    for line_no, raw in enumerate(reader, start=2):
        row = {(k or "").strip(): _cell(v) for k, v in raw.items()}
        eid = row.get("entry_id")
        if not isinstance(eid, str):
            result.errors.append(f"Line {line_no}: entry_id is required")
            continue
        parsed: dict[str, Any] = {}
        bad = False
        for key in (*_ENTRY_FIELDS, *_MODE_FIELDS):
            val = row.get(key)
            if val is not None and key in _NUMERIC:
                try:
                    val = float(str(val))
                except ValueError:
                    result.errors.append(f"Line {line_no}: {key} '{val}' is not a number")
                    bad = True
                    continue
            parsed[key] = val
        if bad:
            continue
        entry = entries.get(eid)
        head = {k: parsed[k] for k in _ENTRY_FIELDS if parsed.get(k) is not None}
        if entry is None:
            entry = {"id": eid, **head, "failure_modes": []}
            entries[eid] = entry
        else:
            for k, v in head.items():
                if k in entry and entry[k] != v:
                    result.errors.append(
                        f"Line {line_no}: {k} '{v}' conflicts with '{entry[k]}' for {eid}"
                    )
                entry.setdefault(k, v)
        entry["failure_modes"].append(
            {k: parsed[k] for k in _MODE_FIELDS if parsed.get(k) is not None}
        )
    return list(entries.values())


def parse_fmeda_table(text: str, fmt: str | None = None) -> FmedaImportResult:
    """Parse a supplier FMEDA table (CSV one row per failure mode, or JSON entries)."""
    result = FmedaImportResult()
    kind = (fmt or "").lower() or ("json" if text.lstrip().startswith(("{", "[")) else "csv")
    raw_entries: list[Any]
    if kind == "json":
        try:
            doc = json.loads(text)
        except json.JSONDecodeError as exc:
            result.errors.append(f"Invalid JSON: {exc}")
            return result
        if isinstance(doc, dict):
            doc = doc.get("fmeda_entries", [])
        if not isinstance(doc, list):
            result.errors.append("JSON must be a list of FMEDA entries or {'fmeda_entries': []}")
            return result
        raw_entries = doc
    elif kind == "csv":
        raw_entries = _parse_csv(text, result)
    else:
        result.errors.append(f"Unsupported FMEDA format '{fmt}'; use csv or json")
        return result
    seen: set[str] = set()
    for i, raw in enumerate(raw_entries):
        label = raw.get("id", f"#{i + 1}") if isinstance(raw, dict) else f"#{i + 1}"
        try:
            entry = FmedaEntry.model_validate(raw)
        except ValidationError as exc:
            first = exc.errors()[0]
            loc = ".".join(str(p) for p in first["loc"])
            result.errors.append(f"Entry {label}: {loc}: {first['msg']}")
            continue
        if entry.id in seen:
            result.errors.append(f"Entry {entry.id}: duplicate id in import")
            continue
        seen.add(entry.id)
        result.entries.append(entry)
    result.entries.sort(key=lambda e: e.id)
    return result
