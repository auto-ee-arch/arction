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
