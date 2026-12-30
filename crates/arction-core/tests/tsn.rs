use arction_core::{build_pages_bundle, check_project, diff_directories};
use std::fs;
use tempfile::{tempdir, TempDir};

fn project(changes: &[(&str, &str)]) -> TempDir {
    let dir = tempdir().unwrap();
    let files = [
        (
            "arction.yaml",
            include_str!("../../../tests/fixtures/tsn/arction.yaml"),
        ),
        (
            "teams.yaml",
            include_str!("../../../tests/fixtures/tsn/teams.yaml"),
        ),
        (
            "logical/a.yaml",
            include_str!("../../../tests/fixtures/tsn/logical/a.yaml"),
        ),
        (
            "physical/networks/a.yaml",
            include_str!("../../../tests/fixtures/tsn/physical/networks/a.yaml"),
        ),
        (
            "physical/nodes/a.yaml",
            include_str!("../../../tests/fixtures/tsn/physical/nodes/a.yaml"),
        ),
        (
            "allocations/a.yaml",
            include_str!("../../../tests/fixtures/tsn/allocations/a.yaml"),
        ),
    ];
    for (name, content) in files {
        let path = dir.path().join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let data = changes
            .iter()
            .fold(content.to_string(), |s, (a, b)| s.replace(a, b));
        fs::write(path, data).unwrap();
    }
    dir
}

#[test]
fn tsn_declarations_survive_check_pages_and_semantic_diff() {
    let dir = project(&[]);
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    let json = serde_json::to_value(build_pages_bundle(dir.path()).unwrap().model).unwrap();
    assert_eq!(json["networks"][0]["ethernet"]["gptp"]["domain"], 1);
    assert_eq!(json["interfaces"][0]["tsn_stream"]["traffic_class"], 6);
    assert_eq!(
        json["interface_routes"][0]["redundant_paths"][0][0],
        "link-c"
    );
    assert_eq!(
        json["nodes"][0]["ports"][0]["ethernet"]["tsn"]["cbs"][0]["queue"],
        2
    );
    let edited = project(&[
        ("domain: 1,", "domain: 2,"),
        ("traffic_class: 6", "traffic_class: 5"),
        ("pct: 10", "pct: 9"),
    ]);
    let diff = diff_directories(dir.path(), edited.path()).unwrap();
    for field in [
        "ethernet.gptp.domain",
        "tsn_stream.traffic_class",
        "ports[a].ethernet.tsn.cbs",
    ] {
        assert!(
            diff.entities
                .iter()
                .flat_map(|e| &e.field_changes)
                .any(|c| c.field == field),
            "{:?}",
            diff.entities
        );
    }
}

fn expect_problem(changes: &[(&str, &str)], code: &str, id: &str) {
    let dir = project(changes);
    let r = check_project(dir.path());
    assert!(
        r.problems.iter().any(|p| p.code == code
            && p.severity == arction_core::Severity::Error
            && p.entity_id.as_deref() == Some(id)
            && p.file.is_some()
            && p.line.is_some()),
        "expected {code} at {id}: {:?}",
        r.problems
    );
}

#[test]
fn v1_rejects_each_tsn_declaration_at_its_source() {
    for id in ["net-a", "if-a", "node-a", "node-b", "route-a"] {
        expect_problem(
            &[
                ("schema_version: 2", "schema_version: 1"),
                ("rules: {unpacked_interface: off}", ""),
            ],
            "requires_schema_v2",
            id,
        );
    }
}

#[test]
fn gptp_requires_an_attached_grandmaster_and_consistent_peer_roles() {
    expect_problem(
        &[("grandmaster_node: node-a", "grandmaster_node: node-z")],
        "invalid_gptp_grandmaster",
        "net-a",
    );
    expect_problem(
        &[("gptp_role: master", "gptp_role: slave")],
        "invalid_gptp_role",
        "node-a",
    );
    expect_problem(
        &[("gptp_role: slave", "gptp_role: master")],
        "invalid_gptp_role",
        "node-s",
    );
    expect_problem(&[("gptp_role: slave", "")], "invalid_gptp_role", "node-b");
    expect_problem(
        &[("gptp: {domain: 1, grandmaster_node: node-a}", "queues: []")],
        "invalid_gptp_role",
        "node-b",
    );
}

