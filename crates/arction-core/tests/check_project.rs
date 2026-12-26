use arction_core::{check_project, CheckStatus, Severity};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(path, content).expect("write file");
}

#[test]
fn missing_manifest_returns_actionable_error() {
    let dir = TempDir::new().expect("create tempdir");
    let report = check_project(dir.path());
    assert_eq!(report.status, CheckStatus::Error);
    assert_eq!(report.summary.errors, 1);
    assert_eq!(report.diagnostics[0].code, "manifest_not_found");
    assert_eq!(report.diagnostics[0].severity, Severity::Error);
    assert_eq!(report.diagnostics[0].file.as_deref(), Some("arction.yaml"));
}

#[test]
fn duplicate_compute_partition_within_node_emits_error() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        root,
        "physical/nodes/ccu.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    partitions:
      - id: part-soc
        name: SoC A
      - id: part-soc
        name: SoC B
"#,
    );

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Error);
    assert!(report.diagnostics.iter().any(|d| {
        d.code == "duplicate_id"
            && d.severity == Severity::Error
            && d.file.as_deref() == Some("physical/nodes/ccu.yaml")
            && d.entity_id.as_deref() == Some("part-soc")
    }));
}

#[test]
fn empty_and_comment_only_layer_yaml_files_load_cleanly() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(root, "logical/empty.yaml", "   \n");
    write_file(root, "logical/comments.yaml", "# placeholder layer file\n");
    write_file(root, "logical/doc_marker.yaml", "---\n");

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Ok);
    assert_eq!(report.summary.errors, 0);
    assert_eq!(report.summary.warnings, 0);
}

#[test]
fn project_root_with_glob_metacharacters_loads_and_parent_traversal_is_rejected() {
    let outer = TempDir::new().expect("create tempdir");
    let root = outer.path().join("ci[1]-workspace");
    fs::create_dir_all(&root).expect("create metachar root");

    write_file(&root, "arction.yaml", "schema_version: 1\n");
    write_file(
        &root,
        "teams.yaml",
        r#"
teams:
  - id: team-a
    name: Team A
domains:
  - id: domain-a
    name: Domain A
    default_owner: team-a
"#,
    );
    write_file(
        &root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-a
    name: Function A
    domain: domain-a
"#,
    );
    write_file(
        &root,
        "physical/nodes/ecu.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-a
"#,
    );
    write_file(
        &root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-a
    function: fn-a
    node: node-a
    domain: domain-a
"#,
    );

    let ok_report = check_project(&root);
    assert_eq!(ok_report.status, CheckStatus::Ok);
    assert_eq!(ok_report.summary.entities.functions, 1);

    write_file(
        &root,
        "arction.yaml",
        r#"
schema_version: 1
paths:
  logical: "../escape/*.yaml"
"#,
    );

    let bad_report = check_project(&root);
    assert_eq!(bad_report.status, CheckStatus::Error);
    assert!(bad_report
        .diagnostics
        .iter()
        .any(|d| d.code == "invalid_glob_pattern" && d.file.as_deref() == Some("arction.yaml")));
}

#[test]
fn manifest_thresholds_unknown_rules_project_slug_link_endpoints_and_numeric_bounds_are_validated()
{
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: Bad Project ID
  name: Bad Project
budgets:
  network:
    warning_pct: 90.0
  power:
    warning_pct: 95.0
    error_pct: 80.0
rules:
  typo_rule: warning
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-a
    name: Team A
domains:
  - id: domain-a
    name: Domain A
    default_owner: team-a
"#,
    );
    write_file(
        root,
        "physical/nodes/ecu.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-a
    voltage_v: -12.0
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
links:
  - id: link-dangling-end
    name: Incomplete Link
    from_node: node-a
    domain: domain-a
"#,
    );

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Error);

    let has = |code: &str, file: &str| {
        report
            .diagnostics
            .iter()
            .any(|d| d.code == code && d.file.as_deref() == Some(file))
    };

    assert!(has("invalid_slug_id", "arction.yaml"));
    // network warning_pct=90 > default error_pct=85, and power warning_pct=95 > error_pct=80
    assert_eq!(
        report
            .diagnostics
            .iter()
            .filter(|d| d.code == "invalid_budget_threshold")
            .count(),
        2
    );
    assert!(has("unknown_rule_code", "arction.yaml"));
    assert!(has("invalid_numeric_value", "physical/nodes/ecu.yaml"));
    assert!(has("invalid_link_endpoints", "physical/networks/net.yaml"));
}

#[test]
fn integrated_switch_parent_node_and_ports_validate_valid_and_invalid_cases() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        name: ETH0
        technology: ethernet
        phy: 10GBASE-T1
        max_bandwidth_mbps: 10000.0
      - id: can0
        name: CAN0
        technology: can_fd
        max_bandwidth_mbps: 5.0
  - id: node-sw
    name: Integrated Switch
    kind: switch
    parent_node: node-ccu
    domain: domain-platform
    ports:
      - id: p0
        name: P0
        technology: ethernet
        phy: 10GBASE-T1
        max_bandwidth_mbps: 10000.0
      - id: p1
        name: P1
        technology: ethernet
        phy: 1000BASE-T1
        max_bandwidth_mbps: 1000.0
      - id: p2
        name: P2
        technology: ethernet
        phy: 100BASE-TX
        max_bandwidth_mbps: 100.0
  - id: node-ecu
    name: ADAS ECU
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        name: ETH0
        technology: ethernet
        phy: 1000BASE-T1
        max_bandwidth_mbps: 1000.0
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-eth
    name: Switched Ethernet
    technology: ethernet
    topology: switched
    max_bandwidth_mbps: 10000.0
    domain: domain-platform
