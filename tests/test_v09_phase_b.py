"""Arction v0.9 Phase B tests: COL01 semantic 3-way merge & COL03 ReqIF 1.2 round-trip."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.cli import app
from arction.core.loader import load_project
from arction.editor.documents import parse, render_if_changed
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession
from arction.editor.sync import semantic_merge_sources
from arction.importers.reqif_exchange import (
    export_reqif_xml,
    import_reqif_into_project,
    parse_reqif_bytes,
)

runner = CliRunner()


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content.lstrip("\n"), encoding="utf-8")


def _col01_project(root: Path) -> Path:
    _write(
        root,
        "arction.yaml",
        """
project_name: Col01Merge
schema_version: '1.6'
default_variant: base
""",
    )
    _write(
        root,
        "variants/variants.yaml",
        """
variants:
  - id: base
    name: Base
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
# Header comment preserved on zero-noise save
ecus:
  - id: ecu:gw
    name: Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ip_address: 10.0.0.1
    description: Primary vehicle gateway
    bus_interfaces:
      - id: can1
        protocol: CAN_FD
        max_bitrate_bps: 500000
  - id: ecu:bms
    name: BMS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
networks:
  - id: bus:can1
    name: CAN1
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:bms]
""",
    )
    _write(
        root,
        "functional/fn.yaml",
        """
functions:
  - id: fn:energy
    name: Energy Mgmt
    component_refs: [comp:bms_ctrl]
logical_components:
  - id: comp:bms_ctrl
    name: BMS Controller
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        """
software_allocations:
  - id: alloc:bms_ctrl
    name: BMS Ctrl Alloc
    component_ref: comp:bms_ctrl
    ecu_ref: ecu:bms
""",
    )
    return root


# --------------------------------------------------------------------------------------
# COL01: Zero-noise serialization & object-level semantic three-way merge
# --------------------------------------------------------------------------------------


def test_col01_ac5_zero_noise_resave_produces_zero_diff(tmp_path: Path) -> None:
    """COL01-AC5: Re-saving an unmodified project produces strictly zero diff."""
    root = _col01_project(tmp_path / "zero_noise")
    before = read_sources(root)

    # Direct document render_if_changed preserves comments and formatting byte-for-byte
    hw_text = before["topology/hw.yaml"]
    assert render_if_changed(parse(hw_text), hw_text) == hw_text

    session = ProjectSession(root)
    try:
        # Update an entity with the exact same fields (even in different key order) -> zero diff
        row = session.call("entity.get", {"version": session.version, "id": "ecu:gw"})
        reordered = {k: row["data"][k] for k in reversed(list(row["data"]))}
        session.call(
            "entity.update",
            {
                "version": session.version,
                "id": "ecu:gw",
                "file": row["file"],
                "kind": row["kind"],
                "data": reordered,
            },
        )
        session.call("project.save", {"version": session.version})
    finally:
        session.close()

    assert read_sources(root) == before


def test_col01_ac1_disjoint_field_edits_auto_merge_cleanly(tmp_path: Path) -> None:
    """COL01-AC1: Concurrent edits to unrelated fields on the same ECU auto-merge."""
    root = _col01_project(tmp_path / "disjoint")
    session = ProjectSession(root)
    try:
        # Local Studio edits ecu:gw.description
        row = session.call("entity.get", {"version": session.version, "id": "ecu:gw"})
        row["data"]["description"] = "Local Studio updated description"
        session.call("entity.update", {"version": session.version, **row})

        # External Git pull updates ecu:gw.ip_address and adds a second bus_interface
        hw_path = root / "topology/hw.yaml"
        hw_path.write_text(
            hw_path.read_text(encoding="utf-8")
            .replace("ip_address: 10.0.0.1", "ip_address: 10.0.0.99")
            .replace(
                "max_bitrate_bps: 500000\n",
                "max_bitrate_bps: 500000\n"
                "      - id: can2\n"
                "        protocol: CAN_FD\n"
                "        max_bitrate_bps: 500000\n",
            ),
            encoding="utf-8",
        )

        status = session.call("project.externalStatus", {})
        assert status["changed"] is True
        review = session.call(
            "project.externalReview",
            {"version": session.version, "revision": status["revision"]},
        )
        assert review["has_conflicts"] is False
        assert review["field_conflicts"] == []
        assert review["reference_conflicts"] == []
        assert "Topology" in review["affected_views"]
        assert any(m["entity_id"] == "ecu:gw" for m in review["auto_merged"])

        # Apply clean merge and verify both edits survived
        session.call(
            "project.externalApply",
            {"version": session.version, "revision": status["revision"], "resolutions": {}},
        )
        merged_gw = session.call("entity.get", {"version": session.version, "id": "ecu:gw"})
        assert merged_gw["data"]["description"] == "Local Studio updated description"
        assert merged_gw["data"]["ip_address"] == "10.0.0.99"
        assert {i["id"] for i in merged_gw["data"]["bus_interfaces"]} == {"can1", "can2"}
    finally:
        session.close()