#[test]
fn qbv_windows_are_nonempty_bounded_and_disjoint() {
    for (before, after) in [
        ("open_us: 200", "open_us: 199"),
        ("close_us: 500", "close_us: 1001"),
        ("close_us: 500", "close_us: 200"),
        ("cycle_us: 1000", "cycle_us: 0"),
    ] {
        expect_problem(&[(before, after)], "invalid_qbv_gates", "node-a");
    }
}

#[test]
fn cbs_limits_per_port_credit_and_bound_link_reservations() {
    expect_problem(
        &[("pct: 10}", "pct: 60}, {queue: 3, idle_slope_pct: 41}")],
        "invalid_cbs",
        "node-a",
    );
    expect_problem(&[("pct: 10", "pct: 11")], "tsn_capacity_exceeded", "node-a");
}

#[test]
fn frer_members_connect_the_same_endpoints_and_only_share_declared_nodes_and_links() {
    for (before, after, code) in [
        ("node-a, node-b]", "node-a]", "undeclared_shared_node"),
        ("[[link-c]]", "[[link-a, link-b]]", "undeclared_shared_link"),
        ("[[link-c]]", "[[link-a]]", "invalid_redundant_path"),
        ("[[link-c]]", "[[link-z]]", "invalid_redundant_path"),
        (
            "[[link-c]]",
            "[[link-c], [link-c]]",
            "undeclared_shared_link",
        ),
    ] {
        expect_problem(&[(before, after)], code, "route-a");
    }
}

#[test]
fn stream_period_and_longest_cycle_must_be_divisible_by_egress_cycles() {
    expect_problem(
        &[("cycle_us: 500", "cycle_us: 400")],
        "incompatible_qbv_cycle",
        "if-a",
    );
    expect_problem(
        &[("rate_hz: 100", "rate_hz: 300")],
        "incompatible_qbv_cycle",
        "if-a",
    );
}

#[test]
fn deterministic_latency_accumulates_egress_cycles_and_serialization_per_member() {
    // 1 ms + 0.5 ms + two 100 byte transmissions at 100 Mbps = 1.516 ms.
    expect_problem(
        &[("max_latency_ms: 3", "max_latency_ms: 1.51")],
        "tsn_latency_exceeded",
        "if-a",
    );
    assert_eq!(
        check_project(project(&[("max_latency_ms: 3", "max_latency_ms: 1.516")]).path())
            .summary
            .errors,
        0
    );
}

#[test]
fn replica_links_carry_stream_demand() {
    let report = check_project(project(&[]).path());
    assert_eq!(report.budgets.network.links["link-c"].interfaces, ["if-a"]);
}

#[test]
fn ordinary_ethernet_peers_need_no_gptp_roles() {
    let dir = project(&[
        ("gptp: {domain: 1, grandmaster_node: node-a}", "queues: []"),
        ("gptp_role: master", ""),
        ("gptp_role: slave", ""),
    ]);
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
}

#[test]
fn stream_identifiers_and_traffic_classes_match_exported_schema() {
    for (before, after) in [
        ("stream_id: video", "stream_id: '  '"),
        ("traffic_class: 6", "traffic_class: 8"),
    ] {
        expect_problem(&[(before, after)], "invalid_tsn_stream", "if-a");
    }
}

#[test]
fn stream_latency_is_checked_beyond_the_first_consumer_route() {
    for second in [
        "",
        "  - {id: route-s, interface: if-a, domain: domain-a, path: [link-a]}",
    ] {
        expect_problem(&[
            ("interfaces:\n", "  - {id: fn-s, name: Monitor, domain: domain-a}\ninterfaces:\n"),
            ("consumers: [fn-b]", "consumers: [fn-b, fn-s]"),
            ("interface_routes:", "  - {id: alloc-s, function: fn-s, node: node-s, domain: domain-a}\ninterface_routes:"),
            ("path: [link-a, link-b] # primary\n    redundant_paths: [[link-c]]\n    shared_points: [node-a, node-b]", &format!("path: [link-c]\n{second}")),
            ("max_latency_ms: 3", "max_latency_ms: 0.5")
        ],"tsn_latency_exceeded","if-a");
    }
}

