"""Arction 0.7: native HARA, ASIL propagation and safety mechanism library (ADR 0040).

Covers SAF01 (AC1-AC4, DRC-SAF-011), SAF02 (AC1-AC4, DRC-SAF-006) and SAF03 (AC1-AC4,
DRC-SAF-007) on isolated copies of the reference project ``/ee-arch-example1``.
"""

from __future__ import annotations

import dataclasses
import json
import shutil
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest

from arction.analysis.asil_propagation import (
    check_decomposition_scheme,
    parse_decomposition_scheme,
)
from arction.analysis.hara import (
    UNDETERMINED,
    evidence_validity,
    export_hara_payload,
    is_expired,
    parse_hara_draft,
    suggest_asil,
)
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession
from arction.importers.safety_mechanisms import parse_markdown, plan_mechanism_import
from arction.safety_catalog import (
    BUILTIN_TEMPLATES,
    TemplatePackError,
    get_builtin_template,
    parse_template_pack,
)
from arction.schema.common import ASIL
from arction.schema.safety import AsilDecomposition, VerificationEvidence

if TYPE_CHECKING:
    from arction.drc.base import Finding

EXAMPLE1_DIR = Path("/ee-arch-example1")
SPF_REVIEW = Path("/ee-arch-example1-SPF.md")
TS = "2026-12-18T09:00:00Z"
SG04_TEXT = (
    "SG04 | Draft HARA / 示例假设 S3 E4 C2 | Following, unexpected acceleration risks "
    "collision / 跟车时意外加速 | Cancel cruise on stale target or pedal override / "
    "目标失效或驾驶员接管时退出巡航"
)


# --------------------------------------------------------------------------------------
# Fixtures and helpers
# --------------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def upgraded_template(tmp_path_factory: pytest.TempPathFactory) -> Path:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    dst = tmp_path_factory.mktemp("example14") / "example1"
    shutil.copytree(EXAMPLE1_DIR, dst, ignore=shutil.ignore_patterns(".git"))
    apply_migration(preview_migration(dst, target_version="1.4"), confirmed=True)
    return dst


def _copy(src: Path, tmp_path: Path, name: str = "project") -> Path:
    dst = tmp_path / name
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns(".git", ".arction"))
    return dst


@pytest.fixture
def project(upgraded_template: Path, tmp_path: Path) -> Path:
    return _copy(upgraded_template, tmp_path)


@pytest.fixture
def session(project: Path) -> ProjectSession:
    return ProjectSession(project)


def call(s: ProjectSession, method: str, **params: Any) -> dict[str, Any]:
    return s.call(method, {"version": s.version, **params})


def undo(s: ProjectSession) -> None:
    s.call("history.undo", {"version": s.version})


def write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def drc(s: ProjectSession, rule_id: str) -> list[Finding]:
    from arction.drc import create_default_engine  # after arction.core (import-order cycle)

    graph = s.report.graphs["default"]
    return create_default_engine(graph.config, plugins=False).run(graph, rule_ids={rule_id})


def row_data(s: ProjectSession, entity_id: str) -> dict[str, Any]:
    row = next(r for r in s.rows if r["id"] == entity_id)
    return dict(json.loads(json.dumps(row["data"], ensure_ascii=False)))


def update(s: ProjectSession, entity_id: str, **changes: Any) -> None:
    row = next(r for r in s.rows if r["id"] == entity_id)
    data = {**row_data(s, entity_id), **changes}
    call(s, "project.batch", rows=[{"id": entity_id, "kind": row["kind"], "file": row["file"],
                                    "data": data}])


def migrated(s: ProjectSession) -> ProjectSession:
    call(s, "safety.migrateHaraDrafts", confirmed=True)
    return s


# --------------------------------------------------------------------------------------
# SAF01-AC2/AC3: versioned ISO 26262-3:2018 Table 4 matrix
# --------------------------------------------------------------------------------------

# ISO 26262-3:2018 Table 4, rows S1..S3 x E1..E4, columns C1 C2 C3.
TABLE_4 = {
    "S1": ["QM QM QM", "QM QM QM", "QM QM A", "QM A B"],
    "S2": ["QM QM QM", "QM QM A", "QM A B", "A B C"],
    "S3": ["QM QM A", "QM A B", "A B C", "B C D"],
}


def _vectors() -> list[tuple[str, str, str, ASIL]]:
    letters = {"QM": ASIL.QM, "A": ASIL.ASIL_A, "B": ASIL.ASIL_B, "C": ASIL.ASIL_C,
               "D": ASIL.ASIL_D}
    out = []
    for sev, rows in TABLE_4.items():
        for e_index, row in enumerate(rows, start=1):
            for c_index, cell in enumerate(row.split(), start=1):
                out.append((sev, f"E{e_index}", f"C{c_index}", letters[cell]))
    return out


@pytest.mark.parametrize(("sev", "exp", "ctl", "expected"), _vectors())
def test_iso26262_table_4_vectors(sev: str, exp: str, ctl: str, expected: ASIL) -> None:
    result = suggest_asil(sev, exp, ctl)
    assert result.suggested_asil == expected
    assert result.matrix_version == "ISO26262-2018-v1"
    assert result.to_dict()["is_review_candidate"] is True


def test_matrix_zero_classes_are_qm_and_vector_count() -> None:
    assert len(_vectors()) == 36
    for combo in (("S0", "E4", "C3"), ("S3", "E0", "C3"), ("S3", "E4", "C0")):
        assert suggest_asil(*combo).suggested_asil == ASIL.QM