def test_col01_ac2_ac4_same_field_conflict_adjudication_and_safe_cancel(tmp_path: Path) -> None:
    """COL01-AC2/AC4: Same-field conflict needs explicit resolution; cancel leaves no mutation."""
    root = _col01_project(tmp_path / "conflict")
    session = ProjectSession(root)
    try:
        row = session.call("entity.get", {"version": session.version, "id": "ecu:gw"})
        row["data"]["ip_address"] = "10.0.1.10"
        session.call("entity.update", {"version": session.version, **row})
        studio_sources_before = dict(session.sources)

        hw_path = root / "topology/hw.yaml"
        hw_path.write_text(
            hw_path.read_text(encoding="utf-8").replace(
                "ip_address: 10.0.0.1", "ip_address: 10.0.2.20"
            ),
            encoding="utf-8",
        )
        disk_before = read_sources(root)

        status = session.call("project.externalStatus", {})
        review = session.call(
            "project.externalReview",
            {"version": session.version, "revision": status["revision"]},
        )
        assert review["has_conflicts"] is True
        assert len(review["field_conflicts"]) == 1
        fc = review["field_conflicts"][0]
        assert fc["entity_id"] == "ecu:gw"
        assert fc["field_path"] == "ip_address"
        assert fc["base_value"] == "10.0.0.1"
        assert fc["local_value"] == "10.0.1.10"
        assert fc["remote_value"] == "10.0.2.20"
        assert "Topology" in review["affected_views"]

        # COL01-AC4: Cancel (do not apply) leaves disk & Studio memory untouched
        assert read_sources(root) == disk_before
        assert session.sources == studio_sources_before

        # Unresolved apply must be rejected
        with pytest.raises(ValueError, match="Resolve"):
            session.call(
                "project.externalApply",
                {"version": session.version, "revision": status["revision"], "resolutions": {}},
            )

        # Resolve explicitly with custom value
        session.call(
            "project.externalApply",
            {
                "version": session.version,
                "revision": status["revision"],
                "field_resolutions": {fc["conflict_key"]: {"value": "10.0.9.9"}},
            },
        )
        resolved_gw = session.call("entity.get", {"version": session.version, "id": "ecu:gw"})
        assert resolved_gw["data"]["ip_address"] == "10.0.9.9"
    finally:
        session.close()


def test_col01_ac3_delete_or_rename_referenced_entity_triggers_reference_conflict(
    tmp_path: Path,
) -> None:
    """COL01-AC3: Deleting/renaming a referenced entity raises reference_conflict."""
    root = _col01_project(tmp_path / "ref_conflict")
    base = read_sources(root)

    # Disk deletes ecu:bms (while deployment/deploy.yaml alloc:bms_ctrl still references ecu:bms
    # and local adds a new allocation referencing ecu:bms)
    disk = dict(base)
    disk["topology/hw.yaml"] = (
        "ecus:\n"
        "  - id: ecu:gw\n"
        "    name: Gateway\n"
        "    ecu_type: CENTRAL_COMPUTE\n"
        "    asil_capability: ASIL_D\n"
        "    os_platform: AUTOSAR_AP\n"
        "    ip_address: 10.0.0.1\n"
        "    description: Primary vehicle gateway\n"
        "networks:\n"
        "  - id: bus:can1\n"
        "    name: CAN1\n"
        "    bus_type: CAN_FD\n"
        "    bitrate_bps: 500000\n"
        "    data_bitrate_bps: 2000000\n"
        "    nodes: [ecu:gw]\n"
    )
    local = dict(base)
    local["deployment/deploy.yaml"] = (
        base["deployment/deploy.yaml"]
        + "  - id: alloc:bms_diag\n"
        "    name: BMS Diag\n"
        "    component_ref: comp:bms_ctrl\n"
        "    ecu_ref: ecu:bms\n"
    )

    result = semantic_merge_sources(base, local, disk)
    assert result.has_conflicts is True
    assert result.reference_conflicts
    assert any(
        rc.deleted_entity_id == "ecu:bms" and rc.referencing_entity_id == "alloc:bms_diag"
        for rc in result.reference_conflicts
    )
    assert "Deployment" in result.affected_views

    # Resolving by restoring the deleted entity resolves all reference conflicts cleanly
    res_map = {rc.conflict_key: "restore_entity" for rc in result.reference_conflicts}
    resolved = semantic_merge_sources(base, local, disk, reference_resolutions=res_map)
    assert resolved.has_conflicts is False
    assert "ecu:bms" in resolved.merged["topology/hw.yaml"]