links:
  - id: link-ccu-sw
    name: CCU Internal Link
    from_node: node-ccu
    from_port: eth0
    to_node: node-sw
    to_port: p0
    network: net-eth
    max_bandwidth_mbps: 10000.0
    domain: domain-platform
  - id: link-ecu-sw
    name: ECU to Switch
    from_node: node-ecu
    from_port: eth0
    to_node: node-sw
    to_port: p1
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
"#,
    );

    let ok_report = check_project(root);
    assert_eq!(
        ok_report.status,
        CheckStatus::Ok,
        "unexpected diagnostics: {:?}",
        ok_report.diagnostics
    );

    // Verify traceability connects host node and integrated switch
    let bundle = arction_core::build_pages_bundle(root).expect("build pages bundle");
    let ccu_trace = bundle.traceability.get("node-ccu").expect("ccu trace");
    assert!(ccu_trace.related.contains(&"node-sw".to_string()));
    let sw_trace = bundle.traceability.get("node-sw").expect("sw trace");
    assert!(sw_trace.related.contains(&"node-ccu".to_string()));

    // Now test invalid parent_node, duplicate port IDs, dangling port refs, P2P port conflict, and bandwidth mismatch
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute
    kind: ecu
    domain: domain-platform
    ports:
      - id: eth0
        max_bandwidth_mbps: 1000.0
      - id: eth0
        max_bandwidth_mbps: 1000.0
  - id: node-sw
    name: Switch A
    kind: switch
    parent_node: node-ccu
    domain: domain-platform
    ports:
      - id: p1
        phy: 100BASE-T1
        max_bandwidth_mbps: 100.0
  - id: node-sw-nested
    name: Switch in Switch
    kind: switch
    parent_node: node-sw
    domain: domain-platform
  - id: node-ecu-bad-parent
    name: ECU With Parent
    kind: ecu
    parent_node: node-ccu
    domain: domain-platform
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-can
    name: CAN
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
links:
  - id: link-bw-exceed
    name: Too Fast Link
    from_node: node-ccu
    from_port: eth0
    to_node: node-sw
    to_port: p1
    max_bandwidth_mbps: 1000.0
    domain: domain-platform
  - id: link-port-conflict
    name: Conflict Link
    from_node: node-ecu-bad-parent
    to_node: node-sw
    to_port: p1
    max_bandwidth_mbps: 100.0
    domain: domain-platform
  - id: link-bad-port
    name: Bad Port Ref
    from_node: node-ccu
    from_port: nonexistent
    network: net-can
    domain: domain-platform
  - id: link-to-port-no-node
    name: To Port Without To Node
    from_node: node-ccu
    to_port: p1
    network: net-can
    domain: domain-platform
"#,
    );

    let bad_report = check_project(root);
    assert_eq!(bad_report.status, CheckStatus::Error);
    let codes: Vec<&str> = bad_report.diagnostics.iter().map(|d| d.code.as_str()).collect();
    assert!(codes.contains(&"duplicate_id"), "codes: {codes:?}");
    assert!(codes.contains(&"invalid_parent_node"), "codes: {codes:?}");
    assert!(
        codes.contains(&"port_bandwidth_mismatch"),
        "codes: {codes:?}"
    );
    assert!(codes.contains(&"port_conflict"), "codes: {codes:?}");
    assert!(codes.contains(&"dangling_reference"), "codes: {codes:?}");
    assert!(
        codes.contains(&"invalid_link_endpoints"),
        "codes: {codes:?}"
    );

    // Verify P2P link reusing a port already bound to a shared-bus link triggers port_conflict
    let mixed_dir = TempDir::new().expect("create mixed tempdir");
    let mixed_root = mixed_dir.path();
    write_file(mixed_root, "arction.yaml", "schema_version: 1\n");
    write_file(
        mixed_root,
        "teams.yaml",
        r#"
teams:
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        mixed_root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-platform
    ports:
      - id: p0
        technology: can_fd
        max_bandwidth_mbps: 5.0
  - id: node-b
    name: Node B
    kind: ecu
    domain: domain-platform
    ports:
      - id: p0
        technology: can_fd
        max_bandwidth_mbps: 5.0
"#,
    );
    write_file(
        mixed_root,
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-can
    name: Shared CAN
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
links:
  - id: link-bus
    name: Bus Drop
    from_node: node-a
    from_port: p0
    network: net-can
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: link-p2p-clash
    name: P2P Clash
    from_node: node-a
    from_port: p0
    to_node: node-b
    to_port: p0
    max_bandwidth_mbps: 5.0
    domain: domain-platform
"#,
    );
    let mixed_report = check_project(mixed_root);
    assert_eq!(mixed_report.status, CheckStatus::Error);
    assert!(
        mixed_report
            .diagnostics
            .iter()
            .any(|d| d.code == "port_conflict" && d.entity_id.as_deref() == Some("link-p2p-clash")),
        "expected port_conflict on P2P link clashing with bus port, got: {:?}",
        mixed_report.diagnostics
    );
}

#[test]
fn compute_partition_ids_must_be_globally_unique_across_nodes_and_preserve_first_span() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        concat!(
            "nodes:\n",                      // 1
            "  - id: node-a\n",              // 2
            "    name: Node A\n",            // 3
            "    kind: ecu\n",   // 4
            "    domain: domain-platform\n", // 5
            "    partitions:\n",             // 6
            "      - id: part-shared\n",     // 7
            "        name: Partition A\n",   // 8
            "  - id: node-b\n",              // 9
            "    name: Node B\n",            // 10
            "    kind: ecu\n",   // 11
            "    domain: domain-platform\n", // 12
            "    partitions:\n",             // 13
            "      - id: part-shared\n",     // 14
            "        name: Partition B\n",   // 15
            "      - id: node-a\n",          // 16
            "        name: Collides With Node\n", // 17
        ),
    );

    let loaded = arction_core::load_project(root);
    let project = loaded.project.expect("project should load");
    let first_span = project
        .partition_spans
        .get("part-shared")
        .copied()
        .expect("part-shared span should exist");
    assert_eq!(
        first_span.start_line, 7,
        "partition_spans must keep the first definition instead of silently overwriting with line 14"
    );

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report.diagnostics.iter().any(|d| {
            d.code == "duplicate_id" && d.entity_id.as_deref() == Some("part-shared")
        }),
        "expected duplicate_id for cross-node ComputePartition 'part-shared', got: {:?}",
        report.diagnostics
    );
    assert!(
        report.diagnostics.iter().any(|d| {
            d.code == "duplicate_id" && d.entity_id.as_deref() == Some("node-a")
        }),
        "expected duplicate_id for ComputePartition colliding with Node 'node-a', got: {:?}",
        report.diagnostics
    );
}

#[test]
fn shared_bus_links_binding_same_port_to_different_networks_emit_port_conflict() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-a
    name: Node A
    kind: ecu
    domain: domain-platform
    ports:
      - id: can0
        technology: can_fd
        max_bandwidth_mbps: 5.0
  - id: node-b
    name: Node B
    kind: ecu
    domain: domain-platform
    ports:
      - id: can0
        technology: can_fd
        max_bandwidth_mbps: 5.0
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-can-1
    name: CAN 1
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: net-can-2
    name: CAN 2
    technology: can_fd
    max_bandwidth_mbps: 5.0
    domain: domain-platform