@pytest.mark.parametrize(
    "ratings",
    [(None, "E4", "C3"), ("S3", None, "C3"), ("S3", "E4", None), (None, None, None)],
)
def test_missing_rating_stays_undetermined(ratings: tuple[str | None, ...]) -> None:
    result = suggest_asil(*ratings)
    assert result.suggested_asil == UNDETERMINED
    assert result.missing


def test_matrix_rejects_unknown_version_and_invalid_rating() -> None:
    with pytest.raises(ValueError, match="Unknown HARA matrix version"):
        suggest_asil("S3", "E4", "C3", "ISO26262-2011-v9")
    with pytest.raises(ValueError, match="Invalid S/E/C"):
        suggest_asil("S9", "E4", "C3")


def test_parse_hara_draft_keeps_original_text() -> None:
    draft = parse_hara_draft(SG04_TEXT)
    assert draft is not None
    assert draft.code == "SG04"
    assert (draft.severity, draft.exposure, draft.controllability) == ("S3", "E4", "C2")
    assert draft.scenario_name == "Following"
    assert draft.hazard_name == "Unexpected acceleration risks collision"
    assert draft.goal_text.startswith("Cancel cruise on stale target")
    assert draft.original_text == SG04_TEXT
    assert parse_hara_draft("SG04 | CRC, sequence or timeout fault | x | y") is None
    assert parse_hara_draft("plain description") is None
    partial = parse_hara_draft("SG99 | Draft HARA S2 C1 | Rain, x | y")
    assert partial is not None and partial.exposure is None


def test_suggest_asil_rpc_explicit_ratings(session: ProjectSession) -> None:
    result = call(session, "safety.suggestAsil", severity="S2", exposure="E4", controllability="C3")
    assert result["suggested_asil"] == "ASIL_C"
    result = call(session, "safety.suggestAsil", severity="S2", exposure="E4")
    assert result["suggested_asil"] == "undetermined"
    assert result["missing"] == ["controllability"]


# --------------------------------------------------------------------------------------
# SAF01-AC1: 14 legacy drafts
# --------------------------------------------------------------------------------------


def test_migrate_hara_drafts_example(session: ProjectSession, project: Path) -> None:
    reqs_before = (project / "requirements/requirements.yaml").read_text(encoding="utf-8")
    preview = call(session, "safety.migrateHaraDraftsPreview")
    assert preview["drafts_found"] == 14
    assert preview["codes"] == [f"SG{n:02d}" for n in range(1, 15)]
    assert preview["created"]["hazardous_events"] == 14
    assert preview["created"]["safety_goals"] == 14
    assert "safety/hara.yaml" in preview["diff"]
    assert session.version == 0 and "safety/hara.yaml" not in session.sources  # read-only

    with pytest.raises(ValueError, match="confirm"):
        call(session, "safety.migrateHaraDrafts")
    result = call(session, "safety.migrateHaraDrafts", confirmed=True)
    assert result["applied"] is True
    graph = session.report.graphs["default"]
    assert len(graph.safety_goals) == 14 and len(graph.hazardous_events) == 14

    sg04 = graph.safety_goals["sg:sg04"]
    he04 = graph.hazardous_events["he:sg04"]
    req = graph.requirements["req:adas_adapt_speed_to_lead_vehicle"]
    assert sg04.code == "SG04"
    assert sg04.original_text == req.description == SG04_TEXT
    assert sg04.source_req_ref == req.id and sg04.req_refs == [req.id]
    assert sg04.asil == req.asil == ASIL.ASIL_C
    assert sg04.hazardous_event_refs == ["he:sg04"]
    assert (he04.severity, he04.exposure, he04.controllability) == ("S3", "E4", "C2")
    assert he04.approved_asil is None and he04.approval_status == "pending_review"
    assert he04.original_text == SG04_TEXT
    assert graph.operational_scenarios[he04.scenario_ref or ""].name == "Following"
    for event in graph.hazardous_events.values():
        assert event.approved_asil is None  # never auto-approved
    for goal in graph.safety_goals.values():
        event = graph.hazardous_events[goal.hazardous_event_refs[0]]
        source = graph.requirements[goal.source_req_ref]
        assert event.source_req_ref == source.id and goal.req_refs == [source.id]
        assert event.original_text == goal.original_text == source.description
    # Requirements are untouched; no stale-approval findings for unapproved drafts.
    assert session.sources["requirements/requirements.yaml"] == reqs_before
    assert drc(session, "DRC-SAF-011") == []

    # Idempotent: re-running creates nothing.
    again = call(session, "safety.migrateHaraDraftsPreview")
    assert again["drafts_found"] == 14 and len(again["skipped"]) == 14
    assert sum(again["created"].values()) == 0
    assert call(session, "safety.migrateHaraDrafts", confirmed=True)["applied"] is False

    # Save / reopen keeps the native objects.
    call(session, "project.save")
    reopened = ProjectSession(project)
    assert len(reopened.report.graphs["default"].safety_goals) == 14

    # One undo removes the whole migration.
    undo(session)
    assert "safety/hara.yaml" not in session.sources or not session.sources["safety/hara.yaml"]
    assert session.report.graphs["default"].safety_goals == {}