# --------------------------------------------------------------------------------------
# COL03: Local ReqIF 1.2 import, idempotency, suspect review, no silent delete, round-trip
# --------------------------------------------------------------------------------------

_SAMPLE_REQIF_V1 = """<?xml version="1.0" encoding="UTF-8"?>
<REQ-IF xmlns="http://www.omg.org/spec/ReqIF/20110401/reqif.xsd"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <THE-HEADER>
    <REQ-IF-HEADER IDENTIFIER="hdr-1">
      <REQ-IF-VERSION>1.2</REQ-IF-VERSION>
      <TITLE>Brake &amp; OTA Requirements</TITLE>
    </REQ-IF-HEADER>
  </THE-HEADER>
  <CORE-CONTENT>
    <REQ-IF-CONTENT>
      <DATATYPES>
        <DATATYPE-DEFINITION-STRING IDENTIFIER="dt-str" LONG-NAME="String" MAX-LENGTH="2048"/>
        <DATATYPE-DEFINITION-XHTML IDENTIFIER="dt-xhtml" LONG-NAME="XHTML"/>
        <DATATYPE-DEFINITION-ENUMERATION IDENTIFIER="dt-asil" LONG-NAME="ASIL">
          <SPECIFIED-VALUES>
            <ENUM-VALUE IDENTIFIER="ev-asil-d" LONG-NAME="ASIL_D"/>
            <ENUM-VALUE IDENTIFIER="ev-asil-b" LONG-NAME="ASIL_B"/>
          </SPECIFIED-VALUES>
        </DATATYPE-DEFINITION-ENUMERATION>
        <DATATYPE-DEFINITION-ENUMERATION IDENTIFIER="dt-prio" LONG-NAME="Priority">
          <SPECIFIED-VALUES>
            <ENUM-VALUE IDENTIFIER="ev-high" LONG-NAME="High"/>
          </SPECIFIED-VALUES>
        </DATATYPE-DEFINITION-ENUMERATION>
      </DATATYPES>
      <SPEC-TYPES>
        <SPEC-OBJECT-TYPE IDENTIFIER="sot-sys" LONG-NAME="SystemRequirement">
          <SPEC-ATTRIBUTES>
            <ATTRIBUTE-DEFINITION-STRING IDENTIFIER="ad-fid" LONG-NAME="ReqIF.ForeignID">
              <TYPE><DATATYPE-DEFINITION-STRING-REF>dt-str</DATATYPE-DEFINITION-STRING-REF></TYPE>
            </ATTRIBUTE-DEFINITION-STRING>
            <ATTRIBUTE-DEFINITION-STRING IDENTIFIER="ad-name" LONG-NAME="ReqIF.Name">
              <TYPE><DATATYPE-DEFINITION-STRING-REF>dt-str</DATATYPE-DEFINITION-STRING-REF></TYPE>
            </ATTRIBUTE-DEFINITION-STRING>
            <ATTRIBUTE-DEFINITION-XHTML IDENTIFIER="ad-text" LONG-NAME="ReqIF.Text">
              <TYPE><DATATYPE-DEFINITION-XHTML-REF>dt-xhtml</DATATYPE-DEFINITION-XHTML-REF></TYPE>
            </ATTRIBUTE-DEFINITION-XHTML>
            <ATTRIBUTE-DEFINITION-ENUMERATION IDENTIFIER="ad-asil" LONG-NAME="ASIL">
              <TYPE><DATATYPE-DEFINITION-ENUMERATION-REF>dt-asil</DATATYPE-DEFINITION-ENUMERATION-REF></TYPE>
            </ATTRIBUTE-DEFINITION-ENUMERATION>
            <ATTRIBUTE-DEFINITION-ENUMERATION IDENTIFIER="ad-prio" LONG-NAME="Priority">
              <TYPE><DATATYPE-DEFINITION-ENUMERATION-REF>dt-prio</DATATYPE-DEFINITION-ENUMERATION-REF></TYPE>
            </ATTRIBUTE-DEFINITION-ENUMERATION>
          </SPEC-ATTRIBUTES>
        </SPEC-OBJECT-TYPE>
        <SPEC-RELATION-TYPE IDENTIFIER="srt-refines" LONG-NAME="refines"/>
        <SPECIFICATION-TYPE IDENTIFIER="st-spec" LONG-NAME="MainSpec"/>
      </SPEC-TYPES>
      <SPEC-OBJECTS>
        <SPEC-OBJECT IDENTIFIER="DOORS-100" LONG-NAME="Top Vehicle Safety">
          <TYPE><SPEC-OBJECT-TYPE-REF>sot-sys</SPEC-OBJECT-TYPE-REF></TYPE>
          <VALUES>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="REQ-SYS-100">
              <DEFINITION><ATTRIBUTE-DEFINITION-STRING-REF>ad-fid</ATTRIBUTE-DEFINITION-STRING-REF></DEFINITION>
            </ATTRIBUTE-VALUE-STRING>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="Top Vehicle Safety">
              <DEFINITION><ATTRIBUTE-DEFINITION-STRING-REF>ad-name</ATTRIBUTE-DEFINITION-STRING-REF></DEFINITION>
            </ATTRIBUTE-VALUE-STRING>
            <ATTRIBUTE-VALUE-XHTML>
              <DEFINITION><ATTRIBUTE-DEFINITION-XHTML-REF>ad-text</ATTRIBUTE-DEFINITION-XHTML-REF></DEFINITION>
              <THE-VALUE>
                <xhtml:div>Vehicle shall maintain braking authority.</xhtml:div>
              </THE-VALUE>
            </ATTRIBUTE-VALUE-XHTML>
            <ATTRIBUTE-VALUE-ENUMERATION>
              <DEFINITION><ATTRIBUTE-DEFINITION-ENUMERATION-REF>ad-asil</ATTRIBUTE-DEFINITION-ENUMERATION-REF></DEFINITION>
              <VALUES><ENUM-VALUE-REF>ev-asil-d</ENUM-VALUE-REF></VALUES>
            </ATTRIBUTE-VALUE-ENUMERATION>
            <ATTRIBUTE-VALUE-ENUMERATION>
              <DEFINITION><ATTRIBUTE-DEFINITION-ENUMERATION-REF>ad-prio</ATTRIBUTE-DEFINITION-ENUMERATION-REF></DEFINITION>
              <VALUES><ENUM-VALUE-REF>ev-high</ENUM-VALUE-REF></VALUES>
            </ATTRIBUTE-VALUE-ENUMERATION>
          </VALUES>
        </SPEC-OBJECT>
        <SPEC-OBJECT IDENTIFIER="DOORS-101" LONG-NAME="Brake Command Latency">
          <TYPE><SPEC-OBJECT-TYPE-REF>sot-sys</SPEC-OBJECT-TYPE-REF></TYPE>
          <VALUES>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="REQ-SYS-101">
              <DEFINITION><ATTRIBUTE-DEFINITION-STRING-REF>ad-fid</ATTRIBUTE-DEFINITION-STRING-REF></DEFINITION>
            </ATTRIBUTE-VALUE-STRING>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="Brake Command Latency">
              <DEFINITION><ATTRIBUTE-DEFINITION-STRING-REF>ad-name</ATTRIBUTE-DEFINITION-STRING-REF></DEFINITION>
            </ATTRIBUTE-VALUE-STRING>
            <ATTRIBUTE-VALUE-XHTML>
              <DEFINITION><ATTRIBUTE-DEFINITION-XHTML-REF>ad-text</ATTRIBUTE-DEFINITION-XHTML-REF></DEFINITION>
              <THE-VALUE>
                <xhtml:div>End-to-end brake latency shall not exceed 20 ms.</xhtml:div>
              </THE-VALUE>
            </ATTRIBUTE-VALUE-XHTML>
            <ATTRIBUTE-VALUE-ENUMERATION>
              <DEFINITION><ATTRIBUTE-DEFINITION-ENUMERATION-REF>ad-asil</ATTRIBUTE-DEFINITION-ENUMERATION-REF></DEFINITION>
              <VALUES><ENUM-VALUE-REF>ev-asil-d</ENUM-VALUE-REF></VALUES>
            </ATTRIBUTE-VALUE-ENUMERATION>
          </VALUES>
        </SPEC-OBJECT>
      </SPEC-OBJECTS>
      <SPEC-RELATIONS>
        <SPEC-RELATION IDENTIFIER="srel-1">
          <TYPE><SPEC-RELATION-TYPE-REF>srt-refines</SPEC-RELATION-TYPE-REF></TYPE>
          <SOURCE><SPEC-OBJECT-REF>DOORS-101</SPEC-OBJECT-REF></SOURCE>
          <TARGET><SPEC-OBJECT-REF>DOORS-100</SPEC-OBJECT-REF></TARGET>
        </SPEC-RELATION>
      </SPEC-RELATIONS>
      <SPECIFICATIONS>
        <SPECIFICATION IDENTIFIER="spec-1" LONG-NAME="Safety Spec">
          <TYPE><SPECIFICATION-TYPE-REF>st-spec</SPECIFICATION-TYPE-REF></TYPE>
          <CHILDREN>
            <SPEC-HIERARCHY IDENTIFIER="sh-1">
              <OBJECT><SPEC-OBJECT-REF>DOORS-100</SPEC-OBJECT-REF></OBJECT>
              <CHILDREN>
                <SPEC-HIERARCHY IDENTIFIER="sh-2">
                  <OBJECT><SPEC-OBJECT-REF>DOORS-101</SPEC-OBJECT-REF></OBJECT>
                </SPEC-HIERARCHY>
              </CHILDREN>
            </SPEC-HIERARCHY>
          </CHILDREN>
        </SPECIFICATION>
      </SPECIFICATIONS>
    </REQ-IF-CONTENT>
  </CORE-CONTENT>
  <TOOL-EXTENSIONS>
    <REQ-IF-TOOL-EXTENSION><VENDOR-CUSTOM-BLOB/></REQ-IF-TOOL-EXTENSION>
  </TOOL-EXTENSIONS>
</REQ-IF>
"""


