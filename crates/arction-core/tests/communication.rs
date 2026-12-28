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
    fs::write(root.join("pack/pdus.yml"), pdus).unwrap();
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
        fs::read_to_string(dir.path().join("pack/pdus.yml")).unwrap(),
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
        fs::read_to_string(dir.path().join("pack/pdus.yml")).unwrap(),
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

#[test]
fn data_element_rejects_inverted_range_and_non_finite_numbers() {
    let inverted = SPEED.replace("factor: 0.01", "factor: 0.01\n        min: 100\n        max: -100");
    let report = check_project(project(2, &inverted, PDU).path());
    assert!(
        report
            .problems
            .iter()
            .any(|p| p.code == "invalid_data_elements" && p.entity_id.as_deref() == Some("velocity")),
        "expected inverted range problem, got {:?}",
        report.problems
    );

    for field in ["factor: .nan", "offset: .inf", "min: -.inf", "max: .nan"] {
        let non_finite = SPEED.replace("factor: 0.01", field);
        let report = check_project(project(2, &non_finite, PDU).path());
        assert!(
            report
                .problems
                .iter()
                .any(|p| p.code == "invalid_data_elements"
                    && p.entity_id.as_deref() == Some("velocity")),
            "expected finite-number problem for {field}, got {:?}",
            report.problems
        );
    }
}

#[test]
fn v2_media_signal_bandwidth_errors_do_not_report_v1_service_field_restriction() {
    for (signal, expected_fragment) in [
        (
            "  - {id: video, name: Camera, kind: signal, domain: motion, producer: drive, avg_mbps: 450, peak_mbps: 320}",
            "less than avg_mbps",
        ),
        (
            "  - {id: video, name: Camera, kind: signal, domain: motion, producer: drive, avg_mbps: 320}",
            "must specify both 'avg_mbps' and 'peak_mbps'",
        ),
        (
            "  - {id: video, name: Camera, kind: signal, domain: motion, producer: drive, avg_mbps: 320, peak_mbps: 450, bandwidth_mbps: 100}",
            "cannot combine 'avg_mbps'/'peak_mbps'",
        ),
    ] {
        let report = check_project(project(2, signal, "").path());
        let bw_messages: Vec<&str> = report
            .problems
            .iter()
            .filter(|p| p.code == "invalid_interface_bandwidth")
            .map(|p| p.message.as_str())
            .collect();
        assert_eq!(bw_messages.len(), 1, "{bw_messages:?}");
        assert!(
            bw_messages[0].contains(expected_fragment),
            "expected '{expected_fragment}', got {:?}",
            bw_messages
        );
        assert!(
            !bw_messages[0].contains("cannot declare Service fields"),
            "unexpected v1 message: {:?}",
            bw_messages
        );
    }
}

#[test]
fn invalid_pdu_length_still_tracks_mapped_elements_and_mapping_errors() {
    let bad_len = PDU.replace("length_bytes: 4", "max_length_bytes: 4");
    let problems = codes(2, SPEED, &bad_len);
    assert!(problems.contains(&"invalid_pdu_length".into()), "{problems:?}");
    assert!(
        !problems.contains(&"missing_element_mapping".into()),
        "mapped DataElement should not be reported missing when PDU length is invalid: {problems:?}"
    );

    let bad_len_with_dup = format!(
        "{bad_len}      - element: velocity\n        start_bit: 16\n        byte_order: big_endian\n"
    );
    let dup_problems = codes(2, SPEED, &bad_len_with_dup);
    assert!(
        dup_problems.contains(&"duplicate_element_mapping".into()),
        "duplicate mapping should still be reported on invalid-length PDU: {dup_problems:?}"
    );
}

fn save_mappings_and_check_text(source: &str, expected: &str) {
    let dir = project(2, SPEED, source);
    let value: serde_yaml_ng::Value = serde_yaml_ng::from_str(expected).unwrap();
    let patch = arction_core::FieldPatch::set(["mappings"], &value["pdus"][0]["mappings"]).unwrap();
    arction_core::patch_entity(dir.path(), "motion-data", &[patch]).unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("pack/pdus.yml")).unwrap(),
        expected
    );
}