def test_schema_1_2_project_rejects_writes_and_stays_clean(tmp_path: Path) -> None:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    legacy = _copy(EXAMPLE1_DIR, tmp_path, "legacy")
    s = ProjectSession(legacy)
    for method, params in (
        ("safety.migrateHaraDrafts", {"confirmed": True}),
        ("safety.importMechanisms", {}),
        ("safety.instantiateMechanism", {"template_id": "arction.watchdog_window"}),
    ):
        with pytest.raises(ValueError, match=r"Upgrade the project to Schema 1\.4 first"):
            call(s, method, **params)
    for rule in ("DRC-SAF-006", "DRC-SAF-007", "DRC-SAF-011"):
        assert drc(s, rule) == []
    payload = export_hara_payload(s.report.graphs["default"])
    assert payload["enabled"] is False and payload["summary"]["hazardous_events"] == 0
    # Read-only analysis still works on 1.2.
    assert call(s, "safety.suggestAsil", severity="S1", exposure="E4", controllability="C3")[
        "suggested_asil"
    ] == "ASIL_B"
    assert read_sources(legacy) == read_sources(EXAMPLE1_DIR)


# --------------------------------------------------------------------------------------
# SAF01-AC4: approval, invalidation on edits, reconciliation, DRC-SAF-011
# --------------------------------------------------------------------------------------


def test_approve_event_requires_ratings_and_rationale(session: ProjectSession) -> None:
    migrated(session)
    with pytest.raises(ValueError, match="approver is required"):
        call(session, "safety.approveHazardousEvent", id="he:sg04", approved_asil="ASIL_C")
    with pytest.raises(ValueError, match="enter a rationale"):
        call(session, "safety.approveHazardousEvent", id="he:sg04", approved_asil="ASIL_B",
             approver="Safety Manager")
    update(session, "he:sg04", controllability=None)
    with pytest.raises(ValueError, match="undetermined"):
        call(session, "safety.approveHazardousEvent", id="he:sg04", approved_asil="ASIL_C",
             approver="Safety Manager")


def test_approval_lifecycle_and_scenario_edit_invalidation(session: ProjectSession) -> None:
    migrated(session)
    result = call(session, "safety.approveHazardousEvent", id="he:sg04", approved_asil="ASIL_C",
                  approver="Safety Manager", timestamp=TS)
    assert result["approved_asil"] == "ASIL_C" and result["suggested_asil"] == "ASIL_C"
    call(session, "safety.approveSafetyGoal", id="sg:sg04", approver="Safety Manager",
         timestamp=TS)
    graph = session.report.graphs["default"]
    he = graph.hazardous_events["he:sg04"]
    assert he.approval_status == "approved" and he.reviewed_inputs_hash
    assert he.approver == "Safety Manager" and he.approved_at == TS
    assert he.audit_log[-1].action == "approved"
    assert graph.safety_goals["sg:sg04"].approval_status == "approved"
    assert drc(session, "DRC-SAF-011") == []  # RPC hash == DRC hash

    scen_id = he.scenario_ref or ""
    new_data = {**row_data(session, scen_id), "description": "Following at 30-130 km/h"}
    preview = call(session, "safety.editHaraSourcePreview", id=scen_id, data=new_data,
                   actor="HARA reviewer", timestamp=TS)
    assert preview["changed_fields"] == ["description"]
    assert {i["id"] for i in preview["invalidated"]} == {"he:sg04", "sg:sg04"}
    assert session.report.graphs["default"].hazardous_events["he:sg04"].approval_status == (
        "approved"
    )
    version = session.version
    call(session, "safety.editHaraSource", id=scen_id, data=new_data, actor="HARA reviewer",
         timestamp=TS)
    assert session.version == version + 1  # one batch
    graph = session.report.graphs["default"]
    he = graph.hazardous_events["he:sg04"]
    goal = graph.safety_goals["sg:sg04"]
    assert he.approval_status == "invalidated" and goal.approval_status == "invalidated"
    entry = he.audit_log[-1]
    assert entry.action == "approval_invalidated" and entry.actor == "HARA reviewer"
    assert "description" in entry.reason and scen_id in entry.reason
    assert he.approved_asil == ASIL.ASIL_C  # history kept, never silently cleared
    assert drc(session, "DRC-SAF-011") == []

    undo(session)
    graph = session.report.graphs["default"]
    assert graph.hazardous_events["he:sg04"].approval_status == "approved"
    assert graph.safety_goals["sg:sg04"].approval_status == "approved"
    assert graph.operational_scenarios[scen_id].description == ""


def test_external_edit_detected_and_reconciled(session: ProjectSession, project: Path) -> None:
    migrated(session)
    call(session, "safety.approveHazardousEvent", id="he:sg01", approved_asil="ASIL_D",
         approver="SM", timestamp=TS)
    call(session, "safety.approveSafetyGoal", id="sg:sg01", approver="SM", timestamp=TS)
    update(session, "haz:sg01", malfunction="Unintended full braking")  # bypasses RPCs
    findings = drc(session, "DRC-SAF-011")
    assert {f.entity_id for f in findings} == {"he:sg01", "sg:sg01"}
    assert all(f.severity.value == "ERROR" for f in findings)
    assert all("safety.reconcileApprovals" in (f.hint or "") for f in findings)
    assert findings[0].location is not None

    preview = call(session, "safety.reconcileApprovalsPreview", timestamp=TS)
    assert preview["count"] == 2 and preview["diff"]
    call(session, "safety.reconcileApprovals", actor="tool", timestamp=TS)
    graph = session.report.graphs["default"]
    assert graph.hazardous_events["he:sg01"].approval_status == "invalidated"
    assert graph.safety_goals["sg:sg01"].audit_log[-1].action == "approval_invalidated"
    assert drc(session, "DRC-SAF-011") == []
    assert call(session, "safety.reconcileApprovals")["applied"] is False

    # Save and reopen: invalidation and audit trail persist; diagnostics stay clean.
    call(session, "project.save")
    reopened = ProjectSession(project)
    he = reopened.report.graphs["default"].hazardous_events["he:sg01"]
    assert he.approval_status == "invalidated"
    assert [e.action for e in he.audit_log] == ["approved", "approval_invalidated"]