links:
  - id: link-a-can1
    name: Node A CAN 1
    from_node: node-a
    from_port: can0
    network: net-can-1
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: link-a-can2
    name: Node A CAN 2 Clash
    from_node: node-a
    from_port: can0
    network: net-can-2
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: link-b-can1-primary
    name: Node B CAN 1 Primary
    from_node: node-b
    from_port: can0
    network: net-can-1
    max_bandwidth_mbps: 5.0
    domain: domain-platform
  - id: link-b-can1-secondary
    name: Node B CAN 1 Secondary
    from_node: node-b
    from_port: can0
    network: net-can-1
    max_bandwidth_mbps: 5.0
    domain: domain-platform
"#,
    );

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Error);
    assert!(
        report
            .diagnostics
            .iter()
            .any(|d| d.code == "port_conflict" && d.entity_id.as_deref() == Some("link-a-can2")),
        "expected port_conflict when binding node-a.can0 to two different Networks, got: {:?}",
        report.diagnostics
    );
    assert!(
        !report.diagnostics.iter().any(|d| {
            d.code == "port_conflict"
                && matches!(
                    d.entity_id.as_deref(),
                    Some("link-b-can1-primary" | "link-b-can1-secondary")
                )
        }),
        "binding the same port to the same shared-bus Network should not emit port_conflict, got: {:?}",
        report.diagnostics
    );
}

#[test]
fn validator_rejects_empty_names_and_malformed_github_team_matching_codeowners() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: demo-empty
  name: "   "
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-empty-name
    name: ""
    github_team: "@org/valid"
  - id: team-bad-gh-trailing
    name: Bad Trailing Slash
    github_team: "@org/"
  - id: team-bad-gh-double
    name: Bad Double Slash
    github_team: "@org//team"
  - id: team-bad-gh-ws
    name: Bad Leading Space
    github_team: " @org/adas "
  - id: team-bad-gh-email
    name: Bad Email
    github_team: "user@localhost"
  - id: team-good-email
    name: Email Team
    github_team: "power@corp.com"
  - id: team-good-bare
    name: Bare Team
    github_team: "auto-ee/body"
domains:
  - id: domain-empty
    name: "  "
    default_owner: team-good-email
"#,
    );
    write_file(
        root,
        "logical/core.yaml",
        r#"
functions:
  - id: fn-empty
    name: ""
    domain: domain-empty
interfaces:
  - id: if-empty
    name: "   "
    kind: signal
    domain: domain-empty
    producer: fn-empty
    consumers: [fn-empty]
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-empty
    name: ""
    kind: ecu
    domain: domain-empty
    partitions:
      - id: part-empty
        name: " "
    ports:
      - id: p0
        name: ""
"#,
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        r#"
networks:
  - id: net-empty
    name: ""
    domain: domain-empty
links:
  - id: link-empty
    name: "   "
    from_node: node-empty
    network: net-empty
    domain: domain-empty
"#,
    );
    write_file(
        root,
        "physical/power/power.yaml",
        r#"
power_rails:
  - id: rail-empty
    name: ""
    voltage_v: 12.0
    domain: domain-empty
power_channels:
  - id: ch-empty
    name: "  "
    source: rail-empty
    targets: [node-empty]
    domain: domain-empty
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-1
    function: fn-empty
    node: node-empty
    partition: part-empty
    domain: domain-empty
"#,
    );

    let report = check_project(root);
    assert_eq!(report.status, CheckStatus::Error);

    for expected_empty in [
        "demo-empty",
        "team-empty-name",
        "domain-empty",
        "fn-empty",
        "if-empty",
        "node-empty",
        "part-empty",
        "net-empty",
        "link-empty",
        "rail-empty",
        "ch-empty",
    ] {
        assert!(
            report.diagnostics.iter().any(|d| {
                d.code == "invalid_name" && d.entity_id.as_deref() == Some(expected_empty)
            }),
            "expected invalid_name error on '{expected_empty}', got: {:?}",
            report.diagnostics
        );
    }
    assert!(
        report.diagnostics.iter().any(|d| {
            d.code == "invalid_name"
                && d.entity_id.as_deref() == Some("node-empty")
                && d.message.contains("p0")
        }),
        "expected invalid_name error for empty CommunicationPort name 'p0', got: {:?}",
        report.diagnostics
    );

    for bad_team in [
        "team-bad-gh-trailing",
        "team-bad-gh-double",
        "team-bad-gh-ws",
        "team-bad-gh-email",
    ] {
        assert!(
            report.diagnostics.iter().any(|d| {
                d.code == "invalid_github_team" && d.entity_id.as_deref() == Some(bad_team)
            }),
            "expected invalid_github_team error on '{bad_team}', got: {:?}",
            report.diagnostics
        );
    }
    for good_team in ["team-empty-name", "team-good-email", "team-good-bare"] {
        assert!(
            !report.diagnostics.iter().any(|d| {
                d.code == "invalid_github_team" && d.entity_id.as_deref() == Some(good_team)
            }),
            "did not expect invalid_github_team on '{good_team}', got: {:?}",
            report.diagnostics
        );
    }

    // CODEOWNERS must reject the exact same malformed handles (including whitespace-padded and double-slash)
    for bad_handle in ["@org/", "@org//team", " @org/adas ", "user@localhost", ""] {
        let co_dir = TempDir::new().expect("create tempdir");
        write_file(co_dir.path(), "arction.yaml", "schema_version: 1\n");
        write_file(
            co_dir.path(),
            "teams.yaml",
            &format!(
                "teams:\n  - id: team-x\n    name: Team X\n    github_team: \"{bad_handle}\"\ndomains:\n  - id: domain-x\n    name: Domain X\n    default_owner: team-x\n"
            ),
        );
        write_file(
            co_dir.path(),
            "logical/x.yaml",
            "functions:\n  - id: fn-x\n    name: Fn X\n    domain: domain-x\n",
        );
        let err = arction_core::generate_codeowners(co_dir.path())
            .expect_err(&format!("expected CODEOWNERS to reject '{bad_handle}'"));
        assert!(
            matches!(err, arction_core::CodeownersError::InvalidGithubHandle { .. }),
            "expected InvalidGithubHandle for '{bad_handle}', got: {err:?}"
        );
    }
}