#[test]
fn moving_an_inline_mapping_preserves_spacing_comments_and_key_order() {
    let source = PDU.replace(
        "element: velocity\n        start_bit: 0\n        byte_order: little_endian",
        "{element: velocity, start_bit:  0, byte_order: little_endian} # velocity",
    );
    let expected = source
        .replace("bit:  0", "bit:  8")
        .replace("little_endian", "big_endian");
    save_mappings_and_check_text(&source, &expected);
}

#[test]
fn removing_one_opaque_mapping_preserves_the_other_occurrence_and_siblings() {
    let source = PDU
        .replace("length_bytes: 4", "length_bytes: 8")
        .replace("velocity", "velocity # retain this comment");
    let first = "      - interface: status\n        start_bit: 16 # first copy\n        byte_order: little_endian\n";
    let second = "      - interface: status\n        start_bit: 24 # second copy\n        byte_order: big_endian\n";
    let both = format!("{source}{first}{second}");
    save_mappings_and_check_text(&both, &format!("{source}{second}"));
    save_mappings_and_check_text(&both, &format!("{source}{first}"));
}

#[test]
fn moving_an_inline_sequence_item_keeps_sibling_comments_and_flow_syntax() {
    let source = format!(
        "{}    mappings: [{{element: velocity, start_bit: 0, byte_order: little_endian}}, # measured\n               {{interface: status, start_bit: 16, byte_order: big_endian}}] # trailer\n",
        PDU.split("    mappings:").next().unwrap()
    );
    save_mappings_and_check_text(&source, &source.replace("bit: 16", "bit: 24"));
}

const BUS: &str = "frames:
  - id: motion-can
    name: Motion CAN
    network: front
    pdu: motion-data
    can_id: 0x101
    id_format: standard
    fd: true
    brs: true
    length_bytes: 4
    send_type: cyclic
    cycle_ms: 10
    transmitter: ecu
  - id: motion-lin
    name: Motion LIN
    network: doors
    pdu: motion-data
    frame_id: 12
    length_bytes: 4
    publisher: gateway
schedule_tables:
  - id: poll
    name: Door cycle
    network: doors
    slots:
      - frame: motion-lin
        delay_ms: 10
";

fn bus_project(bus: &str) -> tempfile::TempDir {
    let dir = project(2, SPEED, &format!("{PDU}{bus}"));
    let root = dir.path();
    fs::create_dir_all(root.join("physical/networks")).unwrap();
    fs::create_dir_all(root.join("physical/nodes")).unwrap();
    fs::write(
        root.join("physical/nodes/controller.yaml"),
        "nodes:
  - {id: ecu, name: ECU, domain: motion, kind: ecu}
  - {id: gateway, name: Gateway, domain: motion, kind: ecu}
  - {id: door, name: Door, domain: motion, kind: ecu}
",
    )
    .unwrap();
    fs::write(root.join("physical/networks/buses.yaml"), "networks:
  - {id: front, name: Front, technology: can_fd, domain: motion, can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 2000}}
  - {id: doors, name: Doors, technology: lin, domain: motion, max_bandwidth_mbps: 0.02}
links:
  - {id: tap-a, name: A, domain: motion, from_node: ecu, network: front}
  - {id: tap-b, name: B, domain: motion, from_node: gateway, network: front}
  - {id: tap-c, name: C, domain: motion, from_node: gateway, network: doors}
  - {id: tap-d, name: D, domain: motion, from_node: door, network: doors}
").unwrap();
    dir
}

#[test]
fn bus_entities_in_pages_inherit_network_domain_and_have_yaml_locations() {
    let dir = bus_project(BUS);
    let doc = serde_json::to_value(arction_core::build_pages_bundle(dir.path()).unwrap()).unwrap();
    let model = &doc["model"];
    assert_eq!(model["frames"][0]["can_id"], 257, "{}", doc["problems"]);
    assert_eq!(model["frames"][1]["frame_id"], 12);
    assert_eq!(
        model["schedule_tables"][0]["slots"][0]["frame"],
        "motion-lin"
    );
    for key in ["frames", "schedule_tables"] {
        assert_eq!(model[key][0]["resolved_owner"], "controls");
        assert_eq!(model[key][0]["source_file"], "pack/pdus.yml");
        assert!(model[key][0]["source_span"]["start_line"].is_number());
    }
}