#[test]
fn replicas_cannot_use_non_ethernet_links() {
    expect_problem(
        &[
            ("id: c, technology: ethernet", "id: c, technology: can"),
            ("id: d, technology: ethernet", "id: d, technology: can"),
        ],
        "invalid_redundant_path",
        "route-a",
    );
}

#[test]
fn automatic_tsn_checks_follow_the_vlan_compatible_route() {
    let dir = project(&[
        (
            "      gptp:",
            "      vlans: [{id: 10}, {id: 20}]\n      gptp:",
        ),
        (
            "from_port: c,",
            "from_port: c, ethernet: {allowed_vlans: [20]},",
        ),
        (
            "id: c, technology: ethernet",
            "id: c, technology: ethernet, ethernet: {vlan_network: net-a, gptp_role: master}",
        ),
        (
            "id: d, technology: ethernet",
            "id: d, technology: ethernet, ethernet: {gptp_role: passive}",
        ),
        ("max_latency_ms: 3", "max_latency_ms: 1\n    vlan_id: 10"),
        ("cycle_us: 500", "cycle_us: 400"),
    ]);
    let file = dir.path().join("allocations/a.yaml");
    fs::write(
        &file,
        fs::read_to_string(&file)
            .unwrap()
            .split("interface_routes:")
            .next()
            .unwrap(),
    )
    .unwrap();
    let report = check_project(dir.path());
    assert_eq!(
        report.budgets.network.routes["if-a"].traversed_links,
        ["link-a", "link-b"]
    );
    for code in ["tsn_latency_exceeded", "incompatible_qbv_cycle"] {
        assert!(
            report.problems.iter().any(|p| p.code == code),
            "{code} missing: {:?}",
            report.problems
        );
    }
}

#[test]
fn invalid_replica_is_reported_without_charging_the_wrong_destination() {
    let dir = project(&[
        ("[link-a, link-b] # primary", "[link-c]"),
        ("[[link-c]]", "[[link-a]]"),
    ]);
    let report = check_project(dir.path());
    assert!(report
        .problems
        .iter()
        .any(|p| p.code == "invalid_redundant_path"));
    assert_eq!(
        report.budgets.network.routes["if-a"].traversed_links,
        ["link-c"]
    );
}

#[test]
fn cbs_decimal_limits_allow_exact_sums_but_reject_excess() {
    for (rate, a, b, c, expected) in [
        (100, 16.1, 48.2, 35.7, None),
        (100, 16.1, 48.2, 35.700001, Some("invalid_cbs")),
        (1000, 0.05, 7.98, 1.97, None),
        (1000, 0.05, 7.98, 1.970001, Some("tsn_capacity_exceeded")),
    ] {
        let dir = project(&[
            ("max_bandwidth_mbps: 1000\n        ethernet:", &format!("max_bandwidth_mbps: {rate}\n        ethernet:")),
            ("cbs: [{queue: 2, idle_slope_pct: 10}]", &format!("cbs: [{{queue: 2, idle_slope_pct: {a}}}, {{queue: 3, idle_slope_pct: {b}}}, {{queue: 4, idle_slope_pct: {c}}}]")),
        ]);
        let report = check_project(dir.path());
        assert_eq!(
            report
                .problems
                .iter()
                .map(|p| p.code.as_str())
                .collect::<Vec<_>>(),
            expected.into_iter().collect::<Vec<_>>()
        );
    }
}

#[test]
fn gptp_clock_direction_must_trace_back_to_the_grandmaster() {
    expect_problem(
        &[
            (
                "gptp_role: master\n          tsn: {",
                "gptp_role: slave\n          tsn: {",
            ),
            (
                "id: b, technology: ethernet, ethernet: {gptp_role: slave}",
                "id: b, technology: ethernet, ethernet: {gptp_role: master}",
            ),
        ],
        "invalid_gptp_role",
        "node-s",
    );
    let passive = project(&[(
        "id: b, technology: ethernet, ethernet: {gptp_role: slave}",
        "id: b, technology: ethernet, ethernet: {gptp_role: passive}",
    )]);
    assert_eq!(check_project(passive.path()).summary.errors, 0);
}