#[test]
fn semantic_and_budget_diagnostics_populate_line_numbers_from_source_spans() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
budgets:
  network:
    warning_pct: 50.0
    error_pct: 80.0
  power:
    warning_pct: 50.0
    error_pct: 80.0
  compute:
    warning_pct: 50.0
    error_pct: 80.0
"#,
    );
    write_file(
        root,
        "teams.yaml",
        concat!(
            "teams:\n",                        // 1
            "  - id: team-a\n",                // 2
            "    name: Team A\n",              // 3
            "    github_team: \"@org/a\"\n",   // 4
            "  - id: team-bad\n",              // 5
            "    name: Bad Team\n",            // 6
            "    github_team: \"@org/\"\n",    // 7
            "domains:\n",                      // 8
            "  - id: domain-a\n",              // 9
            "    name: Domain A\n",            // 10
            "    default_owner: team-a\n",     // 11
        ),
    );
    write_file(
        root,
        "logical/core.yaml",
        concat!(
            "functions:\n",                         // 1
            "  - id: fn-prod\n",                    // 2
            "    name: Producer\n",                 // 3
            "    domain: domain-a\n",               // 4
            "    compute_demand:\n",                // 5
            "      cpu_cores: 3.0\n",               // 6
            "  - id: fn-cons\n",                    // 7
            "    name: Consumer\n",                 // 8
            "    domain: domain-a\n",               // 9
            "  - id: fn-orphan\n",                  // 10
            "    name: Orphan\n",                   // 11
            "interfaces:\n",                        // 12
            "  - id: if-heavy\n",                   // 13
            "    name: Heavy\n",                    // 14
            "    kind: service\n",                  // 15
            "    domain: domain-a\n",               // 16
            "    producer: fn-prod\n",              // 17
            "    consumers: [fn-cons]\n",           // 18
            "    avg_mbps: 9.0\n",                  // 19
            "    peak_mbps: 9.0\n",                 // 20
            "  - id: if-bad-bw\n",                  // 21
            "    name: Bad BW\n",                   // 22
            "    kind: signal\n",                   // 23
            "    domain: domain-a\n",               // 24
            "    producer: fn-prod\n",              // 25
            "    consumers: [fn-cons]\n",           // 26
            "    bandwidth_mbps: 1.0\n",            // 27
            "    payload_bytes: 8\n",               // 28
            "    rate_hz: 10.0\n",                  // 29
        ),
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        concat!(
            "nodes:\n",                             // 1
            "  - id: node-a\n",                     // 2
            "    name: Node A\n",                   // 3
            "    kind: ecu\n",          // 4
            "    domain: domain-a\n",               // 5
            "    voltage_v: 12.0\n",                // 6
            "    power_draw:\n",                    // 7
            "      normal:\n",                      // 8
            "        power_w: 90.0\n",              // 9
            "    partitions:\n",                    // 10
            "      - id: part-a\n",                 // 11
            "        name: Part A\n",               // 12
            "        compute_capacity:\n",          // 13
            "          cpu_cores: 3.5\n",           // 14
            "  - id: node-b\n",                     // 15
            "    name: Node B\n",                   // 16
            "    kind: ecu\n",                      // 17
            "    domain: domain-a\n",               // 18
            "    voltage_v: 12.0\n",                // 19
            "    partitions:\n",                    // 20
            "      - id: part-a\n",                 // 21
            "        name: Dup Part A\n",           // 22
        ),
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        concat!(
            "networks:\n",                          // 1
            "  - id: net-bus\n",                    // 2
            "    name: Bus\n",                      // 3
            "    technology: can_fd\n",             // 4
            "    max_bandwidth_mbps: 10.0\n",       // 5
            "    domain: domain-a\n",               // 6
            "links:\n",                             // 7
            "  - id: link-a\n",                     // 8
            "    name: Link A\n",                   // 9
            "    from_node: node-a\n",              // 10
            "    network: net-bus\n",               // 11
            "    max_bandwidth_mbps: 10.0\n",       // 12
            "    domain: domain-a\n",               // 13
            "  - id: link-b\n",                     // 14
            "    name: Link B\n",                   // 15
            "    from_node: node-b\n",              // 16
            "    network: net-bus\n",               // 17
            "    max_bandwidth_mbps: 10.0\n",       // 18
            "    domain: domain-a\n",               // 19
        ),
    );
    write_file(
        root,
        "physical/power/power.yaml",
        concat!(
            "power_rails:\n",                       // 1
            "  - id: rail-12v\n",                   // 2
            "    name: 12V Rail\n",                 // 3
            "    voltage_v: 12.0\n",                // 4
            "    max_power_w: 100.0\n",             // 5
            "    domain: domain-a\n",               // 6
            "power_channels:\n",                    // 7
            "  - id: ch-a\n",                       // 8
            "    name: Ch A\n",                     // 9
            "    source: rail-12v\n",               // 10
            "    targets: [node-a]\n",              // 11
            "    max_power_w: 100.0\n",             // 12
            "    domain: domain-a\n",               // 13
        ),
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        concat!(
            "function_allocations:\n",              // 1
            "  - id: alloc-prod\n",                 // 2
            "    function: fn-prod\n",              // 3
            "    node: node-a\n",                   // 4
            "    partition: part-a\n",              // 5
            "    domain: domain-a\n",               // 6
            "  - id: alloc-cons\n",                 // 7
            "    function: fn-cons\n",              // 8
            "    node: node-b\n",                   // 9
            "    partition: part-a\n",              // 10
            "    domain: domain-a\n",               // 11
            "  - id: alloc-dangling\n",             // 12
            "    function: fn-missing\n",           // 13
            "    node: node-a\n",                   // 14
            "    partition: part-a\n",              // 15
            "    domain: domain-a\n",               // 16
        ),
    );

    let report = check_project(root);
    let find_line = |code: &str, entity_id: &str| -> Option<usize> {
        report
            .diagnostics
            .iter()
            .find(|d| d.code == code && d.entity_id.as_deref() == Some(entity_id))
            .unwrap_or_else(|| {
                panic!(
                    "expected diagnostic code={code} entity_id={entity_id}, got: {:?}",
                    report.diagnostics
                )
            })
            .line
    };

    assert_eq!(find_line("invalid_github_team", "team-bad"), Some(5));
    assert_eq!(find_line("unowned_element", "fn-orphan"), Some(10));
    assert_eq!(find_line("unallocated_function", "fn-orphan"), Some(10));
    assert_eq!(find_line("invalid_interface_bandwidth", "if-bad-bw"), Some(21));
    assert_eq!(find_line("duplicate_id", "part-a"), Some(21));
    assert_eq!(find_line("dangling_reference", "alloc-dangling"), Some(12));
    assert_eq!(find_line("network_budget_exceeded", "net-bus"), Some(2));
    assert_eq!(find_line("link_budget_exceeded", "link-a"), Some(8));
    assert_eq!(find_line("power_rail_budget_exceeded", "rail-12v"), Some(2));
    assert_eq!(find_line("power_channel_budget_exceeded", "ch-a"), Some(8));
    assert_eq!(find_line("compute_partition_budget_exceeded", "part-a"), Some(11));
}