def test_hand_authored_approval_without_hash_is_flagged(session: ProjectSession) -> None:
    migrated(session)
    update(session, "he:sg02", approval_status="approved", approved_asil="ASIL_D")
    findings = drc(session, "DRC-SAF-011")
    assert [f.entity_id for f in findings] == ["he:sg02"]
    assert "reviewed-inputs hash" in findings[0].message


# --------------------------------------------------------------------------------------
# SAF02: ASIL impact analysis and controlled propagation
# --------------------------------------------------------------------------------------


def test_asil_propagation_analysis_lists_downstream(session: ProjectSession) -> None:
    migrated(session)
    sources = dict(session.sources)
    version = session.version
    result = call(session, "safety.analyzeAsilPropagation", target_id="sg:sg07",
                  proposed_asil="ASIL_D")
    again = call(session, "safety.analyzeAsilPropagation", target_id="sg:sg07",
                 proposed_asil="ASIL_D")
    assert result == again  # deterministic
    assert session.sources == sources and session.version == version  # read-only
    assert result["target"]["direction"] == "raise"
    assert result["chains"] == ["fc:sideobjectmask"]
    impacted = {row["entity_id"]: row for row in result["impacted"]}
    for expected in (
        "fc:sideobjectmask", "comp:detectsidetarget", "comp:blindspotwarning",
        "sig:sideobjectmask", "frm:sideobjectmask", "bind:sideobjectmask", "bus:can_fd_3",
        "alloc:detectsidetarget_on_cornerradar", "ecu:ecu_2_3",
    ):
        assert expected in impacted, expected
    row = impacted["comp:detectsidetarget"]
    assert row["paths"][0] == ["sg:sg07", "fc:sideobjectmask", "comp:detectsidetarget"]
    assert row["reasons"] and row["shared_with"] == ["fc:parkingclearance"]
    assert impacted["bus:can_fd_3"]["action"] == "review"  # black channel, never raised
    gaps = {(g["entity_id"], g["kind"]) for g in result["capability_gaps"]}
    assert ("ecu:ecu_2_3", "ecu_capability") in gaps  # SAF02-AC3
    # SAF02-AC2: no unrelated element (e.g. QM infotainment) is touched.
    graph = session.report.graphs["default"]
    related = set(impacted) | {"sg:sg07"}
    assert all(c["entity_id"] in related for c in result["changes"])
    assert "fc:playbackvolume" not in impacted
    assert graph.chains["fc:playbackvolume"].asil == ASIL.QM


def test_asil_propagation_selective_apply_and_undo(session: ProjectSession) -> None:
    migrated(session)
    call(session, "safety.approveHazardousEvent", id="he:sg07", approved_asil="ASIL_B",
         approver="SM", timestamp=TS)
    call(session, "safety.approveSafetyGoal", id="sg:sg07", approver="SM", timestamp=TS)
    before = dict(session.sources)
    accepted = ["sg:sg07", "fc:sideobjectmask", "sig:sideobjectmask"]
    with pytest.raises(ValueError, match="Not proposed"):
        call(session, "safety.applyAsilPropagation", target_id="sg:sg07",
             proposed_asil="ASIL_D", accepted_changes=["fc:playbackvolume"])
    version = session.version
    result = call(session, "safety.applyAsilPropagation", target_id="sg:sg07",
                  proposed_asil="ASIL_D", accepted_changes=accepted, actor="SM", timestamp=TS)
    assert session.version == version + 1
    assert sorted(c["change_id"] for c in result["applied_changes"]) == sorted(accepted)
    graph = session.report.graphs["default"]
    assert graph.safety_goals["sg:sg07"].asil == ASIL.ASIL_D
    assert graph.chains["fc:sideobjectmask"].asil == ASIL.ASIL_D
    assert graph.signals["sig:sideobjectmask"].asil == ASIL.ASIL_D
    assert graph.components["comp:blindspotwarning"].asil == ASIL.ASIL_B  # not accepted
    goal = graph.safety_goals["sg:sg07"]
    assert goal.approval_status == "invalidated"  # ASIL change needs re-review
    assert [e.action for e in goal.audit_log][-2:] == ["asil_changed", "approval_invalidated"]
    assert graph.hazardous_events["he:sg07"].approved_asil == ASIL.ASIL_B  # HARA untouched

    undo(session)  # SAF02-AC4: ASILs, references and approval states restored together
    assert session.sources == before
    graph = session.report.graphs["default"]
    assert graph.safety_goals["sg:sg07"].asil == ASIL.ASIL_B
    assert graph.safety_goals["sg:sg07"].approval_status == "approved"
    assert graph.chains["fc:sideobjectmask"].asil == ASIL.ASIL_B


ASSIGNMENTS_YAML = """\
verification_evidences:
  - id: evid:dfa_sideobject
    title: DFA side object channels
    kind: analysis
    status: valid
    verified_at: '2026-01-10'
asil_decompositions:
  - id: adec:sideobject
    parent_ref: sg:sg07
    original_asil: ASIL_B
    decomposition_scheme: ASIL_A(B) + ASIL_A(B)
    element_refs: [comp:detectsidetarget, comp:blindspotwarning]
asil_assignments:
  - id: asg:detectsidetarget
    entity_ref: comp:detectsidetarget
    required_asil: ASIL_A
    allocated_responsibility: ASIL_A
    decomposition_ref: adec:sideobject
  - id: asg:sideobjectmask
    entity_ref: sig:sideobjectmask
    required_asil: ASIL_B
    manual_lock: true
"""