#[test]
fn port_shaping_edits_preserve_comments_and_untouched_rows() {
    let dir = project(&[
        ("qbv: {cycle_us: 1000, gates: [{queue: 6, open_us: 0, close_us: 200}, {queue: 5, open_us: 200, close_us: 500}]}", "qbv:\n              cycle_us: 1000\n              gates:\n                - queue: 6\n                  open_us: 0\n                  close_us: 200 # deadline\n                # backup\n                - {queue: 5, open_us: 200, close_us: 500} # untouched"),
        ("cbs: [{queue: 2, idle_slope_pct: 10}]","cbs:\n              - {queue: 2, idle_slope_pct: 10} # credit"),
    ]);
    let file = dir.path().join("physical/nodes/a.yaml");
    let before = fs::read_to_string(&file).unwrap();
    let expected = before
        .replace("200 # deadline", "190 # deadline")
        .replace("10} # credit", "8} # credit");
    let data: serde_yaml_ng::Value = serde_yaml_ng::from_str(&expected).unwrap();
    arction_core::patch_entity(
        dir.path(),
        "node-a",
        &[arction_core::FieldPatch::set(["ports"], &data["nodes"][0]["ports"]).unwrap()],
    )
    .unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), expected);
}

#[test]
fn frer_comments_follow_surviving_members() {
    let dir=project(&[("redundant_paths: [[link-c]]","redundant_paths:\n      - [link-c] # backup\n      # selected\n      - [link-a, link-b] # original")]);
    let file = dir.path().join("allocations/a.yaml");
    for paths in [
        vec![vec!["link-a", "link-b"], vec!["link-c"], vec!["link-a"]],
        vec![vec!["link-a", "link-b"]],
    ] {
        arction_core::patch_entity(
            dir.path(),
            "route-a",
            &[arction_core::FieldPatch::set(["redundant_paths"], &paths).unwrap()],
        )
        .unwrap();
        let text = fs::read_to_string(&file).unwrap();
        assert!(
            text.contains(
                "redundant_paths:\n      # selected\n      - [link-a, link-b] # original"
            ),
            "{text}"
        );
        assert_eq!(text.contains("- [link-c] # backup"), paths.len() > 1);
    }
}

#[test]
fn flow_gate_edits_only_change_the_target_scalar() {
    let dir = project(&[(
        "close_us: 200}, {queue: 5",
        "close_us: 200}, # first gate\n              {queue: 5",
    )]);
    let file = dir.path().join("physical/nodes/a.yaml");
    let expected = fs::read_to_string(&file)
        .unwrap()
        .replace("close_us: 500", "close_us: 450");
    let data: serde_yaml_ng::Value = serde_yaml_ng::from_str(&expected).unwrap();
    arction_core::patch_entity(
        dir.path(),
        "node-a",
        &[arction_core::FieldPatch::set(["ports"], &data["nodes"][0]["ports"]).unwrap()],
    )
    .unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), expected);
}

#[test]
fn frer_hop_edits_preserve_block_member_comments() {
    let dir = project(&[(
        "redundant_paths: [[link-c]]",
        "redundant_paths:\n      - - link-a # trunk\n        - link-b # last",
    )]);
    let file = dir.path().join("allocations/a.yaml");
    let expected = fs::read_to_string(&file)
        .unwrap()
        .replace("link-b # last", "link-c # last");
    arction_core::patch_entity(
        dir.path(),
        "route-a",
        &[arction_core::FieldPatch::set(["redundant_paths"], [["link-a", "link-c"]]).unwrap()],
    )
    .unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), expected);
}

#[test]
fn appending_a_flow_member_keeps_existing_inline_comments() {
    let dir = project(&[(
        "redundant_paths: [[link-c]]",
        "redundant_paths: [[link-c], # dedicated\n                      [link-a, link-b]] # paths",
    )]);
    let file = dir.path().join("allocations/a.yaml");
    arction_core::patch_entity(
        dir.path(),
        "route-a",
        &[arction_core::FieldPatch::set(
            ["redundant_paths"],
            [vec!["link-c"], vec!["link-a", "link-b"], vec!["link-c"]],
        )
        .unwrap()],
    )
    .unwrap();
    let text = fs::read_to_string(file).unwrap();
    assert!(text.contains("redundant_paths: [[link-c], # dedicated\n                      [link-a, link-b], [link-c]] # paths"),"{text}");
}