#[test]
fn unattached_network_warns_only_for_unused_buses_unless_disabled() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "physical/networks/buses.yaml",
        r#"
networks:
  - {id: spare, name: Spare}
  - {id: active, name: Active}
links:
  - {id: tap, name: Tap, from_node: ecu, network: active}
"#,
    );
    write_file(
        root,
        "physical/nodes/hw.yaml",
        "nodes: [{id: ecu, name: ECU, kind: ecu}]",
    );
    for (rules, expected) in [
        ("", vec![("spare", Severity::Warning)]),
        ("  unattached_network: off", vec![]),
    ] {
        write_file(
            root,
            "arction.yaml",
            &format!("schema_version: 1\nrules:\n  unowned_element: off\n{rules}\n"),
        );
        let report = check_project(root);
        assert_eq!(
            report
                .diagnostics
                .iter()
                .map(|d| (d.entity_id.as_deref().unwrap_or(""), d.severity))
                .collect::<Vec<_>>(),
            expected,
            "{:?}",
            report.diagnostics
        );
    }
}

#[test]
fn legacy_node_roles_are_rejected_as_hardware_kinds() {
    let dir = TempDir::new().unwrap();
    write_file(dir.path(), "arction.yaml", "schema_version: 1");
    for kind in ["central_compute", "zone_controller", "gateway"] {
        write_file(
            dir.path(),
            "physical/nodes/legacy.yaml",
            &format!("nodes: [{{id: hw, name: HW, kind: {kind}}}]"),
        );
        assert!(check_project(dir.path())
            .diagnostics
            .iter()
            .any(|d| d.message.contains(kind) && d.message.contains("ecu")));
    }
}

#[test]
fn can_fd_data_rate_supplies_missing_capacity_but_never_overrides_an_explicit_limit() {
    let dir = TempDir::new().unwrap();
    write_file(
        dir.path(),
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        dir.path(),
        "physical/networks/buses.yaml",
        r#"
networks:
  - id: front
    name: Front
    technology: can_fd
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 2000}
  - id: rear
    name: Rear
    technology: can_fd
    max_bandwidth_mbps: 1.5
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 2000}
"#,
    );
    let r = check_project(dir.path());
    assert_eq!(r.summary.errors, 0, "{:?}", r.diagnostics);
    assert_eq!(
        r.budgets.network.networks["front"].max_bandwidth_mbps,
        Some(2.0)
    );
    assert_eq!(
        r.budgets.network.networks["rear"].max_bandwidth_mbps,
        Some(1.5)
    );
}

#[test]
fn protocol_constraints_follow_the_routed_ethernet_network() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "physical/nodes/hw.yaml",
        r#"
nodes:
  - {id: a, name: Camera, kind: sensor, ports: [{id: tx, technology: ethernet, ethernet: {pvid: 10, tagged_vlans: [12], queues: [{id: 6}, {id: 5}]}}]}
  - id: b
    name: Switch
    kind: switch
    ports:
      - {id: p1, technology: ethernet, ethernet: {pvid: 10, tagged_vlans: [12]}}
      - {id: p2, technology: ethernet, ethernet: {vlan_network: net, pvid: 10}}
"#,
    );
    write_file(
        root,
        "allocations/map.yaml",
        r#"
function_allocations:
  - {id: fa, function: send, node: a}
  - {id: fb, function: receive, node: b}
"#,
    );
    write_file(
        root,
        "physical/networks/eth.yaml",
        r#"
networks:
  - id: net
    name: Backbone
    technology: ethernet
    ethernet:
      vlans: [{id: 10}, {id: 12}]
      queues: [{id: 6, vlan_id: 10}]
links:
  - {id: cable, name: Cable, from_node: a, from_port: tx, to_node: b, to_port: p1, network: net, ethernet: {allowed_vlans: [10, 12]}}
"#,
    );
    for (vlan, priority) in [(10, 6), (11, 6), (10, 5), (12, 6)] {
        write_file(
            root,
            "logical/stream.yaml",
            &format!(
                r#"
functions:
  - {{id: send, name: Camera}}
  - {{id: receive, name: Perception}}
interfaces:
  - id: video
    name: Video
    kind: service
    producer: send
    consumers: [receive]
    vlan_id: {vlan}
    priority: {priority}
    max_latency_ms: 20
"#
            ),
        );
        let r = check_project(root);
        assert_eq!(
            r.summary.errors == 0,
            (vlan, priority) == (10, 6),
            "{:?}",
            r.diagnostics
        );
        if vlan == 11 {
            assert!(r
                .diagnostics
                .iter()
                .any(|d| d.entity_id.as_deref() == Some("video")
                    && d.message.contains("11")
                    && d.message.contains("net")));
        }
    }
}

#[test]
fn rejects_invalid_protocol_bounds_references_and_technologies() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "physical/networks/bad.yaml",
        r#"
networks:
  - {id: mismatch, name: LIN, technology: lin, ethernet: {}}
  - {id: reversed, name: CAN, technology: can_fd, can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 100}}
  - {id: zero, name: CAN, technology: can_fd, can_fd: {arbitration_bitrate_kbps: 0, data_bitrate_kbps: 500}}
  - {id: wrong, name: CAN, technology: can, can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 500}}
  - {id: bad-vlan, name: ETH, technology: ethernet, ethernet: {vlans: [{id: 4095, name: Reserved}]}}
  - {id: repeated, name: ETH, technology: ethernet, ethernet: {vlans: [{id: 10}, {id: 10}]}}
  - {id: bad-queue, name: ETH, technology: ethernet, ethernet: {queues: [{id: 8, name: Queue}]}}
  - {id: bad-ref, name: ETH, technology: ethernet, ethernet: {queues: [{id: 6, name: Queue, vlan_id: 10}]}}