def test_propagation_respects_decomposition_and_manual_lock(
    session: ProjectSession, project: Path
) -> None:
    migrated(session)
    call(session, "project.save")
    write(project, "safety/asil.yaml", ASSIGNMENTS_YAML)
    s = ProjectSession(project)
    result = call(s, "safety.analyzeAsilPropagation", target_id="sg:sg07", proposed_asil="ASIL_D")
    impacted = {row["entity_id"]: row for row in result["impacted"]}
    change_ids = {c["change_id"] for c in result["changes"]}
    locked = impacted["sig:sideobjectmask"]
    assert locked["action"] == "locked" and locked["manual_lock"] is True
    assert "sig:sideobjectmask" not in change_ids and "asg:sideobjectmask" not in change_ids
    assert result["locks"] == ["sig:sideobjectmask"]
    decomposed = impacted["comp:detectsidetarget"]
    assert decomposed["required_asil"] == "ASIL_A"  # never raised to the full ASIL_D
    assert decomposed["decomposition_refs"] == ["adec:sideobject"]
    assert "comp:detectsidetarget" not in change_ids
    assert impacted["comp:blindspotwarning"]["action"] == "decomposed"
    dec = next(d for d in result["decompositions"] if d["id"] == "adec:sideobject")
    assert dec["covers_proposed"] is False and dec["needs_independence_evidence"] is True
    assert result["summary"]["decompositions_needing_evidence"] == 1

    findings = drc(s, "DRC-SAF-006")
    by_entity = {f.entity_id: f for f in findings}
    assert by_entity["adec:sideobject"].severity.value == "ERROR"
    assert "never assumed" in by_entity["adec:sideobject"].message


def _evidence(status: str, expires_at: str | None = None) -> VerificationEvidence:
    return VerificationEvidence.model_validate(
        {"id": "evid:x", "title": "X", "kind": "review", "status": status,
         "expires_at": expires_at}
    )


def test_decomposition_scheme_and_evidence_helpers() -> None:
    assert parse_decomposition_scheme("ASIL_B(D) + ASIL_B(D)").parent == ASIL.ASIL_D
    assert parse_decomposition_scheme("garbage").error is not None

    def dec(scheme: str, original: str) -> AsilDecomposition:
        return AsilDecomposition.model_validate(
            {"id": "adec:x", "parent_ref": "sg:x", "original_asil": original,
             "decomposition_scheme": scheme}
        )

    assert check_decomposition_scheme(dec("ASIL_C(D) + ASIL_A(D)", "ASIL_D")) is None
    assert check_decomposition_scheme(dec("QM(D) + ASIL_D(D)", "ASIL_D")) is None
    assert "not an ISO 26262-9" in (check_decomposition_scheme(dec("A(D) + A(D)", "ASIL_D"))
                                    or "")
    assert "does not match" in (check_decomposition_scheme(dec("B(D) + B(D)", "ASIL_C")) or "")
    now = datetime(2026, 12, 18, 12, tzinfo=UTC)
    assert evidence_validity(_evidence("valid"), now) == "valid"
    assert evidence_validity(_evidence("valid", "2026-12-18"), now) == "valid"
    assert evidence_validity(_evidence("valid", "2026-12-17"), now) == "expired"
    assert evidence_validity(_evidence("valid", "2026-12-18T11:00:00Z"), now) == "expired"
    assert evidence_validity(_evidence("draft"), now) == "draft"
    assert evidence_validity(None, now) == "missing"
    assert is_expired(None) is False


CAPABILITY_YAML = """\
verification_evidences:
  - id: evid:dfa_ok
    title: DFA confirmed
    kind: analysis
    status: valid
  - id: evid:dfa_old
    title: DFA expired
    kind: analysis
    status: valid
    expires_at: '2020-01-01'
asil_decompositions:
  - id: adec:ok
    parent_ref: sg:sg03
    original_asil: ASIL_D
    decomposition_scheme: ASIL_B(D) + ASIL_B(D)
    element_refs: [comp:limitdrivetorque, comp:reportdischargelimit]
    independence_status: confirmed
    independence_evidence_ref: evid:dfa_ok
  - id: adec:expired
    parent_ref: sg:sg03
    original_asil: ASIL_D
    decomposition_scheme: ASIL_B(D) + ASIL_B(D)
    element_refs: [comp:limitdrivetorque, comp:reportdischargelimit]
    independence_status: confirmed
    independence_evidence_ref: evid:dfa_old
asil_assignments:
  - id: asg:gap
    entity_ref: comp:limitdrivetorque
    required_asil: ASIL_D
    target_capability: ASIL_B
  - id: asg:waived
    entity_ref: comp:reportdischargelimit
    allocated_responsibility: ASIL_D
    verified_capability: ASIL_C
    waiver_ref: WVR-12
  - id: asg:fine
    entity_ref: comp:reportdischargelimit
    required_asil: ASIL_B
    target_capability: ASIL_D
"""


def test_drc_saf_006_capability_gaps(session: ProjectSession, project: Path) -> None:
    migrated(session)
    call(session, "project.save")
    write(project, "safety/capability.yaml", CAPABILITY_YAML)
    s = ProjectSession(project)
    findings = drc(s, "DRC-SAF-006")
    summary = {(f.entity_id, f.severity.value) for f in findings}
    assert ("asg:gap", "ERROR") in summary
    assert ("asg:waived", "WARNING") in summary
    assert ("adec:expired", "ERROR") in summary
    assert not any(f.entity_id in {"asg:fine", "adec:ok"} for f in findings)
    gap = next(f for f in findings if f.entity_id == "asg:gap")
    assert gap.field == "target_capability" and gap.location is not None
    payload = export_hara_payload(s.report.graphs["default"])
    assert {g["entity_id"] for g in payload["asil"]["gaps"]} >= {"asg:gap", "adec:expired"}