#[test]
fn removing_a_flow_member_preserves_the_survivors_comment() {
    let dir = project(&[(
        "redundant_paths: [[link-c]]",
        "redundant_paths: [[link-c], # dedicated\n                      [link-a, link-b]] # paths",
    )]);
    let file = dir.path().join("allocations/a.yaml");
    arction_core::patch_entity(
        dir.path(),
        "route-a",
        &[arction_core::FieldPatch::set(["redundant_paths"], [["link-c"]]).unwrap()],
    )
    .unwrap();
    let text = fs::read_to_string(file).unwrap();
    assert!(
        text.contains("[link-c], # dedicated") && text.contains("] # paths"),
        "{text}"
    );
}

const FRER: &str = "frer:
      replication_node: node-a
      elimination_node: node-b
      max_differential_delay_us: 2000
      sequence_recovery:
        algorithm: vector
        history_length: 4
        reset_timeout_ms: 100
    shared_points:";

#[test]
fn frer_profile_survives_validation_pages_schema_and_diff() {
    let dir = project(&[("shared_points:", FRER)]);
    let report = check_project(dir.path());
    assert_eq!(report.summary.errors, 0, "{:?}", report.problems);
    let json = serde_json::to_value(build_pages_bundle(dir.path()).unwrap().model).unwrap();
    let config = &json["interface_routes"][0]["frer"];
    assert_eq!(config["sequence_recovery"]["algorithm"], "vector");
    assert_eq!(config["replication_node"], "node-a");
    let schema = arction_core::generate_schemas()
        .into_iter()
        .find(|s| s.filename == "allocations.schema.json")
        .unwrap()
        .schema;
    assert_eq!(
        schema["definitions"]["InterfaceRoute"]["properties"]["frer"]["properties"]
            ["sequence_recovery"]["properties"]["algorithm"]["enum"],
        serde_json::json!(["vector", "match"])
    );
    let edited = project(&[
        ("shared_points:", FRER),
        ("history_length: 4", "history_length: 8"),
    ]);
    let diff = diff_directories(dir.path(), edited.path()).unwrap();
    assert!(diff
        .entities
        .iter()
        .flat_map(|e| &e.field_changes)
        .any(|c| c.field == "frer.sequence_recovery.history_length"));
}

#[test]
fn frer_profile_requires_v2_stream_and_replicas() {
    let no_replicas = FRER.trim_end_matches("    shared_points:");
    let without_paths = "redundant_paths: [[link-c]]\n    shared_points: [node-a, node-b]";
    expect_problem(
        &[(without_paths, no_replicas)],
        "invalid_redundant_path",
        "route-a",
    );
    expect_problem(
        &[
            (without_paths, no_replicas),
            ("schema_version: 2", "schema_version: 1"),
            ("rules: {unpacked_interface: off}", ""),
        ],
        "requires_schema_v2",
        "route-a",
    );
    expect_problem(
        &[
            ("shared_points:", FRER),
            ("tsn_stream: {stream_id: video, traffic_class: 6}", ""),
        ],
        "invalid_redundant_path",
        "route-a",
    );
}

#[test]
fn frer_recovery_window_covers_the_configured_skew_for_periodic_streams() {
    // At 100 Hz, 20 ms of allowed skew spans two periods plus the current frame.
    for (before, after) in [
        ("delay_us: 2000", "delay_us: 0"),
        ("history_length: 4", "history_length: 0"),
        ("timeout_ms: 100", "timeout_ms: 2"),
        ("delay_us: 2000", "delay_us: 40000"),
        ("algorithm: vector", "algorithm: match"),
    ] {
        expect_problem(
            &[("shared_points:", FRER), (before, after)],
            "invalid_frer_recovery",
            "route-a",
        );
    }
    for (algorithm, history, delay, valid) in [
        ("vector", 3, 20000, true),
        ("vector", 2, 20000, false),
        ("match", 1, 2000, true),
        ("match", 1, 10000, false),
    ] {
        let config = FRER
            .replace("vector", algorithm)
            .replace("length: 4", &format!("length: {history}"))
            .replace("delay_us: 2000", &format!("delay_us: {delay}"));
        let dir = project(&[("shared_points:", &config)]);
        let r = check_project(dir.path());
        assert_eq!(r.summary.errors == 0, valid, "{:?}", r.problems);
    }
}

