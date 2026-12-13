"""Stage 3 tests: ECAD harness derivation, narrow override precedence, KBL 2.4, and DRC-HW-003."""

from __future__ import annotations

import shutil
from pathlib import Path

from lxml import etree

from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.drc import HarnessConsistencyRule, Severity
from arction.exporters.harness import derive_wires, export_harness


def _clone(tmp_path: Path, example_poc_dir: Path, name: str = "poc") -> Path:
    dst = tmp_path / name
    shutil.copytree(example_poc_dir, dst)
    hrn = dst / "topology" / "harness"
    if hrn.exists():
        shutil.rmtree(hrn)
    return dst


def test_harness_derivation_kbl_integrity_and_eth_warning(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = _clone(tmp_path, example_poc_dir, "no_explicit_hrn")
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    result = derive_wires(graph)
    # Power-feed wires derived for all 6 ECUs + 1 redundant power_in on central_compute = 7
    pwr_wires = [w for w in result.wires if w.harness == "hrn:derived_power"]
    assert len(pwr_wires) == 7
    # Eth backbone has 3 ECU pinouts without explicit harness -> HRN-001 warning
    assert any("[HRN-001]" in w and "bus:eth_backbone" in w for w in result.warnings)

    # Export CSV + KBL and verify XML well-formedness & ID/IDREF integrity + determinism
    out1 = tmp_path / "h1"
    out2 = tmp_path / "h2"
    files1, _ = export_harness(graph, out1)
    files2, _ = export_harness(graph, out2)
    for p1, p2 in zip(files1, files2, strict=True):
        assert p1.read_bytes() == p2.read_bytes()

    kbl_root = etree.fromstring((out1 / "harness.kbl").read_bytes())
    all_ids = {el.get("id") for el in kbl_root.iter() if el.get("id")}
    # Every Part, Wire, Contact_point reference must resolve to an existing XML id
    for tag in ("Part", "Wire", "Contact_point"):
        for ref_el in kbl_root.iter(tag):
            assert ref_el.text in all_ids, f"Unresolved KBL ref <{tag}>{ref_el.text}</{tag}>"


def test_narrow_override_preserves_unrelated_derived_wires_on_same_pin(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    # Add sensor CAN pinouts so front_can has 3 ECUs (2 daisy-chain hops per CAN_H/CAN_L)
    pin_file = repo / "deployment" / "pinout_mapping.yaml"
    pin_file.write_text(
        pin_file.read_text(encoding="utf-8")
        + """
  - id: pinout:sens.front_can_h
    ecu_ref: ecu:sensor_ambient_light
    connector_id: conn:als_a
    pin: "1"
    logical_ref: bus:front_can
    expected_role: CAN_H
  - id: pinout:sens.front_can_l
    ecu_ref: ecu:sensor_ambient_light
    connector_id: conn:als_a
    pin: "2"
    logical_ref: bus:front_can
    expected_role: CAN_L
  - id: pinout:hl.front_can_h
    ecu_ref: ecu:actuator_matrix_headlight
    connector_id: conn:hl_a
    pin: "1"
    logical_ref: bus:front_can
    expected_role: CAN_H
  - id: pinout:hl.front_can_l
    ecu_ref: ecu:actuator_matrix_headlight
    connector_id: conn:hl_a
    pin: "2"
    logical_ref: bus:front_can
    expected_role: CAN_L
""",
        encoding="utf-8",
    )
    # Explicitly override ONLY the hop zonal_front <-> sensor_ambient_light (CAN_H) via a splice;
    # the second hop (sensor <-> headlight) sharing pin als_1.1 MUST stay!
    hrn_dir = repo / "topology" / "harness"
    hrn_dir.mkdir(parents=True)
    (hrn_dir / "front.yaml").write_text(
        """harnesses:
  - id: hrn:front_can
    name: FrontCanHarness
    splices:
      - id: splice:front_can_h
        name: FrontCanHSplice
    wires:
      - id: wire:front.zf_to_splice
        from:
          kind: ecu_pin
          ecu_ref: ecu:zonal_front
          connector_id: conn:zf_a
          pin: "A1"
        to:
          kind: splice
          splice_ref: splice:front_can_h
        bus_ref: bus:front_can
        cross_section_mm2: 0.35
      - id: wire:front.splice_to_sens
        from:
          kind: splice
          splice_ref: splice:front_can_h
        to:
          kind: ecu_pin
          ecu_ref: ecu:sensor_ambient_light
          connector_id: conn:als_a
          pin: "1"
        bus_ref: bus:front_can
        cross_section_mm2: 0.35
""",
        encoding="utf-8",
    )
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    res = derive_wires(graph)
    derived_can_h = [
        w for w in res.wires if w.source == "derived" and w.signal == "bus:front_can:CAN_H"
    ]
    # Hop 1 (zonal_front <-> sensor) overridden by routed splice path;
    # Hop 2 (sensor <-> headlight) touching the SAME pin als_1.1 is PRESERVED!
    assert len(derived_can_h) == 1
    assert derived_can_h[0].from_device == "ecu:sensor_ambient_light"
    assert derived_can_h[0].to_device == "ecu:actuator_matrix_headlight"
    # CAN_L derived wires have twisted_with set
    derived_can_l = [
        w for w in res.wires if w.source == "derived" and w.signal == "bus:front_can:CAN_L"
    ]
    assert len(derived_can_l) == 2
    assert any(w.twisted_with for w in derived_can_l)


def test_drc_hw_003_ampacity_role_and_twist_checks(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    hrn_dir = repo / "topology" / "harness"
    hrn_dir.mkdir(parents=True)
    (hrn_dir / "bad.yaml").write_text(
        """harnesses:
  - id: hrn:bad
    name: BadHarness
    wires:
      - id: wire:bad.role
        from:
          kind: ecu_pin
          ecu_ref: ecu:zonal_front
          connector_id: conn:zf_a
          pin: "A10"
        to:
          kind: ecu_pin
          ecu_ref: ecu:central_compute
          connector_id: conn:cc_eth
          pin: "E1"
        bus_ref: bus:eth_backbone
        cross_section_mm2: 0.35
        twisted_with: wire:bad.undersized
      - id: wire:bad.undersized
        from:
          kind: fuse
          fuse_ref: pwr:pdc_main.efuse_04
        to:
          kind: ecu_pin
          ecu_ref: ecu:zonal_front
          connector_id: conn:zf_a
          pin: "A10"
        fuse_ref: pwr:pdc_main.efuse_04
        cross_section_mm2: 0.5
""",
        encoding="utf-8",
    )
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []
    findings = HarnessConsistencyRule().check(graph)
    assert any(
        f.entity_id == "wire:bad.role"
        and f.severity == Severity.ERROR
        and "incompatible role" in f.message
        for f in findings
    )
    assert any(
        f.entity_id == "wire:bad.undersized"
        and f.severity == Severity.ERROR
        and "undersized" in f.message
        for f in findings
    )
    assert any(
        f.entity_id == "wire:bad.role"
        and f.severity == Severity.WARNING
        and "reciprocate" in f.message
        for f in findings
    )