#[test]
fn frame_contracts_reject_invalid_bus_ids_payloads_and_references() {
    let source = format!("{PDU}{BUS}");
    let duplicate = BUS
        .split("  - id: motion-lin")
        .next()
        .unwrap()
        .trim_start_matches("frames:\n")
        .replace("motion-can", "copy");
    for (from, to, code) in [
        ("frame_id: 12", "frame_id: 64", "invalid_lin_id"),
        ("can_id: 0x101", "can_id: 2048", "invalid_can_id"),
        (
            "length_bytes: 4\n    publisher",
            "length_bytes: 9\n    publisher",
            "invalid_lin_length",
        ),
        (
            "length_bytes: 4\n    send",
            "length_bytes: 9\n    send",
            "invalid_can_dlc",
        ),
        (
            "length_bytes: 4\n    send",
            "length_bytes: 8\n    send",
            "frame_length_mismatch",
        ),
        (
            "length_kind: fixed\n    length_bytes",
            "length_kind: variable\n    max_length_bytes",
            "non_fixed_frame_pdu",
        ),
        (
            "  - id: motion-lin",
            &format!("{duplicate}  - id: motion-lin"),
            "duplicate_frame_id",
        ),
        ("network: front", "network: doors", "invalid_frame_network"),
        (
            "transmitter: ecu",
            "transmitter: missing",
            "dangling_reference",
        ),
        ("cycle_ms: 10", "cycle_ms: 0", "invalid_frame_timing"),
    ] {
        let dir = bus_project(BUS);
        fs::write(dir.path().join("pack/pdus.yml"), source.replace(from, to)).unwrap();
        let problems = check_project(dir.path()).problems;
        assert!(
            problems.iter().any(|p| p.code == code && p.line.is_some()),
            "expected {code}, got {problems:?}"
        );
    }
    assert_eq!(
        codes(1, "", BUS)
            .iter()
            .filter(|c| *c == "requires_schema_v2")
            .count(),
        3
    );
    let valid = check_project(bus_project(BUS).path());
    assert_eq!(valid.summary.errors, 0, "{:?}", valid.problems);
}

#[test]
fn lin_slots_cover_nominal_time_with_margin_and_respect_signal_period() {
    // At 20 kbit/s a four-byte LIN frame takes (34 + 50) / 20 = 4.2 ms.
    for (delay, code) in [
        ("5.879", "lin_slot_too_short"),
        ("100.01", "lin_rate_violation"),
        ("5.88", ""),
        ("100", ""),
    ] {
        let dir = bus_project(&BUS.replace("delay_ms: 10", &format!("delay_ms: {delay}")));
        let report = check_project(dir.path());
        if code.is_empty() {
            assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
        } else {
            assert!(
                report
                    .problems
                    .iter()
                    .any(|p| p.code == code && p.entity_id.as_deref() == Some("poll")),
                "{:?}",
                report.problems
            );
        }
    }
    let dir = bus_project(&BUS.replace("frame: motion-lin", "frame: motion-can"));
    let problems = check_project(dir.path()).problems;
    for code in ["invalid_schedule_frame", "unscheduled_lin_frame"] {
        assert!(problems.iter().any(|p| p.code == code), "{problems:?}");
    }
}

fn routed(bus: &str) -> tempfile::TempDir {
    let dir = bus_project(bus);
    let root = dir.path();
    fs::create_dir(root.join("allocations")).unwrap();
    fs::write(
        root.join("allocations/route.yaml"),
        "function_allocations:
  - {id: src, function: drive, node: ecu, domain: motion}
  - {id: dst, function: latch, node: door, domain: motion}
",
    )
    .unwrap();
    fs::write(
        root.join("logical/signals.yaml"),
        format!(
            "functions:
  - {{id: drive, name: Drive, domain: motion}}
  - {{id: latch, name: Latch, domain: motion}}
interfaces:
{SPEED}    consumers: [latch]
"
        ),
    )
    .unwrap();
    dir
}

