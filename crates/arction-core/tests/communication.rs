use arction_core::{check_project, load_project};
use std::fs;
use tempfile::tempdir;

#[test]
fn accepts_both_supported_manifest_versions() {
    let dir = tempdir().unwrap();
    for version in [1, 2] {
        fs::write(
            dir.path().join("arction.yaml"),
            format!("schema_version: {version}\n"),
        )
        .unwrap();
        let loaded = load_project(dir.path());
        assert!(loaded.project.is_some(), "{:?}", loaded.problems);
        assert_eq!(check_project(dir.path()).schema_version, version);
    }
}

fn project(version: u32, logical: &str, pdus: &str) -> tempfile::TempDir {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("arction.yaml"),
        format!("schema_version: {version}\npaths: {{communication: 'pack/*.yml'}}\n"),
    )
    .unwrap();
    fs::write(root.join("teams.yaml"),"teams: [{id: controls, name: Controls}]\ndomains: [{id: motion, name: Motion, default_owner: controls}]\n").unwrap();
    fs::create_dir(root.join("logical")).unwrap();
    fs::write(
        root.join("logical/signals.yaml"),
        format!("functions: [{{id: drive, name: Drive, domain: motion}}]\ninterfaces:\n{logical}"),
    )
    .unwrap();
    fs::create_dir(root.join("pack")).unwrap();
    fs::write(root.join("pack/messages.yml"), pdus).unwrap();
    dir
}

const SPEED: &str = "  - id: speed
    name: Speed
    kind: signal
    producer: drive
    payload_bytes: 2
    rate_hz: 10
    data_elements:
      - id: velocity
        name: Velocity
        type: uint
        length_bits: 16
        factor: 0.01
        unit: km/h
    domain: motion
";
const PDU: &str = "pdus:
  - id: motion-data
    name: Motion data
    length_kind: fixed
    length_bytes: 4
    e2e: {reserved_bits: 8}
    secoc: {reserved_bits: 8}
    mappings:
      - element: velocity
        start_bit: 0
        byte_order: little_endian
";

#[test]
fn bundle_includes_pdu_with_producer_domain_owner_and_nested_source_lines() {
    let dir = project(2, SPEED, PDU);
    let doc = serde_json::to_value(arction_core::build_pages_bundle(dir.path()).unwrap()).unwrap();
    assert_eq!(
        doc["model"]["pdus"][0]["resolved_owner"], "controls",
        "{}",
        doc["problems"]
    );
    assert_eq!(doc["model"]["pdus"][0]["source_span"]["start_line"], 2);
    assert_eq!(
        doc["model"]["interfaces"][0]["data_elements"][0]["unit"],
        "km/h"
    );
    assert_eq!(doc["data_element_spans"]["velocity"]["start_line"], 10);
}

fn codes(version: u32, logical: &str, pdus: &str) -> Vec<String> {
    check_project(project(version, logical, pdus).path())
        .problems
        .into_iter()
        .map(|p| p.code)
        .collect()
}

#[test]
fn v1_flags_both_v2_constructs_without_running_layout_rules() {
    let problems = codes(1, SPEED, &PDU.replace("start_bit: 0", "start_bit: 20"));
    assert_eq!(
        problems
            .iter()
            .filter(|c| *c == "requires_schema_v2")
            .count(),
        2
    );
    assert!(!problems.contains(&"mapping_out_of_bounds".into()));
}

#[test]
fn elements_and_pdus_share_global_ids_with_functions() {
    let problems = codes(
        2,
        &SPEED.replace("velocity", "drive"),
        &PDU.replace("motion-data", "drive"),
    );
    assert_eq!(problems.iter().filter(|c| *c == "duplicate_id").count(), 2);
}