"#,
    );
    write_file(root, "logical/bad.yaml", "interfaces: [{id: signal, kind: signal, name: Signal, max_latency_ms: 0, priority: 8, vlan_id: 0}]");
    let r = check_project(root);
    for id in [
        "mismatch",
        "reversed",
        "zero",
        "wrong",
        "bad-vlan",
        "bad-queue",
        "bad-ref",
    ] {
        assert!(
            r.diagnostics
                .iter()
                .any(|d| d.entity_id.as_deref() == Some(id) && d.severity == Severity::Error),
            "{id}"
        );
    }
    assert!(r.diagnostics.iter().any(|d| d.entity_id.as_deref() == Some("repeated")
        && d.message.contains("VLAN 10 is already defined on this Network")));
    for field in ["max_latency_ms", "priority", "vlan_id"] {
        assert!(r
            .diagnostics
            .iter()
            .any(|d| d.message.contains(field) && d.entity_id.as_deref() == Some("signal")));
    }
}

#[test]
fn vlan_memberships_resolve_in_the_attached_network_even_without_traffic() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "physical/networks/backbone.yaml",
        r#"
networks:
  - {id: main, name: Main, technology: ethernet, ethernet: {vlans: [{id: 10}, {id: 20}]}}
  - {id: aux, name: Aux, technology: ethernet, ethernet: {vlans: [{id: 10}, {id: 30}]}}
links:
  - {id: cable, name: Cable, from_node: sw, from_port: p1, network: main, ethernet: {allowed_vlans: [30]}}
  - {id: repeat, name: Repeat, from_node: sw, from_port: p2, network: aux, ethernet: {allowed_vlans: [10, 10]}}
"#,
    );
    write_file(
        root,
        "physical/nodes/switch.yaml",
        r#"
nodes:
  - id: sw
    name: Switch
    kind: switch
    ports:
      - {id: p1, technology: ethernet, ethernet: {pvid: 30}}
      - {id: p2, technology: ethernet, ethernet: {vlan_network: main, pvid: 10}}
      - {id: p3, technology: ethernet, ethernet: {vlan_network: aux, pvid: 10, tagged_vlans: [10]}}
      - {id: p4, technology: ethernet, ethernet: {vlan_network: main, tagged_vlans: [20, 20]}}
      - {id: p5, technology: ethernet, ethernet: {vlan_network: aux, queues: [{id: 6, vlan_id: 20}]}}
      - {id: p6, technology: ethernet, ethernet: {pvid: 10}}
      - {id: p7, technology: ethernet, ethernet: {vlan_network: main, pvid: 10, queues: [{id: 6, vlan_id: 20}]}}
"#,
    );
    let result = check_project(root);
    for id in ["cable", "repeat", "p1", "p2", "p3", "p4", "p5", "p6"] {
        assert!(
            result
                .diagnostics
                .iter()
                .any(|d| d.code == "invalid_protocol" && d.message.contains(id)),
            "{id}: {:?}",
            result.diagnostics
        );
    }
    assert_eq!(result.summary.errors, 8, "{:?}", result.diagnostics);
}

#[test]
fn routed_vlan_requires_link_permission_and_matching_wire_tags() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "logical/stream.yaml",
        r#"
functions: [{id: send, name: Camera}, {id: receive, name: Display}]
interfaces:
  - {id: video, name: Video, kind: service, producer: send, consumers: [receive], vlan_id: 10}
"#,
    );
    write_file(
        root,
        "allocations/map.yaml",
        r#"
function_allocations: [{id: fa, function: send, node: a}, {id: fb, function: receive, node: b}]
"#,
    );
    for (receiver, allowed, problem) in [
        ("tagged_vlans: [10]", "[10]", None),
        ("pvid: 10", "[10]", Some("tagging")),
        ("pvid: 20", "[10]", Some("b.rx")),
        ("tagged_vlans: [10]", "[20]", Some("cable")),
    ] {
        write_file(
            root,
            "physical/nodes/devices.yaml",
            &format!(
                r#"
nodes:
  - {{id: a, name: A, kind: switch, ports: [{{id: tx, technology: ethernet, ethernet: {{pvid: 20, tagged_vlans: [10]}}}}]}}
  - {{id: b, name: B, kind: switch, ports: [{{id: rx, technology: ethernet, ethernet: {{{receiver}}}}}]}}
"#
            ),
        );
        write_file(
            root,
            "physical/networks/backbone.yaml",
            &format!(
                r#"
networks:
  - {{id: net, name: Main, technology: ethernet, ethernet: {{vlans: [{{id: 10}}, {{id: 20}}]}}}}
links:
  - {{id: cable, name: Cable, from_node: a, from_port: tx, to_node: b, to_port: rx, network: net, ethernet: {{allowed_vlans: {allowed}}}}}
"#
            ),
        );
        let result = check_project(root);
        assert_eq!(
            result.summary.errors,
            usize::from(problem.is_some()),
            "{receiver}: {:?}",
            result.diagnostics
        );
        if let Some(reason) = problem {
            assert!(result
                .diagnostics
                .iter()
                .any(|d| d.entity_id.as_deref() == Some("video") && d.message.contains(reason)));
        }
    }
}

#[test]
fn ethernet_link_inherits_its_network_from_either_or_both_bound_ports() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "physical/networks/backbone.yaml",
        r#"
networks:
  - {id: main, name: Main, technology: ethernet, ethernet: {vlans: [{id: 10}]}}
links:
  - {id: cable, name: Cable, from_node: a, from_port: tx, to_node: b, to_port: rx, ethernet: {allowed_vlans: [10]}}