#[test]
fn frer_endpoints_must_bound_distinct_paths_in_the_same_direction() {
    for (before, after) in [
        ("replication_node: node-a", "replication_node: node-s"),
        ("elimination_node: node-b", "elimination_node: missing"),
        ("replication_node: node-a", "replication_node: node-b"),
        (
            "replication_node: node-a\n      elimination_node: node-b",
            "replication_node: node-b\n      elimination_node: node-a",
        ),
        ("[link-a, link-b] # primary", "[link-c]"),
    ] {
        expect_problem(
            &[("shared_points:", FRER), (before, after)],
            "invalid_frer_endpoints",
            "route-a",
        );
    }
}

#[test]
fn frer_skew_is_checked_between_intermediate_replication_and_elimination_points() {
    // Both paths share the 1008 µs ingress. From S to B, link-b takes 508 µs
    // including the egress gate, while link-c takes only 8 µs.
    for (limit, exceeds) in [(499, true), (500, false)] {
        let config = FRER
            .replace("node-a", "node-s")
            .replace("2000", &limit.to_string());
        let dir = project(&[
            ("shared_points:", &config),
            ("      - {id: c, technology: ethernet}\n", ""),
            (
                "      - id: y",
                "      - {id: c, technology: ethernet}\n      - id: y",
            ),
            ("node-a, from_port: c", "node-s, from_port: c"),
            ("[[link-c]]", "[[link-a, link-c]]"),
            ("[node-a, node-b]", "[node-a, node-b, link-a, node-s]"),
        ]);
        let report = check_project(dir.path());
        assert_eq!(
            report
                .problems
                .iter()
                .any(|p| p.code == "frer_differential_delay_exceeded"
                    && p.entity_id.as_deref() == Some("route-a")
                    && p.message.contains("500")),
            exceeds,
            "{:?}",
            report.problems
        );
        assert_eq!(
            report.summary.errors,
            if exceeds { 1 } else { 0 },
            "{:?}",
            report.problems
        );
    }
}

#[test]
fn editing_frer_recovery_preserves_inline_settings_and_comments() {
    let flow = FRER.replace(
        "sequence_recovery:\n        algorithm: vector\n        history_length: 4\n        reset_timeout_ms: 100",
        "sequence_recovery: {algorithm: vector, history_length: 4, reset_timeout_ms: 100} # recovery",
    );
    let dir = project(&[("shared_points:", &flow)]);
    let file = dir.path().join("allocations/a.yaml");
    let before = fs::read_to_string(&file).unwrap();
    let expected = before
        .replace("history_length: 4", "history_length: 1")
        .replace("vector", "match");
    let data: serde_yaml_ng::Value = serde_yaml_ng::from_str(&expected).unwrap();
    arction_core::patch_entity(
        dir.path(),
        "route-a",
        &[arction_core::FieldPatch::set(["frer"], &data["interface_routes"][0]["frer"]).unwrap()],
    )
    .unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), expected);
}

#[test]
fn gptp_cannot_infer_a_clock_from_an_incomplete_point_to_point_link() {
    // A real shared medium carries the clock. Point-to-point Links missing a
    // peer port cannot serve or join that medium, even when both sit on net-a.
    for (master, slave, valid) in [
        ("network: net-a", "network: net-a", true),
        ("to_node: node-s", "network: net-a", false),
        ("network: net-a", "to_node: node-s", false),
        ("to_node: node-s", "to_node: node-s", false),
    ] {
        let dir = project(&[
            ("to_node: node-s, to_port: x", master),
            ("to_node: node-s, to_port: y", slave),
            (
                "id: x, technology: ethernet, ethernet: {gptp_role: slave}",
                "id: x, technology: ethernet",
            ),
            ("gptp_role: master\n          tsn: {", "tsn: {"),
            ("[link-a, link-b] # primary", "[link-c]"),
            (
                "    redundant_paths: [[link-c]]\n    shared_points: [node-a, node-b]",
                "",
            ),
        ]);
        let r = check_project(dir.path());
        assert_eq!(
            r.problems
                .iter()
                .any(|p| p.code == "invalid_gptp_role" && p.entity_id.as_deref() == Some("node-b")),
            !valid,
            "master={master}, slave={slave}: {:?}",
            r.problems
        );
    }
}