#[test]
fn gateway_budgets_charge_one_transmission_per_bus_instead_of_each_signal() {
    let dir = routed(BUS);
    // Two Signals share the same 4-byte protected PDU.
    let path = dir.path().join("logical/signals.yaml");
    fs::write(&path,fs::read_to_string(&path).unwrap().replace("length_bits: 16","length_bits: 8")+
        "  - {id: flag, name: Flag, kind: signal, domain: motion, producer: drive, consumers: [latch], payload_bytes: 1, rate_hz: 20}\n").unwrap();
    let pack = dir.path().join("pack/pdus.yml");
    fs::write(
        &pack,
        fs::read_to_string(&pack).unwrap().replace(
            "frames:",
            "      - {interface: flag, start_bit: 8, byte_order: little_endian}\nframes:",
        ),
    )
    .unwrap();
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    let nets = &report.budgets.network.networks;
    // 34 nominal bits at 500 kbit/s + 73 fast bits at 2 Mbit/s per 10 ms.
    assert!((nets["front"].avg_mbps - 0.0209).abs() < 1e-10, "{nets:?}");
    assert_eq!(nets["front"].interfaces, ["flag", "speed"]);
    // 84 wire bits per slot, not the 140% reserved time.
    assert!((nets["doors"].peak_mbps - 0.0084).abs() < 1e-10);
    assert!(!report.problems.iter().any(|p| p.code == "partially_packed"));
}

#[test]
fn mixed_network_keeps_estimates_and_reports_configurable_warning() {
    let dir = routed(BUS);
    let path = dir.path().join("logical/signals.yaml");
    fs::write(&path,fs::read_to_string(&path).unwrap()+
        "  - {id: raw, name: Raw, kind: signal, domain: motion, producer: drive, consumers: [latch], bandwidth_mbps: 0.001}\n").unwrap();
    let report = check_project(dir.path());
    assert!((report.budgets.network.networks["front"].avg_mbps - 0.0219).abs() < 1e-10);
    assert_eq!(
        report
            .problems
            .iter()
            .filter(
                |p| p.code == "partially_packed" && p.severity == arction_core::Severity::Warning
            )
            .count(),
        2
    );
    let path = dir.path().join("arction.yaml");
    fs::write(
        &path,
        fs::read_to_string(&path).unwrap() + "rules: {partially_packed: off}\n",
    )
    .unwrap();
    assert!(check_project(dir.path()).problems.is_empty());
}

#[test]
fn inspector_can_trace_a_gateway_pdu_to_both_segments_and_its_schedule() {
    let dir = routed(BUS);
    let bundle = arction_core::build_pages_bundle(dir.path()).unwrap();
    assert_eq!(
        bundle.traceability["motion-data"].downstream,
        ["motion-can", "motion-lin"]
    );
    assert_eq!(
        bundle.traceability["motion-lin"].downstream,
        ["doors", "poll"]
    );
}

#[test]
fn gateway_reports_missing_frame_on_second_bus_and_keeps_that_segments_estimate() {
    let dir = routed(BUS.split("  - id: motion-lin").next().unwrap());
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "missing_frame_segment"
            && p.entity_id.as_deref() == Some("motion-data")
            && p.message.contains("doors")));
    assert_eq!(report.budgets.network.networks["doors"].avg_mbps, 0.00016);
    assert!((report.budgets.network.networks["front"].avg_mbps - 0.0209).abs() < 1e-10);
}

#[test]
fn classic_event_frame_accounts_for_explicit_average_and_peak_rates() {
    let dir = routed(
        &BUS.replace("fd: true", "fd: false")
            .replace("brs: true", "brs: false")
            .replace("send_type: cyclic\n    cycle_ms: 10", "send_type: event"),
    );
    let file = dir.path().join("logical/signals.yaml");
    fs::write(
        &file,
        fs::read_to_string(&file).unwrap().replace(
            "payload_bytes: 2\n    rate_hz: 10",
            "avg_mbps: 0.00032\n    peak_mbps: 0.00064",
        ),
    )
    .unwrap();
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    // Four bytes of payload at 10 and 20 Hz. 79 wire bits + 16 stuff
    // bits, all at the 500 kbit/s arbitration rate on this 2 Mbit/s bus.
    let load = &report.budgets.network.networks["front"];
    assert!((load.avg_mbps - 0.0038).abs() < 1e-10, "{load:?}");
    assert!((load.peak_mbps - 0.0076).abs() < 1e-10);
}

#[test]
fn incomplete_signal_mapping_keeps_the_payload_estimate() {
    let dir = routed(BUS);
    let path = dir.path().join("logical/signals.yaml");
    fs::write(&path, fs::read_to_string(&path).unwrap().replace("length_bits: 16",
        "length_bits: 8\n      - id: quality\n        name: Quality\n        type: uint\n        length_bits: 8")).unwrap();
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "missing_element_mapping"));
    for id in ["front", "doors"] {
        assert_eq!(report.budgets.network.networks[id].avg_mbps, 0.00016);
    }
}