#[test]
fn signal_layout_requires_exactly_one_valid_placement_per_element() {
    let second =
        "      - element: velocity\n        start_bit: 1\n        byte_order: big_endian\n";
    for (signal, pdus, code) in [
        (SPEED.into(), String::new(), "missing_element_mapping"),
        (
            SPEED.into(),
            PDU.replace("element: velocity", "interface: speed"),
            "invalid_signal_mapping",
        ),
        (
            SPEED.into(),
            PDU.replace(
                "element: velocity",
                "element: velocity\n        interface: speed",
            ),
            "invalid_signal_mapping",
        ),
        (
            SPEED.into(),
            PDU.replace("length_bytes: 4", "max_length_bytes: 4"),
            "invalid_pdu_length",
        ),
        (
            SPEED.into(),
            format!("{PDU}{second}"),
            "duplicate_element_mapping",
        ),
        (SPEED.into(), format!("{PDU}{second}"), "mapping_overlap"),
        (
            SPEED.into(),
            PDU.replace("start_bit: 0", "start_bit: 1"),
            "mapping_out_of_bounds",
        ),
        (
            SPEED.replace("bytes: 2", "bytes: 1"),
            PDU.into(),
            "signal_payload_exceeded",
        ),
        (
            SPEED.replace("kind: signal", "kind: service"),
            PDU.into(),
            "invalid_data_elements",
        ),
    ] {
        let problems = codes(2, &signal, &pdus);
        assert!(
            problems.iter().any(|c| c == code),
            "expected {code}, got {problems:?}"
        );
    }
    let report = check_project(project(2, SPEED, PDU).path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
}

#[test]
fn only_v2_signals_allow_opaque_video_with_average_and_peak_bandwidth() {
    let signal="  - {id: video, name: Camera, kind: signal, domain: motion, producer: drive, avg_mbps: 320, peak_mbps: 450}";
    let video = PDU
        .replace("fixed", "variable")
        .replace("length_bytes: 4", "max_length_bytes: 2000000")
        .replace("element: velocity", "interface: video");
    let report = check_project(project(2, signal, &video).path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    assert!(codes(1, signal, "").contains(&"invalid_interface_bandwidth".into()));
}

#[test]
fn patch_mapping_keeps_human_comments_and_changes_only_the_selected_bit() {
    let source = PDU
        .replace("velocity", "velocity # km/h")
        .replace("start_bit: 0", "start_bit: 0 # position");
    let dir = project(2, SPEED, &source);
    let mut mappings: serde_yaml_ng::Value = serde_yaml_ng::from_str(&source).unwrap();
    mappings["pdus"][0]["mappings"][0]["start_bit"] = 1.into();
    arction_core::patch_entity(
        dir.path(),
        "motion-data",
        &[arction_core::FieldPatch {
            path: vec!["mappings".into()],
            op: arction_core::PatchOp::Set(mappings["pdus"][0]["mappings"].clone()),
        }],
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("pack/messages.yml")).unwrap(),
        source.replace("bit: 0", "bit: 1")
    );
}

#[test]
fn v1_keeps_existing_communication_globs_for_other_layers() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("arction.yaml"),
        "schema_version: 1\npaths: {networks: 'communication/*.yaml'}\n",
    )
    .unwrap();
    fs::create_dir(root.join("communication")).unwrap();
    fs::write(root.join("communication/buses.yaml"), "networks: []\n").unwrap();
    assert!(check_project(root).problems.is_empty());
}

#[test]
fn retargeting_one_mapping_preserves_its_comments_and_siblings() {
    let source = format!("{}      - element: temp # calibrate\n        start_bit: 16\n        byte_order: little_endian\n", PDU.replace("velocity", "velocity # wheel speed"));
    let dir = project(2, SPEED, &source);
    let expected = source.replace("velocity", "front-speed");
    let value: serde_yaml_ng::Value = serde_yaml_ng::from_str(&expected).unwrap();
    let patch = arction_core::FieldPatch::set(["mappings"], &value["pdus"][0]["mappings"]).unwrap();
    arction_core::patch_entity(dir.path(), "motion-data", &[patch]).unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("pack/messages.yml")).unwrap(),
        expected
    );
}

#[test]
fn pdus_follow_project_name_and_owner_validation() {
    let source = PDU.replace("name: Motion data", "name: ' '\n    owner: unknown");
    let problems = codes(2, SPEED, &source);
    for code in ["invalid_name", "dangling_reference"] {
        assert!(problems.iter().any(|c| c == code), "{problems:?}");
    }
}

#[test]
fn bundle_inherits_domains_only_from_valid_signal_targets() {
    for (pdu, expected) in [
        (PDU.to_owned(), Some("motion")),
        (PDU.replace("element: velocity", "interface: speed"), None),
    ] {
        let dir = project(2, SPEED, &pdu);
        let bundle = arction_core::build_pages_bundle(dir.path()).unwrap();
        let data = &bundle.model.pdus[0];
        assert_eq!(data.item.domain.as_deref(), expected);
        assert_eq!(data.resolved_owner.as_deref(), expected.map(|_| "controls"));
        assert_eq!(
            bundle.traceability["motion-data"].upstream.len(),
            usize::from(expected.is_some())
        );
    }
}

#[test]
fn duplicate_element_problem_points_to_the_repeated_declaration() {
    let dir = project(2, SPEED, PDU);
    fs::write(dir.path().join("logical/zz.yaml"), "interfaces:\n  - id: wheel\n    name: Wheel\n    kind: signal\n    data_elements:\n      - {id: velocity, name: Wheel, type: uint, length_bits: 16}\n").unwrap();
    let report = check_project(dir.path());
    let duplicate = report
        .problems
        .iter()
        .find(|p| p.code == "duplicate_id")
        .unwrap();
    assert_eq!(duplicate.file.as_deref(), Some("logical/zz.yaml"));
    assert_eq!(duplicate.line, Some(6));
}