# --------------------------------------------------------------------------------------
# SAF03: catalog, instances, evidence gate, import
# --------------------------------------------------------------------------------------


def test_builtin_catalog_is_read_only() -> None:
    assert 10 <= len(BUILTIN_TEMPLATES) <= 14
    template = get_builtin_template("arction.watchdog_window")
    with pytest.raises(TypeError):
        BUILTIN_TEMPLATES["x"] = template  # type: ignore[index]
    with pytest.raises(dataclasses.FrozenInstanceError):
        template.name = "Changed"  # type: ignore[misc]
    instance = template.instance_data("smech:w")
    instance["name"] = "Mutated"
    assert get_builtin_template("arction.watchdog_window").name == "Windowed watchdog"
    assert "diagnostic_coverage_pct" not in instance  # indicative DC is never a value
    with pytest.raises(ValueError, match="Unknown built-in"):
        get_builtin_template("arction.nope")


def test_instance_isolation_across_projects(upgraded_template: Path, tmp_path: Path) -> None:
    root_a = _copy(upgraded_template, tmp_path, "a")
    root_b = _copy(upgraded_template, tmp_path, "b")
    a, b = ProjectSession(root_a), ProjectSession(root_b)
    templates = call(a, "safety.listMechanismTemplates")
    assert templates["read_only"] is True and len(templates["templates"]) == len(BUILTIN_TEMPLATES)
    preview = call(a, "safety.instantiateMechanismPreview", template_id="arction.watchdog_window",
                   protected_element_refs=["ecu:domain_controller_1"])
    assert preview["instance"]["template_ref"] == "arction.watchdog_window"
    assert a.version == 0
    with pytest.raises(ValueError, match="Unknown protected element"):
        call(a, "safety.instantiateMechanism", template_id="arction.watchdog_window",
             protected_element_refs=["ecu:missing"])
    with pytest.raises(ValueError, match="cannot start as 'verified'"):
        call(a, "safety.instantiateMechanism", template_id="arction.watchdog_window",
             overrides={"status": "verified"})
    for s in (a, b):
        call(s, "safety.instantiateMechanism", template_id="arction.watchdog_window",
             protected_element_refs=["ecu:domain_controller_1"])
        call(s, "project.save")
    mech_a = a.report.graphs["default"].safety_mechanisms["smech:watchdog_window"]
    assert mech_a.template_version == "1.0.0" and mech_a.status == "planned"
    b_yaml = (root_b / "safety/mechanisms.yaml").read_text(encoding="utf-8")

    update(a, "smech:watchdog_window", name="ADAS window watchdog",
           diagnostic_test_interval_ms=20.0)
    call(a, "project.save")
    assert a.report.graphs["default"].safety_mechanisms[
        "smech:watchdog_window"
    ].diagnostic_test_interval_ms == 20.0
    assert (root_b / "safety/mechanisms.yaml").read_text(encoding="utf-8") == b_yaml
    assert get_builtin_template("arction.watchdog_window").name == "Windowed watchdog"
    second = call(a, "safety.instantiateMechanism", template_id="arction.watchdog_window")
    assert second["id"] == "smech:watchdog_window_2"


def test_local_template_pack(session: ProjectSession, tmp_path: Path) -> None:
    pack = tmp_path / "pack.yaml"
    pack.write_text(
        "pack_id: acme\nversion: '2.1'\ntemplates:\n"
        "  - template_id: acme.brake_monitor\n    version: '2.1.0'\n"
        "    name: Brake pressure monitor\n    mechanism_type: plausibility\n",
        encoding="utf-8",
    )
    loaded = call(session, "safety.loadTemplatePack", path=str(pack))
    assert loaded["persisted"] is False
    assert [t["template_id"] for t in loaded["templates"]] == ["acme.brake_monitor"]
    listed = call(session, "safety.listMechanismTemplates")
    assert all(t["template_id"].startswith("arction.") for t in listed["templates"])
    result = call(session, "safety.instantiateMechanism", template_id="acme.brake_monitor",
                  pack_path=str(pack), code="SM90")
    mech = session.report.graphs["default"].safety_mechanisms[result["id"]]
    assert (mech.template_ref, mech.template_version, mech.code) == (
        "acme.brake_monitor", "2.1.0", "SM90"
    )
    with pytest.raises(TemplatePackError, match="reserved"):
        parse_template_pack(
            '{"pack_id": "x", "version": "1.0", "templates": [{"template_id": "arction.y", '
            '"version": "1.0", "name": "Y", "mechanism_type": "t"}]}',
            path="p.json",
        )
    with pytest.raises(TemplatePackError, match="templates"):
        parse_template_pack("pack_id: x\nversion: '1.0'\n", path="p.yaml")


EVIDENCE_YAML = """\
verification_evidences:
  - id: evid:draft
    title: Draft report
    kind: test_report
    status: draft
  - id: evid:old
    title: Expired report
    kind: test_report
    status: valid
    expires_at: '2020-01-01'
  - id: evid:hil
    title: HIL campaign
    kind: bench_hil
    status: valid
    verified_at: '2026-11-30'
safety_mechanisms:
  - id: smech:handmade
    code: SM99
    name: Hand-authored verified mechanism
    status: verified
    evidence_refs: [evid:old]
"""