def test_col03_reqif_idempotent_update_no_silent_delete_and_roundtrip(tmp_path: Path) -> None:
    """COL03-AC1..AC4: Idempotent import, suspect review, no silent delete, round-trip."""
    root = tmp_path / "reqif_proj"
    _write(root, "arction.yaml", "project_name: ReqifTest\nschema_version: '1.6'\n")
    _write(
        root,
        "functional/fn.yaml",
        """
functions:
  - id: fn:aeb
    name: AEB
    req_refs: [REQ-SYS-101]
""",
    )
    reqif_v1 = tmp_path / "doors_export.reqif"
    reqif_v1.write_text(_SAMPLE_REQIF_V1, encoding="utf-8")

    # First import via CLI --apply
    res1 = runner.invoke(
        app,
        [
            "import",
            "reqif",
            str(reqif_v1),
            str(root),
            "--apply",
            "--report-json",
            str(tmp_path / "r1.json"),
        ],
    )
    assert res1.exit_code == 0, res1.output
    report1 = json.loads((tmp_path / "r1.json").read_text(encoding="utf-8"))
    assert len(report1["added"]) == 2
    assert any(
        item["field"] == "TOOL-EXTENSIONS"
        for item in report1["exchange_report"]["unsupported_fields"]
    )

    loaded1 = load_project(root)
    assert loaded1.errors == []
    reqs1 = {r.id: r for r in loaded1.requirements}
    assert set(reqs1) == {"REQ-SYS-100", "REQ-SYS-101"}
    assert reqs1["REQ-SYS-101"].parent_ref == "REQ-SYS-100"
    assert reqs1["REQ-SYS-100"].external_enum_values["Priority"] == "High"
    assert reqs1["REQ-SYS-101"].external_relations[0].target_req_ref == "REQ-SYS-100"

    # COL03-AC1: Re-importing exact same file is strictly idempotent (zero duplicates / edits)
    sources_after_first = read_sources(root)
    plan_idem = import_reqif_into_project(reqif_v1, root, apply=True)
    assert plan_idem.added == []
    assert plan_idem.updated == []
    assert len(plan_idem.unchanged) == 2
    assert read_sources(root) == sources_after_first

    # COL03-AC2: Updating text preserves local function req_refs & marks suspect_review=True
    reqif_v2 = tmp_path / "doors_export.reqif"
    reqif_v2.write_text(
        _SAMPLE_REQIF_V1.replace(
            "End-to-end brake latency shall not exceed 20 ms.",
            "End-to-end brake latency shall not exceed 15 ms.",
        ),
        encoding="utf-8",
    )
    plan_upd = import_reqif_into_project(reqif_v2, root, apply=True)
    assert len(plan_upd.updated) == 1
    assert plan_upd.updated[0]["id"] == "REQ-SYS-101"
    assert plan_upd.updated[0]["suspect_review"] is True
    assert any(ref["entity_id"] == "fn:aeb" for ref in plan_upd.updated[0]["impacted_references"])

    loaded2 = load_project(root)
    assert loaded2.errors == []
    reqs2 = {r.id: r for r in loaded2.requirements}
    assert reqs2["REQ-SYS-101"].suspect_review is True
    assert "15 ms" in reqs2["REQ-SYS-101"].description
    assert loaded2.functions[0].req_refs == ["REQ-SYS-101"]

    # COL03-AC3: External deletion of locally referenced REQ-SYS-101 NEVER silently deletes it
    # Remove DOORS-101 from SPEC-OBJECTS and SPEC-HIERARCHY
    v3_xml = _SAMPLE_REQIF_V1
    start_obj = v3_xml.index('<SPEC-OBJECT IDENTIFIER="DOORS-101"')
    end_obj = v3_xml.index("</SPEC-OBJECT>", start_obj) + len("</SPEC-OBJECT>")
    v3_xml = v3_xml[:start_obj] + v3_xml[end_obj:]
    reqif_v3 = tmp_path / "doors_export.reqif"
    reqif_v3.write_text(v3_xml, encoding="utf-8")

    session = ProjectSession(root)
    try:
        preview = session.call(
            "reqif.previewImport",
            {"version": session.version, "path": str(reqif_v3)},
        )
        assert len(preview["externally_deleted"]) == 1
        ext_del = preview["externally_deleted"][0]
        assert ext_del["id"] == "REQ-SYS-101"
        assert ext_del["retained"] is True
        assert any(ref["entity_id"] == "fn:aeb" for ref in ext_del["impacted_references"])

        session.call(
            "reqif.applyImport",
            {"version": session.version, "path": str(reqif_v3)},
        )
        session.call("project.save", {"version": session.version})
    finally:
        session.close()

    loaded3 = load_project(root)
    assert loaded3.errors == []
    reqs3 = {r.id: r for r in loaded3.requirements}
    assert "REQ-SYS-101" in reqs3
    assert reqs3["REQ-SYS-101"].external_deleted is True

    # COL03-AC4: Export -> re-import round-trip preserves fields, enums, relations, and hierarchy
    exported = export_reqif_xml(
        list(loaded2.requirements),
        project_name="ReqifTest",
        out_path=tmp_path / "roundtrip.reqif",
    )
    assert exported.output_path is not None and exported.output_path.is_file()
    roundtrip_objs, rt_report = parse_reqif_bytes(
        exported.output_path.read_bytes(), source_name="roundtrip.reqif"
    )
    assert rt_report.mapped_entities["requirements"] == 2
    by_fid = {o.preferred_req_id: o for o in roundtrip_objs}
    assert by_fid["REQ-SYS-101"].parent_external_id == "DOORS-100"
    assert by_fid["REQ-SYS-100"].external_enum_values["Priority"] == "High"
    assert by_fid["REQ-SYS-101"].asil == "ASIL_D"
    assert by_fid["REQ-SYS-101"].external_relations[0][:2] == ("refines", "DOORS-100")

    # Also verify CLI export --format reqif
    out_dir = tmp_path / "cli_reqif_out"
    res_exp = runner.invoke(
        app,
        ["export", str(root), "--format", "reqif", "--out", str(out_dir)],
    )
    assert res_exp.exit_code == 0, res_exp.output
    assert (out_dir / "requirements.reqif").is_file()