#[test]
fn vector_window_rounds_up_only_for_a_real_fractional_period() {
    // At 140.8 Hz exactly 33 periods span 234375 µs, so Vector needs history 34;
    // Match stays strictly below one period (7102 µs < 1/140.8 s < 7103 µs).
    for (algorithm, history, delay, valid) in [
        ("vector", 34, 234375, true),
        ("vector", 33, 234375, false),
        ("vector", 34, 234376, false),
        ("match", 1, 7102, true),
        ("match", 1, 7103, false),
    ] {
        let config = FRER
            .replace("vector", algorithm)
            .replace("length: 4", &format!("length: {history}"))
            .replace("delay_us: 2000", &format!("delay_us: {delay}"))
            .replace("timeout_ms: 100", "timeout_ms: 300");
        let dir = project(&[
            ("shared_points:", &config),
            ("rate_hz: 100", "rate_hz: 140.8"),
            ("traffic_class: 6", "traffic_class: 3"),
        ]);
        let r = check_project(dir.path());
        assert_eq!(
            r.problems.iter().any(|p| p.code == "invalid_frer_recovery"),
            !valid,
            "{algorithm} history={history} delay={delay}: {:?}",
            r.problems
        );
    }
}

#[test]
fn latency_at_a_fractional_microsecond_limit_is_allowed() {
    // 1500 µs in gates and two transmissions of 40 bytes at 100 Mbps = 1506.4 µs.
    for (limit, valid) in [("1.5064", true), ("1.5063999999", false)] {
        let dir = project(&[
            ("payload_bytes: 100", "payload_bytes: 40"),
            ("max_latency_ms: 3", &format!("max_latency_ms: {limit}")),
        ]);
        let r = check_project(dir.path());
        assert_eq!(
            r.problems.iter().any(|p| p.code == "tsn_latency_exceeded"),
            !valid,
            "{limit}: {:?}",
            r.problems
        );
    }
    // Single hop: 1000 µs gate + 125 bytes at 1000 Mbps (1 µs) = 1001 µs vs 1.001 ms.
    for (limit, valid) in [("1.001", true), ("1.000999", false)] {
        let dir = project(&[
            ("payload_bytes: 100", "payload_bytes: 125"),
            (
                "to_node: node-s, to_port: x, max_bandwidth_mbps: 100",
                "to_node: node-b, to_port: d, max_bandwidth_mbps: 1000",
            ),
            (
                "\n  - {id: link-c, name: C, domain: domain-a, from_node: node-a, from_port: c, to_node: node-b, to_port: d, max_bandwidth_mbps: 100}",
                "",
            ),
            ("path: [link-a, link-b] # primary", "path: [link-a] # primary"),
            (
                "    redundant_paths: [[link-c]]\n    shared_points: [node-a, node-b]",
                "",
            ),
            ("max_latency_ms: 3", &format!("max_latency_ms: {limit}")),
        ]);
        let r = check_project(dir.path());
        assert_eq!(
            r.problems.iter().any(|p| p.code == "tsn_latency_exceeded"),
            !valid,
            "{limit}: {:?}",
            r.problems
        );
    }
}

#[test]
fn replacing_a_flow_hop_preserves_other_members_and_comments() {
    for raw in [
        "redundant_paths: [[link-c], # dedicated\n                      [link-a, link-b]] # paths",
        "redundant_paths: [[link-c], # dedicated\n                      [link-a, # trunk\n                       link-b]] # paths",
    ] {
        let dir = project(&[("redundant_paths: [[link-c]]", raw)]);
        let file = dir.path().join("allocations/a.yaml");
        let expected = fs::read_to_string(&file)
            .unwrap()
            .replace("link-b]]", "link-c]]");
        arction_core::patch_entity(
            dir.path(),
            "route-a",
            &[arction_core::FieldPatch::set(
                ["redundant_paths"],
                [vec!["link-c"], vec!["link-a", "link-c"]],
            )
            .unwrap()],
        )
        .unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), expected);
    }
}