def test_mechanism_evidence_gate(session: ProjectSession, project: Path) -> None:
    write(project, "safety/evidence.yaml", EVIDENCE_YAML)
    s = ProjectSession(project)
    findings = drc(s, "DRC-SAF-007")
    assert [f.entity_id for f in findings] == ["smech:handmade"]
    assert findings[0].severity.value == "ERROR" and "evid:old is expired" in findings[0].message

    call(s, "safety.instantiateMechanism", template_id="arction.e2e_receiver_check")
    mech_id = "smech:e2e_receiver_check"
    for refs, pattern in (([], "none linked"), (["evid:draft"], "draft"),
                          (["evid:old"], "expired"), (["evid:nope"], "Unknown")):
        with pytest.raises(ValueError, match=pattern):
            call(s, "safety.setMechanismStatus", id=mech_id, status="verified",
                 evidence_refs=refs)
    call(s, "safety.setMechanismStatus", id=mech_id, status="implemented")
    result = call(s, "safety.setMechanismStatus", id=mech_id, status="verified",
                  evidence_refs=["evid:old", "evid:hil"])
    assert result["valid_evidence_refs"] == ["evid:hil"]
    assert s.report.graphs["default"].safety_mechanisms[mech_id].status == "verified"
    assert [f.entity_id for f in drc(s, "DRC-SAF-007")] == ["smech:handmade"]

    listed = call(s, "safety.listMechanisms", status="verified", evidence_state="invalid")
    assert [r["id"] for r in listed["rows"]] == ["smech:handmade"]
    assert listed["rows"][0]["verification_blocked"] is True
    assert listed["status_counts"]["verified"] == 2
    undo(s)
    assert s.report.graphs["default"].safety_mechanisms[mech_id].status == "implemented"


def test_import_sm01_sm76_from_descriptions(session: ProjectSession, project: Path) -> None:
    preview = call(session, "safety.importMechanismsPreview", source="project",
                   expected_codes="SM01-SM76")
    report = preview["report"]
    assert report["ratio"] == "76/76" and report["complete"] is True
    assert report["missing_codes"] == [] and report["duplicates"] == []
    assert session.version == 0
    call(session, "safety.importMechanisms", source="project", expected_codes="SM01-SM76")
    graph = session.report.graphs["default"]
    mechanisms = {m.code: m for m in graph.safety_mechanisms.values()}
    assert sorted(mechanisms) == [f"SM{n:02d}" for n in range(1, 77)]
    sm14 = mechanisms["SM14"]
    assert sm14.failure_mode_ids == ["fm:frm.availabledischargepower::loss"]
    assert sm14.protected_element_refs == ["frm:availabledischargepower"]
    assert sm14.original_text == (
        "Expire discharge power and select conservative limits / "
        "限值报文过期不得继续使用旧高功率值；受控降额"  # noqa: RUF001
    )
    assert sm14.status == "planned"
    sm08 = mechanisms["SM08"]  # one of five segments in a power-domain description
    assert sm08.protected_element_refs == ["pwr:body"]
    for mech in graph.safety_mechanisms.values():
        for ref in mech.protected_element_refs:
            assert graph.nx_graph.has_node(ref)
    assert drc(session, "DRC-SAF-007") == []

    again = call(session, "safety.importMechanismsPreview", source="project")
    assert again["report"]["imported_codes"] == []
    assert len(again["report"]["already_present_codes"]) == 76
    assert call(session, "safety.importMechanisms", source="project")["applied"] is False
    call(session, "project.save")
    assert len(ProjectSession(project).report.graphs["default"].safety_mechanisms) == 76
    undo(session)
    assert session.report.graphs["default"].safety_mechanisms == {}


def test_import_sm01_sm76_from_spf_markdown(session: ProjectSession) -> None:
    if not SPF_REVIEW.is_file():
        pytest.skip("/ee-arch-example1-SPF.md not mounted")
    result = call(session, "safety.importMechanisms", source="markdown", path=str(SPF_REVIEW))
    report = result["report"]
    assert report["ratio"] == "76/76" and report["complete"] is True
    assert report["unexpected_codes"] == []
    # Check every imported code, original text and failure mode directly against
    # the review table, independently of the importer's own completeness report.
    expected = {}
    for line in SPF_REVIEW.read_text(encoding="utf-8").splitlines():
        if line.startswith("|SM"):
            code, failure, _, _, _, original = line.strip("|").split("|")
            expected[code] = (original, [failure.split("`")[1]])
    assert sorted(expected) == [f"SM{n:02d}" for n in range(1, 77)]
    assert {
        m.code: (m.original_text, m.failure_mode_ids)
        for m in session.report.graphs["default"].safety_mechanisms.values()
    } == expected
    sm01 = next(m for m in session.report.graphs["default"].safety_mechanisms.values()
                if m.code == "SM01")
    assert sm01.original_text == "检查调度表丢周期；本地维持近光并保留手动雨刮"  # noqa: RUF001
    assert sm01.failure_mode_ids == ["fm:bus.lin_3::bus_off"]
    assert sm01.protected_element_refs == ["bus:lin_3"]
    assert "仍为单点" in sm01.description