"#,
    );
    write_file(
        root,
        "logical/stream.yaml",
        r#"
functions: [{id: send, name: Camera}, {id: receive, name: Display}]
interfaces:
  - {id: video, name: Video, kind: service, producer: send, consumers: [receive], vlan_id: 10, peak_mbps: 8}
"#,
    );
    write_file(
        root,
        "allocations/map.yaml",
        r#"
function_allocations: [{id: fa, function: send, node: a}, {id: fb, function: receive, node: b}]
"#,
    );
    let catalog = "vlan_network: main, ";
    for (from, to) in [(catalog, ""), ("", catalog), (catalog, catalog)] {
        write_file(
            root,
            "physical/nodes/devices.yaml",
            &format!(
                r#"
nodes:
  - {{id: a, name: A, kind: ecu, ports: [{{id: tx, technology: ethernet, ethernet: {{{from}pvid: 10}}}}]}}
  - {{id: b, name: B, kind: switch, ports: [{{id: rx, technology: ethernet, ethernet: {{{to}pvid: 10}}}}]}}
"#
            ),
        );
        let report = check_project(root);
        assert_eq!(report.status, CheckStatus::Ok, "{:?}", report.diagnostics);
        assert_eq!(
            report.budgets.network.routes["video"].traversed_networks,
            ["main"]
        );
        assert_eq!(report.budgets.network.networks["main"].peak_mbps, 8.0);
    }
}

#[test]
fn ethernet_link_conflict_identifies_both_ports_and_does_not_pick_a_network() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "physical/networks/backbone.yaml",
        r#"
networks:
  - {id: main, name: Main, technology: ethernet}
  - {id: aux, name: Aux, technology: ethernet}
links:
  - {id: cable, name: Cable, from_node: a, from_port: tx, to_node: b, to_port: rx}
"#,
    );
    write_file(
        root,
        "physical/nodes/devices.yaml",
        r#"
nodes:
  - {id: a, name: A, kind: ecu, ports: [{id: tx, technology: ethernet, ethernet: {vlan_network: main}}]}
  - {id: b, name: B, kind: switch, ports: [{id: rx, technology: ethernet, ethernet: {vlan_network: aux}}]}
"#,
    );
    let r = check_project(root);
    let errors: Vec<_> = r
        .diagnostics
        .iter()
        .filter(|d| d.severity == Severity::Error)
        .collect();
    assert_eq!(errors.len(), 1, "{:?}", r.diagnostics);
    assert_eq!(errors[0].entity_id.as_deref(), Some("cable"));
    for token in ["a.tx", "main", "b.rx", "aux"] {
        assert!(errors[0].message.contains(token), "{errors:?}");
    }
    assert_eq!(
        r.diagnostics
            .iter()
            .filter(|d| d.code == "unattached_network")
            .count(),
        2
    );
}

#[test]
fn bundle_marks_inherited_links_without_rewriting_explicit_or_unbound_connections() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    let yaml = r#"
networks:
  - {id: main, name: Main, technology: ethernet}
links:
  - {id: auto, name: Auto, from_node: a, to_node: b, to_port: rx}
  - {id: manual, name: Manual, from_node: a, to_node: b, to_port: second, network: main}
  - {id: unbound, name: Unbound, from_node: a, to_node: b}
"#;
    write_file(root, "physical/networks/backbone.yaml", yaml);
    write_file(
        root,
        "physical/nodes/devices.yaml",
        r#"
nodes:
  - {id: a, name: A, kind: ecu}
  - id: b
    name: B
    kind: switch
    ports:
      - {id: rx, technology: ethernet, ethernet: {vlan_network: main}}
      - {id: second, technology: ethernet, ethernet: {vlan_network: main}}
"#,
    );
    let bundle = arction_core::build_pages_bundle(root).unwrap();
    let model = serde_json::to_value(&bundle.model).unwrap();
    assert_eq!(model["links"][0]["network"], "main");
    assert_eq!(bundle.inherited_link_ids, ["auto"]);
    assert!(model["links"][2]["network"].is_null());
    assert!(bundle.traceability["main"]
        .related
        .iter()
        .any(|id| id == "auto"));
    assert_eq!(
        fs::read_to_string(root.join("physical/networks/backbone.yaml")).unwrap(),
        yaml
    );
}

fn vlan_route_project(ports: &str, links: &str, interface_fields: &str) -> TempDir {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\nrules: {unowned_element: off}",
    );
    write_file(
        root,
        "logical/stream.yaml",
        &format!(
            r#"
functions: [{{id: send, name: Sender}}, {{id: receive, name: Receiver}}]
interfaces:
  - {{id: video, name: Video, kind: service, producer: send, consumers: [receive]{interface_fields}}}
"#
        ),
    );
    write_file(
        root,
        "allocations/map.yaml",
        r#"
function_allocations: [{id: fa, function: send, node: a}, {id: fb, function: receive, node: b}]
"#,
    );
    write_file(
        root,
        "physical/nodes/devices.yaml",
        &format!("nodes:\n{ports}"),
    );
    write_file(
        root,
        "physical/networks/backbone.yaml",
        &format!(
            r#"
networks:
  - {{id: net, name: Main, technology: ethernet, ethernet: {{vlans: [{{id: 10}}, {{id: 20}}]}}}}
links:
{links}
"#
        ),
    );
    dir
}

#[test]
fn vlan_route_rejects_disjoint_links_even_for_zero_demand_without_a_vid() {
    let dir = vlan_route_project(
        r#"
  - {id: a, name: A, kind: ecu}
  - {id: b, name: B, kind: ecu}
  - id: sw
    name: Switch
    kind: switch
    ports:
      - {id: p1, technology: ethernet, ethernet: {vlan_network: net, pvid: 10}}
      - {id: p2, technology: ethernet, ethernet: {vlan_network: net, pvid: 20}}"#,
        r#"
  - {id: left, name: Left, from_node: a, to_node: sw, to_port: p1}
  - {id: right, name: Right, from_node: b, to_node: sw, to_port: p2}"#,
        "",
    );
    let r = check_project(dir.path());
    assert!(r.budgets.network.routes["video"].traversed_links.is_empty());
    assert!(r.budgets.network.links["left"].interfaces.is_empty());
    assert!(
        r.diagnostics.iter().any(|d| d.code == "vlan_unreachable"
            && d.entity_id.as_deref() == Some("video")
            && d.severity == Severity::Error
            && d.message.contains("left")
            && d.message.contains("right")),
        "{:?}",
        r.diagnostics
    );
}

#[test]
fn vlan_route_tag_mismatch_is_visible_even_without_a_declared_vid() {
    let dir = vlan_route_project(
        r#"
  - {id: a, name: A, kind: ecu, ports: [{id: tx, technology: ethernet, ethernet: {pvid: 10}}]}
  - {id: b, name: B, kind: switch, ports: [{id: rx, technology: ethernet, ethernet: {tagged_vlans: [10]}}]}"#,
        "  - {id: cable, name: Cable, from_node: a, from_port: tx, to_node: b, to_port: rx, network: net}", "");
    let r = check_project(dir.path());
    assert!(
        r.diagnostics.iter().any(|d| d.code == "vlan_tag_mismatch"
            && d.message.contains("cable")
            && d.message.contains("a.tx untagged")
            && d.message.contains("b.rx tagged")
            && d.message.contains("10")),
        "{:?}",
        r.diagnostics
    );
}