def test_import_csv_many_to_many_and_report(session: ProjectSession) -> None:
    content = (
        "code,failure_mode_ids,text\n"
        "SM90,fm:bus.lin_3::bus_off;fm:frm.leaddistance::loss,Shared monitor / 共用监测\n"
        "SM91,fm:frm.leaddistance::loss,Second monitor\n"
        "SM93,fm:bad,Broken id\n"
        "SM91,fm:comp.adaptivecruisecontrol::omission,Second monitor (other source)\n"
    )
    preview = call(session, "safety.importMechanismsPreview", source="csv", content=content)
    report = preview["report"]
    assert report["missing_codes"] == ["SM92"]
    assert report["duplicates"] == [{"code": "SM91", "occurrences": 2, "conflicting_text": True}]
    assert report["invalid_failure_mode_ids"] == [{"code": "SM93", "failure_mode_id": "fm:bad"}]
    call(session, "safety.importMechanisms", source="csv", content=content)
    mechs = {m.code: m for m in session.report.graphs["default"].safety_mechanisms.values()}
    assert len(mechs["SM90"].failure_mode_ids) == 2  # one mechanism -> many failure modes
    assert mechs["SM91"].failure_mode_ids == [
        "fm:frm.leaddistance::loss", "fm:comp.adaptivecruisecontrol::omission",
    ]
    assert mechs["SM91"].original_text == "Second monitor"
    shared = [m.code for m in mechs.values() if "fm:frm.leaddistance::loss" in m.failure_mode_ids]
    assert sorted(shared) == ["SM90", "SM91"]  # one failure mode -> many mechanisms
    json_content = json.dumps([{"code": "SM95", "failure_mode_ids": [], "text": "JSON"}])
    out = call(session, "safety.importMechanisms", source="json", content=json_content)
    assert out["report"]["imported_codes"] == ["SM95"]


def test_markdown_parser_and_plan_are_pure() -> None:
    records = parse_markdown(
        "|编号|失效模式|基线|当前|结论|要求|\n|---|---|---|---|---|---|\n"
        "|SM01|LightingLIN <br>`fm:bus.lin_3::bus_off`|1|1|仍为单点|检查调度表|\n"
    )
    assert len(records) == 1 and records[0].original_text == "检查调度表"
    plan = plan_mechanism_import(records, existing={}, entity_exists=lambda ref: False)
    assert plan.rows[0]["id"] == "smech:sm01" and "protected_element_refs" not in plan.rows[0]
    assert plan.report["unresolved_elements"] == [{"code": "SM01", "element_ref": "bus:lin_3"}]


# --------------------------------------------------------------------------------------
# Shared view payload
# --------------------------------------------------------------------------------------


def test_export_hara_payload_contract(session: ProjectSession) -> None:
    migrated(session)
    call(session, "safety.importMechanisms", source="project")
    call(session, "safety.approveHazardousEvent", id="he:sg03", approved_asil="ASIL_D",
         approver="SM", timestamp=TS)
    graph = session.report.graphs["default"]
    now = datetime(2026, 12, 18, tzinfo=UTC)
    payload = export_hara_payload(graph, now=now)
    assert payload == export_hara_payload(graph, now=now)
    json.dumps(payload)  # JSON-serializable
    for key in ("items", "scenarios", "hazards", "hazardous_events", "safety_goals", "fsrs",
                "tsrs", "evidences", "asil", "mechanisms", "summary"):
        assert key in payload
    assert payload["enabled"] is True
    assert [g["code"] for g in payload["safety_goals"]] == [f"SG{n:02d}" for n in range(1, 15)]
    he = next(e for e in payload["hazardous_events"] if e["id"] == "he:sg03")
    assert he["suggested_asil"] == "ASIL_D" and he["approval_status"] == "approved"
    assert he["stale"] is False and he["matrix_version"] == "ISO26262-2018-v1"
    summary = payload["summary"]
    assert summary["hazardous_events"] == 14 and summary["mechanisms"] == 76
    assert summary["event_approval"]["approved"] == 1
    assert summary["mechanism_status"] == {"planned": 76, "implemented": 0, "verified": 0}
    rpc = call(session, "safety.getHaraPayload")
    assert rpc["summary"]["safety_goals"] == 14


def test_variants_only_edit_keeps_approval(session: ProjectSession) -> None:
    migrated(session)
    call(session, "safety.approveHazardousEvent", id="he:sg05", approved_asil="ASIL_D",
         approver="SM", timestamp=TS)
    scen_id = session.report.graphs["default"].hazardous_events["he:sg05"].scenario_ref or ""
    data = {**row_data(session, scen_id), "variants": ["default"]}
    preview = call(session, "safety.editHaraSourcePreview", id=scen_id, data=data)
    assert preview["changed_fields"] == ["variants"] and preview["invalidated"] == []
    with pytest.raises(ValueError, match="No changes"):
        call(session, "safety.editHaraSourcePreview", id=scen_id, data=row_data(session, scen_id))


def test_propagation_chain_and_requirement_targets(session: ProjectSession) -> None:
    chain = call(session, "safety.analyzeAsilPropagation", target_id="fc:sideobjectmask",
                 proposed_asil="ASIL_C")
    assert chain["target"]["kind"] == "functional_chains" and chain["chains"] == [
        "fc:sideobjectmask"
    ]
    req = call(session, "safety.analyzeAsilPropagation",
               target_id="req:adas_warn_of_blind_spot_occupancy", proposed_asil="ASIL_C")
    assert req["chains"] == ["fc:sideobjectmask"]
    lower = call(session, "safety.analyzeAsilPropagation", target_id="fc:sideobjectmask",
                 proposed_asil="QM")
    assert lower["target"]["direction"] == "lower" and lower["warnings"]
    assert [c["change_id"] for c in lower["changes"]] == ["fc:sideobjectmask"]  # never downstream
    with pytest.raises(ValueError, match="Invalid ASIL"):
        call(session, "safety.analyzeAsilPropagation", target_id="fc:sideobjectmask",
             proposed_asil="ASIL_E")
    with pytest.raises(ValueError, match="target_id must be"):
        call(session, "safety.analyzeAsilPropagation", target_id="comp:x", proposed_asil="QM")