#[test]
fn vlan_route_infers_a_single_vid_across_access_and_trunk() {
    let dir = vlan_route_project(
        r#"
  - {id: a, name: A, kind: ecu}
  - {id: b, name: B, kind: ecu}
  - id: sw
    name: Switch
    kind: switch
    ports:
      - {id: p1, technology: ethernet, ethernet: {vlan_network: net, tagged_vlans: [10, 20]}}
      - {id: p2, technology: ethernet, ethernet: {vlan_network: net, pvid: 20}}"#,
        r#"
  - {id: left, name: Left, from_node: a, to_node: sw, to_port: p1}
  - {id: right, name: Right, from_node: b, to_node: sw, to_port: p2}"#,
        "",
    );
    let r = check_project(dir.path());
    assert!(
        !r.diagnostics.iter().any(|d| d.severity == Severity::Error),
        "{:?}",
        r.diagnostics
    );
    assert_eq!(
        serde_json::to_value(&r.budgets.network.routes["video"]).unwrap()["vlan_id"],
        20
    );
}

#[test]
fn vlan_route_warns_on_multiple_common_vids_without_guessing() {
    let dir = vlan_route_project(
        "  - {id: a, name: A, kind: ecu}\n  - {id: b, name: B, kind: ecu}",
        "  - {id: cable, name: Cable, from_node: a, to_node: b, network: net}",
        "",
    );
    let r = check_project(dir.path());
    assert!(
        r.diagnostics.iter().any(|d| d.code == "ambiguous_vlan"
            && d.severity == Severity::Warning
            && d.message.contains("10")
            && d.message.contains("20")),
        "{:?}",
        r.diagnostics
    );
    assert!(!r.diagnostics.iter().any(|d| d.severity == Severity::Error));
    assert_eq!(r.budgets.network.routes["video"].vlan_id, None);
}

#[test]
fn vlan_route_auto_skips_shorter_tag_conflicts_and_honours_explicit_vid() {
    for fields in ["", ", vlan_id: 20"] {
        let dir = vlan_route_project(
            r#"
  - {id: a, name: A, kind: ecu, ports: [{id: tx, technology: ethernet, ethernet: {pvid: 20}}]}
  - {id: b, name: B, kind: ecu, ports: [{id: rx, technology: ethernet, ethernet: {tagged_vlans: [20]}}]}
  - {id: sw, name: Switch, kind: switch}"#,
            r#"
  - {id: short, name: Direct, from_node: a, from_port: tx, to_node: b, to_port: rx, network: net}
  - {id: blocked, name: Blocked, from_node: a, to_node: b, network: net, ethernet: {allowed_vlans: []}}
  - {id: left, name: Left, from_node: a, to_node: sw, network: net}
  - {id: right, name: Right, from_node: b, to_node: sw, network: net, ethernet: {allowed_vlans: [20]}}"#,
            fields,
        );
        let r = check_project(dir.path());
        assert_eq!(r.summary.errors, 0, "{:?}", r.diagnostics);
        let route = &r.budgets.network.routes["video"];
        assert_eq!(route.traversed_links, ["left", "right"]);
        assert_eq!(route.vlan_id, Some(20));
    }
}

#[test]
fn vlan_route_keeps_user_path_even_when_a_compatible_alternative_exists() {
    let dir = vlan_route_project(
        "  - {id: a, name: A, kind: ecu}\n  - {id: b, name: B, kind: ecu}",
        r#"
  - {id: old, name: Old, from_node: a, to_node: b, network: net, ethernet: {allowed_vlans: [10]}}
  - {id: new, name: New, from_node: a, to_node: b, network: net, ethernet: {allowed_vlans: [20]}}"#,
        ", vlan_id: 20, peak_mbps: 8",
    );
    let auto = check_project(dir.path());
    assert_eq!(auto.summary.errors, 0, "{:?}", auto.diagnostics);
    assert_eq!(
        auto.budgets.network.routes["video"].traversed_links,
        ["new"]
    );
    write_file(
        dir.path(),
        "allocations/path.yaml",
        "interface_routes: [{id: saved, interface: video, path: [old]}]",
    );
    let r = check_project(dir.path());
    assert!(r
        .diagnostics
        .iter()
        .any(|d| d.code == "undeclared_vlan" && d.message.contains("old")));
    assert_eq!(r.budgets.network.routes["video"].traversed_links, ["old"]);
    assert_eq!(r.budgets.network.links["old"].peak_mbps, 8.0);
    assert_eq!(r.budgets.network.links["new"].peak_mbps, 0.0);
}

#[test]
fn vlan_route_uses_one_vid_for_pinned_and_automatic_consumers() {
    let dir = vlan_route_project(
        r#"
  - {id: a, name: A, kind: ecu}
  - {id: b, name: B, kind: ecu}
  - {id: c, name: C, kind: ecu}"#,
        r#"
  - {id: ab, name: AB, from_node: a, to_node: b, network: net, ethernet: {allowed_vlans: [10]}}
  - {id: bc, name: BC, from_node: b, to_node: c, network: net, ethernet: {allowed_vlans: [10]}}
  - {id: ac, name: AC, from_node: a, to_node: c, network: net, ethernet: {allowed_vlans: [20]}}"#,
        "",
    );
    write_file(
        dir.path(),
        "logical/stream.yaml",
        r#"
functions: [{id: send, name: Sender}, {id: receive, name: Receiver}, {id: other, name: Other}]
interfaces: [{id: video, name: Video, kind: service, producer: send, consumers: [receive, other]}]
"#,
    );
    write_file(
        dir.path(),
        "allocations/path.yaml",
        r#"
function_allocations: [{id: fc, function: other, node: c}]
interface_routes: [{id: saved, interface: video, path: [ab]}]
"#,
    );
    let r = check_project(dir.path());
    assert_eq!(r.summary.errors, 0, "{:?}", r.diagnostics);
    assert_eq!(
        r.budgets.network.routes["video"].traversed_links,
        ["ab", "bc"]
    );
    assert_eq!(r.budgets.network.routes["video"].vlan_id, Some(10));
}
