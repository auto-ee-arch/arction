use arction_core::model::{
    ComputeResources, FunctionAllocation, Interface, InterfaceKind, InterfaceRoute, Link,
    LogicalFunction, Node, NodeKind,
};
use arction_core::{
    build_pages_bundle, check_project, create_entity, delete_entity, diff_revisions, load_project,
    load_view_layout, load_view_layouts, patch_entity, remove_view_node_layouts, reset_view_layout,
    update_entity, upsert_view_node_layouts, write_view_layout, CheckStatus, EntityKind,
    EntityLayer, EntityRecord, FieldPatch, LayoutError, MutationError, NodeLayout, SourceSpan,
    ViewLayout,
};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(path, content).expect("write fixture file");
}

#[test]
fn load_project_and_build_pages_expose_exact_source_file_and_line_spans_for_every_entity() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");

    // Lines 1..=14
    write_file(
        root,
        "teams.yaml",
        concat!(
            "# Governance teams and domains\n",        // 1
            "teams:\n",                                // 2
            "  - id: team-adas\n",                     // 3
            "    name: ADAS Team\n",                   // 4
            "    github_team: \"@org/adas\"\n",        // 5
            "\n",                                      // 6
            "# Domains section\n",                     // 7
            "domains:\n",                              // 8
            "  - id: domain-adas\n",                   // 9
            "    name: ADAS\n",                        // 10
            "    default_owner: team-adas\n",          // 11
        ),
    );

    // Logical file with block scalar description containing `#` and `- ` plus comments between items
    write_file(
        root,
        "logical/adas.yaml",
        concat!(
            "# ADAS logical layer\n",                  // 1
            "functions:\n",                            // 2
            "  # Perception pipeline\n",               // 3
            "  - id: fn-perception\n",                 // 4
            "    name: Perception\n",                  // 5
            "    domain: domain-adas\n",               // 6
            "    compute_demand:\n",                   // 7
            "      cpu_cores: 4.0 # 4 cores\n",        // 8
            "      ram_mb: 2048.0\n",                  // 9
            "    description: |\n",                    // 10
            "      Runs perception pipeline.\n",       // 11
            "      - Not a YAML list item\n",          // 12
            "      # Not a comment\n",                 // 13
            "\n",                                      // 14
            "  # Planning pipeline\n",                 // 15
            "  - id: fn-planning\n",                   // 16
            "    name: Planning\n",                    // 17
            "    domain: domain-adas\n",               // 18
            "\n",                                      // 19
            "interfaces:\n",                           // 20
            "  - id: if-objects\n",                    // 21
            "    name: Detected Objects\n",            // 22
            "    kind: service\n",                     // 23
            "    domain: domain-adas\n",               // 24
            "    producer: fn-perception\n",           // 25
            "    consumers:\n",                        // 26
            "      - fn-planning\n",                   // 27
            "    avg_mbps: 120.0\n",                   // 28
            "    peak_mbps: 200.0 # burst\n",          // 29
        ),
    );

    write_file(
        root,
        "physical/nodes/ccu.yaml",
        concat!(
            "nodes:\n",                                // 1
            "  - id: node-ccu\n",                      // 2
            "    name: Central Compute\n",             // 3
            "    kind: ecu\n",             // 4
            "    domain: domain-adas\n",               // 5
            "    voltage_v: 12.0\n",                   // 6
            "    power_draw:\n",                       // 7
            "      normal:\n",                         // 8
            "        power_w: 50.0\n",                 // 9
            "    partitions:\n",                       // 10
            "      - id: part-soc\n",                  // 11
            "        name: SoC\n",                     // 12
            "        compute_capacity:\n",             // 13
            "          cpu_cores: 8.0\n",              // 14
            "          ram_mb: 4096.0\n",              // 15
        ),
    );

    write_file(
        root,
        "physical/networks/net.yaml",
        concat!(
            "networks:\n",                             // 1
            "  - id: net-eth\n",                       // 2
            "    name: Ethernet\n",                    // 3
            "    technology: ethernet\n",              // 4
            "    max_bandwidth_mbps: 1000.0\n",        // 5
            "    domain: domain-adas\n",               // 6
            "links:\n",                                // 7
            "  - id: link-ccu-eth\n",                  // 8
            "    name: CCU Uplink\n",                  // 9
            "    from_node: node-ccu\n",               // 10
            "    network: net-eth\n",                  // 11
            "    max_bandwidth_mbps: 1000.0\n",        // 12
            "    domain: domain-adas\n",               // 13
        ),
    );

    write_file(
        root,
        "physical/power/power.yaml",
        concat!(
            "power_rails:\n",                          // 1
            "  - id: rail-12v\n",                      // 2
            "    name: 12V Rail\n",                    // 3
            "    voltage_v: 12.0\n",                   // 4
            "    max_current_a: 50.0\n",               // 5
            "    domain: domain-adas\n",               // 6
            "power_channels:\n",                       // 7
            "  - id: ch-ccu\n",                        // 8
            "    name: CCU Channel\n",                 // 9
            "    source: rail-12v\n",                  // 10
            "    targets:\n",                          // 11
            "      - node-ccu\n",                      // 12
            "    max_current_a: 20.0\n",               // 13
            "    domain: domain-adas\n",               // 14
        ),
    );

    write_file(
        root,
        "allocations/adas.yaml",
        concat!(
            "function_allocations:\n",                 // 1
            "  - id: alloc-perception\n",              // 2
            "    function: fn-perception\n",           // 3
            "    node: node-ccu\n",                    // 4
            "    partition: part-soc\n",               // 5
            "    domain: domain-adas\n",               // 6
            "interface_routes:\n",                     // 7
            "  - id: route-objects\n",                 // 8
            "    interface: if-objects\n",             // 9
            "    path:\n",                             // 10
            "      - link-ccu-eth\n",                  // 11
            "    domain: domain-adas\n",               // 12
        ),
    );

    let loaded = load_project(root);
    assert!(
        loaded.problems.is_empty(),
        "unexpected load problems: {:?}",
        loaded.problems
    );
    let project = loaded.project.expect("loaded project");

    // Verify Sourced<T>.span directly
    assert_eq!(
        project.functions[0].span,
        Some(SourceSpan {
            start_line: 4,
            end_line: 13
        })
    );
    assert_eq!(
        project.functions[1].span,
        Some(SourceSpan {
            start_line: 16,
            end_line: 18
        })
    );
    assert_eq!(
        project.interfaces[0].span,
        Some(SourceSpan {
            start_line: 21,
            end_line: 29
        })
    );

    // Verify LoadedProject::entity_location for every layer
    let loc_team = project.entity_location("team-adas").expect("team location");
    assert_eq!(loc_team.file, "teams.yaml");
    assert_eq!(loc_team.kind, EntityKind::Team);
    assert_eq!(loc_team.layer, EntityLayer::Governance);
    assert_eq!(
        loc_team.span,
        SourceSpan {
            start_line: 3,
            end_line: 5
        }
    );

    let loc_domain = project
        .entity_location("domain-adas")
        .expect("domain location");
    assert_eq!(loc_domain.file, "teams.yaml");
    assert_eq!(
        loc_domain.span,
        SourceSpan {
            start_line: 9,
            end_line: 11
        }
    );

    let loc_node = project.entity_location("node-ccu").expect("node location");
    assert_eq!(loc_node.file, "physical/nodes/ccu.yaml");
    assert_eq!(loc_node.kind, EntityKind::Node);
    assert_eq!(loc_node.layer, EntityLayer::Physical);
    assert_eq!(
        loc_node.span,
        SourceSpan {
            start_line: 2,
            end_line: 15
        }
    );

    let loc_link = project
        .entity_location("link-ccu-eth")
        .expect("link location");
    assert_eq!(loc_link.file, "physical/networks/net.yaml");
    assert_eq!(
        loc_link.span,
        SourceSpan {
            start_line: 8,
            end_line: 13
        }
    );

    let loc_ch = project
        .entity_location("ch-ccu")
        .expect("power channel location");
    assert_eq!(loc_ch.file, "physical/power/power.yaml");
    assert_eq!(
        loc_ch.span,
        SourceSpan {
            start_line: 8,
            end_line: 14
        }
    );

    let loc_alloc = project
        .entity_location("alloc-perception")
        .expect("allocation location");
    assert_eq!(loc_alloc.file, "allocations/adas.yaml");
    assert_eq!(loc_alloc.kind, EntityKind::FunctionAllocation);
    assert_eq!(loc_alloc.layer, EntityLayer::Allocation);
    assert_eq!(
        loc_alloc.span,
        SourceSpan {
            start_line: 2,
            end_line: 6
        }
    );

    let loc_route = project
        .entity_location("route-objects")
        .expect("route location");
    assert_eq!(loc_route.file, "allocations/adas.yaml");
    assert_eq!(
        loc_route.span,
        SourceSpan {
            start_line: 8,
            end_line: 12
        }
    );

    // Every entity in entity_locations() map (12 entities total)
    let all_locations = project.entity_locations();
    assert_eq!(all_locations.len(), 12);

    // PagesModelBundle also exposes source_span for desktop/IDE consumption
    let bundle = build_pages_bundle(root).expect("build pages bundle");
    let fn_perc = bundle
        .model
        .functions
        .iter()
        .find(|f| f.item.id == "fn-perception")
        .expect("fn-perception in bundle");
    assert_eq!(
        fn_perc.source_span,
        Some(SourceSpan {
            start_line: 4,
            end_line: 13
        })
    );
}

fn run_git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(repo)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn init_git_repo(repo: &Path) {
    run_git(repo, &["init", "-q"]);
    run_git(repo, &["config", "user.email", "test@arction.dev"]);
    run_git(repo, &["config", "user.name", "Arction Test"]);
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-q", "-m", "initial baseline"]);
}

#[test]
fn decoupled_layout_persistence_writes_deterministic_yaml_and_merges_in_load_and_build_pages() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        concat!(
            "teams:\n",
            "  - id: team-platform\n",
            "    name: Platform Team\n",
            "domains:\n",
            "  - id: domain-platform\n",
            "    name: Platform\n",
            "    default_owner: team-platform\n",
        ),
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        concat!(
            "# Hardware nodes\n",
            "nodes:\n",
            "  - id: node-zcu\n",
            "    name: Zone Controller\n",
            "    kind: ecu\n",
            "    domain: domain-platform\n",
            "  - id: node-ccu\n",
            "    name: Central Compute\n",
            "    kind: ecu\n",
            "    domain: domain-platform\n",
        ),
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        concat!(
            "networks:\n",
            "  - id: net-eth\n",
            "    name: Ethernet Backbone\n",
            "    technology: ethernet\n",
            "    max_bandwidth_mbps: 1000.0\n",
            "    domain: domain-platform\n",
        ),
    );
    init_git_repo(root);

    // 1. Write initial layout with unsorted insertion order; on disk keys must be deterministically sorted
    let mut initial_nodes = BTreeMap::new();
    initial_nodes.insert(
        "node-zcu".to_string(),
        NodeLayout {
            x: 520.0,
            y: 260.0,
            width: None,
            height: None,
        },
    );
    initial_nodes.insert(
        "net-eth".to_string(),
        NodeLayout {
            x: 180.0,
            y: 120.0,
            width: Some(320.0),
            height: Some(64.0),
        },
    );

    let layout_path = write_view_layout(
        root,
        &ViewLayout {
            view: "communication".to_string(),
            nodes: initial_nodes,
        },
    )
    .expect("write view layout");
    assert_eq!(
        layout_path,
        root.join(".arction/views/communication.layout.yaml")
    );

    let raw_layout = fs::read_to_string(&layout_path).expect("read written layout");
    let net_pos = raw_layout.find("net-eth:").expect("net-eth key");
    let zcu_pos = raw_layout.find("node-zcu:").expect("node-zcu key");
    assert!(
        net_pos < zcu_pos,
        "expected deterministic alphabetical key sorting in layout YAML:\n{raw_layout}"
    );
    assert!(
        !raw_layout.contains("width: null") && !raw_layout.contains("height: null"),
        "omitted optional width/height should not serialize as null:\n{raw_layout}"
    );

    // 2. Upsert node-ccu and move node-zcu without clobbering net-eth
    let mut updates = BTreeMap::new();
    updates.insert(
        "node-ccu".to_string(),
        NodeLayout {
            x: 400.0,
            y: 80.0,
            width: Some(260.0),
            height: Some(110.0),
        },
    );
    updates.insert(
        "node-zcu".to_string(),
        NodeLayout {
            x: 640.0,
            y: 280.0,
            width: None,
            height: None,
        },
    );
    let updated = upsert_view_node_layouts(root, "communication", updates)
        .expect("upsert view node layouts");
    assert_eq!(updated.nodes.len(), 3);
    assert_eq!(updated.nodes["net-eth"].x, 180.0);
    assert_eq!(updated.nodes["node-ccu"].x, 400.0);
    assert_eq!(updated.nodes["node-zcu"].x, 640.0);

    // Deterministic order on disk: net-eth < node-ccu < node-zcu
    let raw_after_upsert = fs::read_to_string(&layout_path).expect("read updated layout");
    let p_net = raw_after_upsert.find("net-eth:").unwrap();
    let p_ccu = raw_after_upsert.find("node-ccu:").unwrap();
    let p_zcu = raw_after_upsert.find("node-zcu:").unwrap();
    assert!(p_net < p_ccu && p_ccu < p_zcu, "{raw_after_upsert}");

    // 3. Semantic YAML files remain completely untouched in Git
    let semantic_diff = run_git(root, &["diff", "--", "arction.yaml", "teams.yaml", "physical/"]);
    assert!(
        semantic_diff.trim().is_empty(),
        "layout edits must never touch semantic YAML:\n{semantic_diff}"
    );

    // 4. Both load_project and build_pages_bundle merge the layout overrides cleanly
    let loaded = load_project(root);
    assert!(loaded.problems.is_empty(), "{:?}", loaded.problems);
    let project = loaded.project.expect("loaded project");
    assert_eq!(
        project.entity_layout("communication", "node-ccu"),
        Some(&NodeLayout {
            x: 400.0,
            y: 80.0,
            width: Some(260.0),
            height: Some(110.0),
        })
    );
    assert_eq!(project.layouts["communication"], updated);

    let bundle = build_pages_bundle(root).expect("build pages bundle");
    assert_eq!(bundle.layouts["communication"], updated);
    assert_eq!(load_view_layouts(root).expect("load_view_layouts"), bundle.layouts);
    assert_eq!(
        load_view_layout(root, "communication").expect("load single view"),
        Some(updated)
    );

    // 5. Remove one node override and verify remaining nodes stay intact
    let after_remove = remove_view_node_layouts(root, "communication", &["net-eth".to_string()])
        .expect("remove node layout")
        .expect("layout still exists");
    assert!(!after_remove.nodes.contains_key("net-eth"));
    assert_eq!(after_remove.nodes.len(), 2);

    // 6. Reset layout removes the file cleanly
    assert!(reset_view_layout(root, "communication").expect("reset layout"));
    assert!(!layout_path.exists());
    assert!(!reset_view_layout(root, "communication").expect("second reset is no-op"));
    assert_eq!(load_view_layout(root, "communication").unwrap(), None);

    // 7. Validation guards reject path traversal and invalid coordinates
    assert!(matches!(
        write_view_layout(
            root,
            &ViewLayout {
                view: "../escape".to_string(),
                nodes: BTreeMap::new(),
            },
        ),
        Err(LayoutError::InvalidViewName { .. })
    ));
    let mut bad_nodes = BTreeMap::new();
    bad_nodes.insert(
        "node-ccu".to_string(),
        NodeLayout {
            x: f64::NAN,
            y: 10.0,
            width: None,
            height: None,
        },
    );
    assert!(matches!(
        upsert_view_node_layouts(root, "communication", bad_nodes),
        Err(LayoutError::InvalidCoordinates { .. })
    ));
    let mut bad_dim = BTreeMap::new();
    bad_dim.insert(
        "node-ccu".to_string(),
        NodeLayout {
            x: 10.0,
            y: 10.0,
            width: Some(-5.0),
            height: None,
        },
    );
    assert!(matches!(
        upsert_view_node_layouts(root, "communication", bad_dim),
        Err(LayoutError::InvalidCoordinates { .. })
    ));
}

fn count_diff_hunks(diff: &str) -> usize {
    diff.lines().filter(|l| l.starts_with("@@ ")).count()
}

fn create_commented_git_project() -> TempDir {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        concat!(
            "# Project root manifest\n",
            "schema_version: 1\n",
            "project:\n",
            "  id: commented-zonal\n",
            "  name: Commented Zonal Project\n",
        ),
    );
    write_file(
        root,
        "teams.yaml",
        concat!(
            "# Governance\n",
            "teams:\n",
            "  - id: team-adas\n",
            "    name: ADAS Team\n",
            "    github_team: \"@org/adas\"\n",
            "  - id: team-platform\n",
            "    name: Platform Team\n",
            "    github_team: \"@org/platform\"\n",
            "domains:\n",
            "  - id: domain-adas\n",
            "    name: ADAS\n",
            "    default_owner: team-adas\n",
            "  - id: domain-platform\n",
            "    name: Platform\n",
            "    default_owner: team-platform\n",
        ),
    );
    write_file(
        root,
        "logical/adas.yaml",
        concat!(
            "# ============================================\n",
            "# ADAS Logical Contracts — keep key order!\n",
            "# ============================================\n",
            "functions:\n",
            "  # Perception runs on ADAS SoC\n",
            "  - id: fn-perception\n",
            "    domain: domain-adas # intentionally before name\n",
            "    name: Vision Perception\n",
            "    # Agreed compute envelope\n",
            "    compute_demand:\n",
            "      cpu_cores: 4.0 # 4 Cortex-A78AE cores\n",
            "      ram_mb: 4096.0\n",
            "      npu_tops: 50.0 # v1 neural net\n",
            "    description: Runs multi-task perception.\n",
            "\n",
            "  # Sensor acquisition on front radar\n",
            "  - name: Radar Acquisition # key on dash line before id\n",
            "    id: fn-radar\n",
            "    domain: domain-adas\n",
            "\n",
            "# Cross-team interfaces\n",
            "interfaces:\n",
            "  # Periodic CAN-FD radar tracks\n",
            "  - id: if-radar-tracks\n",
            "    name: Front Radar Tracks\n",
            "    kind: signal\n",
            "    domain: domain-adas\n",
            "    producer: fn-radar\n",
            "    consumers:\n",
            "      - fn-perception # main consumer\n",
            "    payload_bytes: 64 # 64B CAN-FD\n",
            "    rate_hz: 1000.0   # 1 kHz periodic\n",
            "    overhead_factor: 1.35\n",
        ),
    );
    write_file(
        root,
        "physical/nodes/hardware.yaml",
        concat!(
            "# Hardware compute and sensors\n",
            "nodes:\n",
            "  # Central Compute Unit\n",
            "  - id: node-ccu\n",
            "    name: Central Compute Unit\n",
            "    kind: ecu\n",
            "    domain: domain-platform\n",
            "    voltage_v: 12.0\n",
            "    # Power profile across modes\n",
            "    power_draw:\n",
            "      sleep:\n",
            "        current_a: 0.02 # dark current\n",
            "      normal:\n",
            "        power_w: 60.0 # nominal cruise\n",
            "      peak:\n",
            "        power_w: 100.0\n",
            "    partitions:\n",
            "      # ADAS SoC island\n",
            "      - id: part-adas\n",
            "        name: ADAS SoC\n",
            "        compute_capacity:\n",
            "          cpu_cores: 8.0\n",
            "          ram_mb: 8192.0\n",
            "          npu_tops: 100.0 # peak TOPS\n",
            "      # Safety MCU island\n",
            "      - id: part-safety\n",
            "        name: Safety MCU\n",
            "        compute_capacity:\n",
            "          cpu_cores: 4.0\n",
            "          ram_mb: 512.0\n",
            "\n",
            "  - id: node-radar\n",
            "    name: Front Radar\n",
            "    kind: sensor\n",
            "    domain: domain-adas\n",
            "    voltage_v: 12.0\n",
            "    power_draw:\n",
            "      sleep:\n",
            "        current_a: 0.005\n",
            "      normal:\n",
            "        power_w: 8.0\n",
            "      peak:\n",
            "        power_w: 12.0\n",
        ),
    );
    write_file(
        root,
        "physical/networks/net.yaml",
        concat!(
            "# Zonal CAN-FD bus\n",
            "networks:\n",
            "  - id: net-canfd\n",
            "    name: Front CAN-FD\n",
            "    technology: can_fd\n",
            "    max_bandwidth_mbps: 5.0 # 5 Mbps data phase\n",
            "    domain: domain-platform\n",
            "\n",
            "links:\n",
            "  - id: link-radar-can\n",
            "    name: Radar CAN Drop\n",
            "    from_node: node-radar\n",
            "    network: net-canfd\n",
            "    max_bandwidth_mbps: 5.0\n",
            "    domain: domain-adas\n",
            "  - id: link-ccu-can\n",
            "    name: CCU CAN Drop\n",
            "    from_node: node-ccu\n",
            "    network: net-canfd\n",
            "    max_bandwidth_mbps: 5.0\n",
            "    domain: domain-platform\n",
        ),
    );
    write_file(
        root,
        "physical/power/power.yaml",
        concat!(
            "# 12V supply\n",
            "power_rails:\n",
            "  - id: rail-12v\n",
            "    name: 12V Main Rail\n",
            "    voltage_v: 12.0\n",
            "    max_current_a: 40.0\n",
            "    domain: domain-platform\n",
            "\n",
            "power_channels:\n",
            "  - id: ch-ccu\n",
            "    name: CCU eFuse\n",
            "    source: rail-12v\n",
            "    targets:\n",
            "      - node-ccu\n",
            "    max_current_a: 15.0\n",
            "    domain: domain-platform\n",
            "  - id: ch-radar\n",
            "    name: Radar eFuse\n",
            "    source: rail-12v\n",
            "    targets:\n",
            "      - node-radar\n",
            "    max_current_a: 5.0\n",
            "    domain: domain-adas\n",
        ),
    );
    write_file(
        root,
        "allocations/adas.yaml",
        concat!(
            "# ADAS function allocations\n",
            "function_allocations:\n",
            "  # Perception on ADAS SoC\n",
            "  - id: alloc-perception\n",
            "    function: fn-perception\n",
            "    node: node-ccu\n",
            "    partition: part-adas # target partition\n",
            "    domain: domain-adas\n",
            "  - id: alloc-radar\n",
            "    function: fn-radar\n",
            "    node: node-radar\n",
            "    domain: domain-adas\n",
        ),
    );

    init_git_repo(root);
    dir
}

#[test]
fn single_field_patch_preserves_comments_key_order_produces_single_hunk_diff_and_revalidates() {
    let dir = create_commented_git_project();
    let root = dir.path();

    // Baseline check passes cleanly
    let before = check_project(root);
    assert_eq!(before.status, CheckStatus::Ok, "{:?}", before.problems);
    let before_bw = before.budgets.network.networks["net-canfd"].avg_mbps;

    // 1. Patch a single field (`rate_hz`) with an inline comment on `if-radar-tracks`
    let outcome = patch_entity(
        root,
        "if-radar-tracks",
        &[FieldPatch::set(["rate_hz"], 4000.0).expect("build patch")],
    )
    .expect("patch rate_hz");
    assert_eq!(outcome.file, "logical/adas.yaml");
    assert_eq!(outcome.entity_id, "if-radar-tracks");
    assert_eq!(outcome.kind, EntityKind::Interface);

    let diff = run_git(root, &["diff", "-U0", "--", "logical/adas.yaml"]);
    assert_eq!(
        count_diff_hunks(&diff),
        1,
        "single-field patch must produce a single-hunk git diff:\n{diff}"
    );
    assert!(
        diff.contains("-    rate_hz: 1000.0   # 1 kHz periodic\n"),
        "unexpected removed line:\n{diff}"
    );
    assert!(
        diff.contains("+    rate_hz: 4000.0   # 1 kHz periodic\n"),
        "expected inline comment and spacing preserved:\n{diff}"
    );

    // Every other comment, blank line, and custom key order stays intact
    let updated_raw = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    assert!(updated_raw.contains("# ADAS Logical Contracts — keep key order!"));
    assert!(updated_raw.contains("domain: domain-adas # intentionally before name"));
    assert!(updated_raw.contains("cpu_cores: 4.0 # 4 Cortex-A78AE cores"));
    assert!(updated_raw.contains("- fn-perception # main consumer"));

    // Re-validation reflects the 4x higher network load
    let after = check_project(root);
    let after_bw = after.budgets.network.networks["net-canfd"].avg_mbps;
    assert!((after_bw - before_bw * 4.0).abs() < 1e-6);

    // 2. Patch a key living on the `- ` sequence dash line (`fn-radar.name`)
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "bump radar rate"]);
    patch_entity(
        root,
        "fn-radar",
        &[FieldPatch::set(["name"], "Front Radar Acquisition v2").expect("build patch")],
    )
    .expect("patch dash-line key");
    let dash_diff = run_git(root, &["diff", "-U0", "--", "logical/adas.yaml"]);
    assert_eq!(count_diff_hunks(&dash_diff), 1, "{dash_diff}");
    assert!(
        dash_diff.contains("+  - name: Front Radar Acquisition v2 # key on dash line before id\n"),
        "{dash_diff}"
    );

    // 3. Patching visual coordinate fields (`x`, `y`, `width`, `height`) MUST be rejected
    let before_bytes = fs::read(root.join("logical/adas.yaml")).unwrap();
    for forbidden in ["x", "y", "width", "height"] {
        let err = patch_entity(
            root,
            "fn-perception",
            &[FieldPatch::set([forbidden], 100.0).expect("build patch")],
        )
        .expect_err("visual coordinate field must be rejected");
        assert!(
            matches!(err, MutationError::ForbiddenVisualCoordinateField { .. }),
            "expected ForbiddenVisualCoordinateField for '{forbidden}', got: {err:?}"
        );
    }
    assert_eq!(
        fs::read(root.join("logical/adas.yaml")).unwrap(),
        before_bytes,
        "rejected patch must not alter file on disk"
    );
}

#[test]
fn typed_update_entity_performs_minimal_nested_diff_across_logical_physical_and_allocations() {
    let dir = create_commented_git_project();
    let root = dir.path();

    // 1. Update a single nested compute_demand field via full typed LogicalFunction
    let loaded = load_project(root).project.expect("load project");
    let mut fn_perc = loaded
        .functions
        .iter()
        .find(|f| f.item.id == "fn-perception")
        .unwrap()
        .item
        .clone();
    fn_perc.compute_demand.as_mut().unwrap().npu_tops = Some(85.0);

    update_entity(root, &EntityRecord::LogicalFunction(fn_perc)).expect("update LogicalFunction");
    let fn_diff = run_git(root, &["diff", "-U0", "--", "logical/adas.yaml"]);
    assert_eq!(
        count_diff_hunks(&fn_diff),
        1,
        "updating one nested field via EntityRecord must produce 1 hunk:\n{fn_diff}"
    );
    assert!(
        fn_diff.contains("+      npu_tops: 85.0 # v1 neural net\n"),
        "{fn_diff}"
    );

    // Re-validation immediately flags the >80% compute warning on part-adas (85/100 = 85%)
    let check_after_fn = check_project(root);
    assert_eq!(check_after_fn.status, CheckStatus::Warning);
    assert!(check_after_fn.problems.iter().any(|d| {
        d.code == "compute_partition_budget_warning" && d.entity_id.as_deref() == Some("part-adas")
    }));

    // 2. Update a single nested field inside Node (power_draw.normal.power_w AND partitions[0].compute_capacity.npu_tops)
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "update perception npu"]);

    let loaded2 = load_project(root).project.expect("reload");
    let mut ccu = loaded2
        .nodes
        .iter()
        .find(|n| n.item.id == "node-ccu")
        .unwrap()
        .item
        .clone();
    ccu.power_draw.get_mut("normal").unwrap().power_w = Some(72.0);
    update_entity(root, &EntityRecord::Node(ccu.clone())).expect("update Node power_draw");

    let node_diff = run_git(root, &["diff", "-U0", "--", "physical/nodes/hardware.yaml"]);
    assert_eq!(
        count_diff_hunks(&node_diff),
        1,
        "updating nested power_draw field must produce 1 hunk:\n{node_diff}"
    );
    assert!(
        node_diff.contains("+        power_w: 72.0 # nominal cruise\n"),
        "{node_diff}"
    );
    let raw_hw = fs::read_to_string(root.join("physical/nodes/hardware.yaml")).unwrap();
    assert!(raw_hw.contains("# ADAS SoC island"));
    assert!(raw_hw.contains("# Safety MCU island"));
    assert!(raw_hw.contains("current_a: 0.02 # dark current"));

    // Updating a single nested partition capacity also produces 1 hunk without disturbing sibling partitions
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "update ccu normal power"]);
    ccu.partitions[0].compute_capacity.as_mut().unwrap().npu_tops = Some(120.0);
    update_entity(root, &EntityRecord::Node(ccu)).expect("update Node partition capacity");
    let part_diff = run_git(root, &["diff", "-U0", "--", "physical/nodes/hardware.yaml"]);
    assert_eq!(
        count_diff_hunks(&part_diff),
        1,
        "updating single partition field must produce 1 hunk:\n{part_diff}"
    );
    assert!(
        part_diff.contains("+          npu_tops: 120.0 # peak TOPS\n"),
        "{part_diff}"
    );
    // 85 / 120 = 70.83% -> warning resolved!
    let check_after_cap = check_project(root);
    assert_eq!(
        check_after_cap.status,
        CheckStatus::Ok,
        "{:?}",
        check_after_cap.problems
    );

    // 3. Update an Allocation field (`alloc-perception.partition`) and remove an optional field (`description`)
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "raise adas npu capacity"]);
    patch_entity(
        root,
        "alloc-perception",
        &[FieldPatch::set(["partition"], "part-safety").expect("build patch")],
    )
    .expect("patch allocation partition");
    let alloc_diff = run_git(root, &["diff", "-U0", "--", "allocations/adas.yaml"]);
    assert_eq!(count_diff_hunks(&alloc_diff), 1, "{alloc_diff}");
    assert!(
        alloc_diff.contains("+    partition: part-safety # target partition\n"),
        "{alloc_diff}"
    );
    // Re-validation immediately catches RAM overflow on part-safety (4096 / 512 = 800%)
    let check_after_alloc = check_project(root);
    assert_eq!(check_after_alloc.status, CheckStatus::Error);
    assert!(check_after_alloc.problems.iter().any(|d| {
        d.code == "compute_partition_budget_exceeded"
            && d.entity_id.as_deref() == Some("part-safety")
    }));
}

#[test]
fn create_and_delete_entities_across_layers_preserve_comments_minimal_diff_and_layout_separation() {
    let dir = create_commented_git_project();
    let root = dir.path();

    // Seed a decoupled layout file to assert semantic mutations never touch .arction/views/*.layout.yaml
    let mut layout_nodes = BTreeMap::new();
    layout_nodes.insert(
        "node-ccu".to_string(),
        NodeLayout {
            x: 320.0,
            y: 140.0,
            width: Some(240.0),
            height: Some(100.0),
        },
    );
    let layout_path = write_view_layout(
        root,
        &ViewLayout {
            view: "communication".to_string(),
            nodes: layout_nodes,
        },
    )
    .expect("write baseline layout");
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "add baseline layout"]);
    let baseline_layout_bytes = fs::read(&layout_path).unwrap();

    // 1. Create a LogicalFunction appended to existing commented `functions:` section
    let new_fn = LogicalFunction {
        id: "fn-aeb".to_string(),
        name: "AEB Supervisor".to_string(),
        domain: Some("domain-adas".to_string()),
        owner: None,
        compute_demand: Some(ComputeResources {
            cpu_cores: Some(1.0),
            ram_mb: Some(128.0),
            flash_mb: None,
            npu_tops: None,
        }),
        description: Some("Monitors collision risk.".to_string()),
    };
    let created_fn = create_entity(
        root,
        "logical/adas.yaml",
        &EntityRecord::LogicalFunction(new_fn),
    )
    .expect("create fn-aeb");
    assert_eq!(created_fn.file, "logical/adas.yaml");
    assert_eq!(created_fn.entity_id, "fn-aeb");
    assert!(created_fn.span.is_some());

    let fn_create_diff = run_git(root, &["diff", "-U0", "--", "logical/adas.yaml"]);
    assert_eq!(
        count_diff_hunks(&fn_create_diff),
        1,
        "creating entity in existing section must be a single hunk:\n{fn_create_diff}"
    );
    assert!(
        !fn_create_diff.lines().any(|l| l.starts_with('-') && !l.starts_with("---")),
        "appending new entity must not modify or delete existing lines:\n{fn_create_diff}"
    );

    let adas_raw = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    assert!(adas_raw.contains("# ADAS Logical Contracts — keep key order!"));
    assert!(adas_raw.contains("# Cross-team interfaces"));
    assert!(adas_raw.contains("rate_hz: 1000.0   # 1 kHz periodic"));
    for forbidden in ["\n    x:", "\n    y:", "\n    width:", "\n    height:"] {
        assert!(!adas_raw.contains(forbidden), "semantic YAML must not contain visual coords");
    }

    // 2. Create a new FunctionAllocation in existing `function_allocations:` + first `InterfaceRoute` in missing section
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "add fn-aeb"]);

    create_entity(
        root,
        "allocations/adas.yaml",
        &EntityRecord::FunctionAllocation(FunctionAllocation {
            id: "alloc-aeb".to_string(),
            function: "fn-aeb".to_string(),
            node: "node-ccu".to_string(),
            partition: Some("part-safety".to_string()),
            domain: Some("domain-adas".to_string()),
            owner: None,
        }),
    )
    .expect("create alloc-aeb");

    let alloc_create_diff = run_git(root, &["diff", "-U0", "--", "allocations/adas.yaml"]);
    assert_eq!(count_diff_hunks(&alloc_create_diff), 1, "{alloc_create_diff}");

    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "add alloc-aeb"]);

    create_entity(
        root,
        "allocations/adas.yaml",
        &EntityRecord::InterfaceRoute(InterfaceRoute {
            frer: None,
            redundant_paths: vec![], shared_points: vec![],
            id: "route-radar-tracks".to_string(),
            interface: "if-radar-tracks".to_string(),
            path: vec![
                "link-radar-can".to_string(),
                "net-canfd".to_string(),
                "link-ccu-can".to_string(),
            ],
            domain: Some("domain-adas".to_string()),
            owner: None,
        }),
    )
    .expect("create route-radar-tracks in missing section");

    let route_diff = run_git(root, &["diff", "-U0", "--", "allocations/adas.yaml"]);
    assert_eq!(count_diff_hunks(&route_diff), 1, "{route_diff}");
    let alloc_raw = fs::read_to_string(root.join("allocations/adas.yaml")).unwrap();
    assert!(alloc_raw.contains("# ADAS function allocations"));
    assert!(alloc_raw.contains("partition: part-adas # target partition"));

    // 3. Create a brand-new Physical Node file and a Link in existing networks file
    create_entity(
        root,
        "physical/nodes/zonal.yaml",
        &EntityRecord::Node(Node {
            id: "node-zcu-front".to_string(),
            name: "Front ZCU".to_string(),
            kind: NodeKind::Ecu,
            parent_node: None,
            domain: Some("domain-platform".to_string()),
            owner: None,
            voltage_v: Some(12.0),
            power_draw: BTreeMap::new(),
            compute_capacity: None,
            partitions: Vec::new(),
            ports: Vec::new(),
            diagnostics: None,
            description: None,
        }),
    )
    .expect("create new node file");

    create_entity(
        root,
        "physical/networks/net.yaml",
        &EntityRecord::Link(Link {
            ethernet: None,
            id: "link-zcu-can".to_string(),
            name: "ZCU CAN Drop".to_string(),
            from_node: "node-zcu-front".to_string(),
            from_port: None,
            to_node: None,
            to_port: None,
            network: Some("net-canfd".to_string()),
            max_bandwidth_mbps: Some(5.0),
            domain: Some("domain-platform".to_string()),
            owner: None,
            description: None,
        }),
    )
    .expect("create link-zcu-can");

    // Re-validation parity across check_project and build_pages_bundle
    let check_after_creates = check_project(root);
    assert_eq!(
        check_after_creates.status,
        CheckStatus::Ok,
        "expected valid project after creates: {:?}",
        check_after_creates.problems
    );
    assert_eq!(check_after_creates.summary.entities.functions, 3);
    assert_eq!(check_after_creates.summary.entities.nodes, 3);
    assert_eq!(check_after_creates.summary.entities.links, 3);
    assert_eq!(check_after_creates.summary.entities.function_allocations, 3);
    assert_eq!(check_after_creates.summary.entities.interface_routes, 1);

    let bundle_after_creates = build_pages_bundle(root).expect("build_pages after creates");
    assert_eq!(bundle_after_creates.status, check_after_creates.status);
    assert_eq!(
        bundle_after_creates.summary.entities.functions,
        check_after_creates.summary.entities.functions
    );

    // 4. Guards: duplicate ID, path traversal, `.arction/` target, layer mismatch
    assert!(matches!(
        create_entity(
            root,
            "logical/adas.yaml",
            &EntityRecord::LogicalFunction(LogicalFunction {
                id: "fn-aeb".to_string(),
                name: "Duplicate".to_string(),
                domain: Some("domain-adas".to_string()),
                owner: None,
                compute_demand: None,
                description: None,
            })
        ),
        Err(MutationError::DuplicateEntityId { .. })
    ));
    assert!(matches!(
        create_entity(
            root,
            "../outside.yaml",
            &EntityRecord::LogicalFunction(LogicalFunction {
                id: "fn-bad-path".to_string(),
                name: "Bad Path".to_string(),
                domain: Some("domain-adas".to_string()),
                owner: None,
                compute_demand: None,
                description: None,
            })
        ),
        Err(MutationError::InvalidTargetPath { .. })
    ));
    assert!(matches!(
        create_entity(
            root,
            "physical/nodes/wrong.yaml",
            &EntityRecord::LogicalFunction(LogicalFunction {
                id: "fn-wrong-layer".to_string(),
                name: "Wrong Layer".to_string(),
                domain: Some("domain-adas".to_string()),
                owner: None,
                compute_demand: None,
                description: None,
            })
        ),
        Err(MutationError::LayerMismatch { .. })
    ));

    // 5. Delete an entity from a multi-item section (`alloc-aeb`) and the ONLY entity from a section (`if-radar-tracks` + `route-radar-tracks`)
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "checkpoint before deletes"]);

    let del_route = delete_entity(root, "route-radar-tracks").expect("delete only route");
    assert_eq!(del_route.file, "allocations/adas.yaml");
    let del_route_diff = run_git(root, &["diff", "-U0", "--", "allocations/adas.yaml"]);
    assert_eq!(count_diff_hunks(&del_route_diff), 1, "{del_route_diff}");

    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "delete route"]);

    let del_iface = delete_entity(root, "if-radar-tracks").expect("delete only interface");
    assert_eq!(del_iface.file, "logical/adas.yaml");
    assert_eq!(del_iface.kind, EntityKind::Interface);

    let del_iface_diff = run_git(root, &["diff", "--", "logical/adas.yaml"]);
    assert_eq!(
        count_diff_hunks(&del_iface_diff),
        1,
        "deleting only item in section must be a single hunk in unified diff:\n{del_iface_diff}"
    );
    let adas_after_del = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    assert!(adas_after_del.contains("interfaces: []"));
    assert!(adas_after_del.contains("# ADAS Logical Contracts — keep key order!"));
    assert!(adas_after_del.contains("# Cross-team interfaces"));
    assert!(adas_after_del.contains("  # Periodic CAN-FD radar tracks"));

    // Deleting into an empty `interfaces: []` can later accept a newly created Interface cleanly!
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "delete interface"]);
    create_entity(
        root,
        "logical/adas.yaml",
        &EntityRecord::Interface(Interface {
            tsn_stream: None,
            data_elements: Vec::new(),
            max_latency_ms: None,
            vlan_id: None,
            priority: None,
            id: "if-aeb-brake".to_string(),
            name: "AEB Brake Command".to_string(),
            kind: InterfaceKind::Signal,
            producer: Some("fn-aeb".to_string()),
            consumers: vec!["fn-perception".to_string()],
            domain: Some("domain-adas".to_string()),
            owner: None,
            payload_bytes: Some(16),
            rate_hz: Some(100.0),
            overhead_factor: Some(1.35),
            bandwidth_mbps: None,
            avg_mbps: None,
            peak_mbps: None,
            description: None,
        }),
    )
    .expect("create interface inside empty `interfaces: []` section");
    let recreated_diff = run_git(root, &["diff", "-U0", "--", "logical/adas.yaml"]);
    assert_eq!(count_diff_hunks(&recreated_diff), 1, "{recreated_diff}");
    assert!(recreated_diff.contains("-interfaces: []\n+interfaces:\n+  - id: if-aeb-brake\n"));

    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "recreate interface"]);
    delete_entity(root, "if-aeb-brake").expect("delete recreated interface");

    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "remove recreated interface"]);
    let del_alloc = delete_entity(root, "alloc-aeb").expect("delete alloc-aeb");
    assert_eq!(del_alloc.file, "allocations/adas.yaml");
    let del_alloc_diff = run_git(root, &["diff", "-U0", "--", "allocations/adas.yaml"]);
    assert_eq!(count_diff_hunks(&del_alloc_diff), 1, "{del_alloc_diff}");
    let del_fn = delete_entity(root, "fn-aeb").expect("delete fn-aeb");
    assert_eq!(del_fn.file, "logical/adas.yaml");
    let del_fn_diff = run_git(root, &["diff", "-U0", "--", "logical/adas.yaml"]);
    assert_eq!(count_diff_hunks(&del_fn_diff), 1, "{del_fn_diff}");

    assert!(matches!(
        delete_entity(root, "nonexistent-id"),
        Err(MutationError::EntityNotFound { .. })
    ));

    // Layout file remained 100% untouched across all semantic creates and deletes!
    assert_eq!(fs::read(&layout_path).unwrap(), baseline_layout_bytes);

    // Final re-validation & build-pages parity
    let final_check = check_project(root);
    assert_eq!(
        final_check.status,
        CheckStatus::Ok,
        "unexpected final problems: {:?}",
        final_check.problems
    );
    let final_bundle = build_pages_bundle(root).expect("final build_pages");
    assert_eq!(final_bundle.status, final_check.status);
    assert_eq!(final_bundle.summary.entities.interfaces, 0);
    assert_eq!(final_bundle.summary.entities.functions, 2);
    assert_eq!(final_bundle.layouts["communication"].nodes["node-ccu"].x, 320.0);
}

#[test]
fn crlf_preservation_optional_field_removal_noop_update_power_mutation_and_yml_layout_reuse() {
    let dir = create_commented_git_project();
    let root = dir.path();

    // 1. Convert physical/power/power.yaml to CRLF and commit
    let power_path = root.join("physical/power/power.yaml");
    let power_lf = fs::read_to_string(&power_path).unwrap();
    let power_crlf = power_lf.replace('\n', "\r\n");
    fs::write(&power_path, &power_crlf).unwrap();
    // Seed a `.layout.yml` (short extension) to ensure upsert reuses it without duplicate conflict
    write_file(
        root,
        ".arction/views/power.layout.yml",
        "view: power\nnodes:\n  rail-12v:\n    x: 50.0\n    y: 40.0\n",
    );
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "crlf power and yml layout"]);

    // 2. Patch PowerChannel max_current_a on CRLF file -> preserves CRLF and yields 1-hunk diff
    patch_entity(
        root,
        "ch-ccu",
        &[FieldPatch::set(["max_current_a"], 10.0).expect("build patch")],
    )
    .expect("patch power channel");
    let after_power = fs::read_to_string(&power_path).unwrap();
    assert!(
        after_power.contains("\r\n") && !after_power.replace("\r\n", "").contains('\n'),
        "CRLF line endings must be preserved across mutations"
    );
    let power_diff = run_git(root, &["diff", "-U0", "--", "physical/power/power.yaml"]);
    assert_eq!(count_diff_hunks(&power_diff), 1, "{power_diff}");

    // Verify diff_revisions sees the exact semantic PowerChannel modification + power budget delta
    let diff_report = diff_revisions(root, "HEAD", ".").expect("diff_revisions");
    assert_eq!(diff_report.entities.len(), 1);
    assert_eq!(diff_report.entities[0].id, "ch-ccu");
    assert_eq!(diff_report.entities[0].kind, EntityKind::PowerChannel);

    // 3. No-op typed update_entity leaves disk untouched (0 diff)
    run_git(root, &["add", "."]);
    run_git(root, &["commit", "-q", "-m", "lower ch-ccu limit"]);
    let loaded = load_project(root).project.expect("load project");
    let fn_perc = loaded
        .functions
        .iter()
        .find(|f| f.item.id == "fn-perception")
        .unwrap()
        .item
        .clone();
    update_entity(root, &EntityRecord::LogicalFunction(fn_perc)).expect("noop update");
    assert!(
        run_git(root, &["diff", "--", "logical/adas.yaml"])
            .trim()
            .is_empty(),
        "no-op update_entity must not rewrite file"
    );

    // 4. Remove an optional field (`description`) and a nested field (`compute_demand.npu_tops`),
    // plus remove an optional field that sits on the `- ` dash line (`owner` added first or `name` patched)
    patch_entity(
        root,
        "fn-perception",
        &[
            FieldPatch::remove(["description"]),
            FieldPatch::remove(["compute_demand", "npu_tops"]),
        ],
    )
    .expect("remove optional and nested fields");
    let adas_after_rm = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    assert!(!adas_after_rm.contains("Runs multi-task perception."));
    assert!(!adas_after_rm.contains("npu_tops:"));
    assert!(adas_after_rm.contains("cpu_cores: 4.0 # 4 Cortex-A78AE cores"));
    assert!(adas_after_rm.contains("# Agreed compute envelope"));

    // 5. Upserting into an existing `.layout.yml` updates it cleanly without creating `.layout.yaml`
    let mut power_updates = BTreeMap::new();
    power_updates.insert(
        "ch-ccu".to_string(),
        NodeLayout {
            x: 200.0,
            y: 150.0,
            width: None,
            height: None,
        },
    );
    upsert_view_node_layouts(root, "power", power_updates).expect("upsert power.layout.yml");
    assert!(!root.join(".arction/views/power.layout.yaml").exists());
    assert!(root.join(".arction/views/power.layout.yml").exists());
    let layouts = load_view_layouts(root).expect("reload layouts without duplicate conflict");
    assert_eq!(layouts["power"].nodes.len(), 2);
    assert_eq!(layouts["power"].nodes["ch-ccu"].x, 200.0);
}

#[test]
fn plain_scalars_with_apostrophes_quotes_and_brackets_preserve_spans_comments_and_siblings() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        concat!(
            "teams:\n",
            "  - id: team-cockpit\n",
            "    name: Cockpit Team\n",
            "    github_team: \"@org/cockpit\"\n",
            "domains:\n",
            "  - id: domain-cockpit\n",
            "    name: Cockpit\n",
            "    default_owner: team-cockpit\n",
        ),
    );
    write_file(
        root,
        "logical/cockpit.yaml",
        concat!(
            "functions:\n",                                                  // 1
            "  - id: fn-cluster\n",                                          // 2
            "    name: Driver's Display # cockpit note\n",                   // 3
            "    description: 12\" HUD panel Range [0..100) {active}\n",     // 4
            "    domain: domain-cockpit\n",                                  // 5
            "  - id: fn-audio\n",                                            // 6
            "    name: Audio Manager\n",                                     // 7
            "    domain: domain-cockpit\n",                                  // 8
            "interfaces:\n",                                                 // 9
            "  - id: if-chime\n",                                            // 10
            "    name: Driver's Chime\n",                                    // 11
            "    kind: signal\n",                                            // 12
            "    domain: domain-cockpit\n",                                  // 13
            "    producer: fn-cluster\n",                                    // 14
            "    consumers:\n",                                              // 15
            "      - fn-audio\n",                                            // 16
            "    payload_bytes: 8\n",                                        // 17
            "    rate_hz: 10.0\n",                                           // 18
        ),
    );
    init_git_repo(root);

    let project = load_project(root).project.expect("load project");
    assert_eq!(
        project.entity_location("fn-cluster").expect("fn-cluster").span,
        SourceSpan {
            start_line: 2,
            end_line: 5
        }
    );
    assert_eq!(
        project.entity_location("fn-audio").expect("fn-audio").span,
        SourceSpan {
            start_line: 6,
            end_line: 8
        }
    );
    assert_eq!(
        project.entity_location("if-chime").expect("if-chime").span,
        SourceSpan {
            start_line: 10,
            end_line: 18
        }
    );

    // Patching `name` on `fn-cluster` must preserve `# cockpit note`, `description`, `fn-audio`, and `if-chime`
    patch_entity(
        root,
        "fn-cluster",
        &[FieldPatch::set(["name"], "Driver's 3D Cluster").expect("build patch")],
    )
    .expect("patch fn-cluster");

    let content = fs::read_to_string(root.join("logical/cockpit.yaml")).unwrap();
    assert!(
        content.contains("name: Driver's 3D Cluster # cockpit note\n"),
        "inline comment after apostrophe must be preserved:\n{content}"
    );
    assert!(content.contains("description: 12\" HUD panel Range [0..100) {active}\n"));
    assert!(content.contains("- id: fn-audio\n"));
    assert!(content.contains("- id: if-chime\n"));

    let diff = run_git(root, &["diff", "-U0", "--", "logical/cockpit.yaml"]);
    assert_eq!(count_diff_hunks(&diff), 1, "{diff}");

    // Patching sibling entity `fn-audio` must also succeed cleanly
    patch_entity(
        root,
        "fn-audio",
        &[FieldPatch::set(["name"], "Cabin Audio Manager").expect("build patch")],
    )
    .expect("patch fn-audio");
    let reloaded = load_project(root).project.expect("reload");
    assert_eq!(reloaded.functions.len(), 2);
    assert_eq!(reloaded.interfaces.len(), 1);
    assert_eq!(
        reloaded
            .functions
            .iter()
            .find(|f| f.item.id == "fn-audio")
            .unwrap()
            .item
            .name,
        "Cabin Audio Manager"
    );
}

#[test]
fn flow_style_sequences_and_mapping_items_mutate_without_data_loss() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        concat!(
            "teams:\n",
            "  - id: team-adas\n",
            "    name: ADAS\n",
            "    github_team: \"@org/adas\"\n",
            "domains:\n",
            "  - id: domain-adas\n",
            "    name: ADAS\n",
            "    default_owner: team-adas\n",
        ),
    );
    // Single-line flow sequence containing apostrophe in plain scalar
    write_file(
        root,
        "logical/flow_single.yaml",
        "functions: [{ id: fn-a, name: Driver's A, domain: domain-adas }, { id: fn-b, name: B, domain: domain-adas }] # flow header\n",
    );
    // Multi-line flow sequence with single item
    write_file(
        root,
        "logical/flow_multi.yaml",
        "functions: [\n  { id: fn-only, name: Only, domain: domain-adas }\n]\n",
    );
    // Block sequence with flow-style mapping item
    write_file(
        root,
        "logical/flow_item.yaml",
        "functions:\n  - { id: fn-inline, name: Inline Flow, domain: domain-adas }\n  - id: fn-block\n    name: Block Sibling\n    domain: domain-adas\n",
    );
    // Node with flow-style nested `partitions` sequence
    write_file(
        root,
        "physical/nodes/flow_node.yaml",
        concat!(
            "nodes:\n",
            "  - id: node-flow\n",
            "    name: Flow Node\n",
            "    kind: ecu\n",
            "    domain: domain-adas\n",
            "    partitions: [{ id: part-a, name: Part A, compute_capacity: { cpu_cores: 4.0 } }]\n",
        ),
    );

    // 1. Delete one item from a single-line flow sequence -> sibling `fn-b` MUST survive
    delete_entity(root, "fn-a").expect("delete fn-a from flow sequence");
    let after_single = fs::read_to_string(root.join("logical/flow_single.yaml")).unwrap();
    assert!(after_single.contains("# flow header"), "{after_single}");
    let reloaded = load_project(root).project.expect("reload after single-line flow delete");
    assert!(
        reloaded.functions.iter().any(|f| f.item.id == "fn-b"),
        "sibling fn-b must not be lost:\n{after_single}"
    );
    assert!(!reloaded.functions.iter().any(|f| f.item.id == "fn-a"));

    // 2. Delete sole item from multi-line flow sequence -> clean `functions: []`, no dangling `]`
    delete_entity(root, "fn-only").expect("delete fn-only from multi-line flow sequence");
    let after_multi = fs::read_to_string(root.join("logical/flow_multi.yaml")).unwrap();
    assert_eq!(after_multi, "functions: []\n");

    // 3. Create entity into empty multi-line flow sequence `functions: [\n]`
    write_file(root, "logical/flow_multi.yaml", "functions: [\n]\n");
    create_entity(
        root,
        "logical/flow_multi.yaml",
        &EntityRecord::LogicalFunction(LogicalFunction {
            id: "fn-added".to_string(),
            name: "Added".to_string(),
            domain: Some("domain-adas".to_string()),
            owner: None,
            description: None,
            compute_demand: Default::default(),
        }),
    )
    .expect("create in empty multi-line flow sequence");
    let after_add_empty = fs::read_to_string(root.join("logical/flow_multi.yaml")).unwrap();
    assert!(!after_add_empty.contains(']'), "{after_add_empty}");

    // 4. Create entity into non-empty single-line flow sequence
    write_file(
        root,
        "logical/flow_multi.yaml",
        "functions: [{ id: fn-added, name: Added, domain: domain-adas }]\n",
    );
    create_entity(
        root,
        "logical/flow_multi.yaml",
        &EntityRecord::LogicalFunction(LogicalFunction {
            id: "fn-second".to_string(),
            name: "Second".to_string(),
            domain: Some("domain-adas".to_string()),
            owner: None,
            description: None,
            compute_demand: Default::default(),
        }),
    )
    .expect("create in non-empty flow sequence");
    let reloaded2 = load_project(root).project.expect("reload after create in flow");
    assert!(reloaded2.functions.iter().any(|f| f.item.id == "fn-added"));
    assert!(reloaded2.functions.iter().any(|f| f.item.id == "fn-second"));

    // 5. Patch a flow-style mapping item inside a block sequence without losing sibling
    patch_entity(
        root,
        "fn-inline",
        &[FieldPatch::set(["name"], "Updated Inline Flow").expect("build patch")],
    )
    .expect("patch flow mapping item");
    let reloaded3 = load_project(root).project.expect("reload after flow item patch");
    assert_eq!(
        reloaded3
            .functions
            .iter()
            .find(|f| f.item.id == "fn-inline")
            .unwrap()
            .item
            .name,
        "Updated Inline Flow"
    );
    assert!(reloaded3.functions.iter().any(|f| f.item.id == "fn-block"));

    // 6. Update nested partition inside a flow-style `partitions: [...]` field via `update_entity`
    let mut node = reloaded3
        .nodes
        .iter()
        .find(|n| n.item.id == "node-flow")
        .unwrap()
        .item
        .clone();
    node.partitions[0]
        .compute_capacity
        .as_mut()
        .unwrap()
        .cpu_cores = Some(8.0);
    update_entity(root, &EntityRecord::Node(node)).expect("update flow-style partitions");
    let reloaded4 = load_project(root).project.expect("reload after flow partitions update");
    let updated_node = reloaded4
        .nodes
        .iter()
        .find(|n| n.item.id == "node-flow")
        .unwrap();
    assert_eq!(
        updated_node.item.partitions[0]
            .compute_capacity
            .as_ref()
            .unwrap()
            .cpu_cores,
        Some(8.0)
    );
}

#[test]
fn multiline_strings_with_inline_comments_leading_spaces_trailing_newlines_and_special_scalars_roundtrip()
{
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - id: team-adas\n    name: ADAS\n    github_team: \"@org/adas\"\ndomains:\n  - id: domain-adas\n    name: ADAS\n    default_owner: team-adas\n",
    );
    write_file(
        root,
        "logical/adas.yaml",
        concat!(
            "functions:\n",
            "  - id: fn-a\n",
            "    name: Function A\n",
            "    domain: domain-adas\n",
            "    description: Short note # keep this comment\n",
        ),
    );

    // 1. Replace commented scalar with multiline string -> `|- # keep this comment`
    let multi_no_trail = "Line 1\nLine 2";
    patch_entity(
        root,
        "fn-a",
        &[FieldPatch::set(["description"], multi_no_trail).expect("build patch")],
    )
    .expect("patch multiline with comment");
    let raw1 = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    assert!(
        raw1.contains("description: |- # keep this comment\n"),
        "block scalar indicator must precede inline comment:\n{raw1}"
    );
    let p1 = load_project(root).project.expect("reload 1");
    assert_eq!(
        p1.functions[0].item.description.as_deref(),
        Some(multi_no_trail)
    );

    // 2. Multiple trailing newlines preserved (`|+`)
    let multi_keep = "Line 1\nLine 2\n\n";
    patch_entity(
        root,
        "fn-a",
        &[FieldPatch::set(["description"], multi_keep).expect("build patch")],
    )
    .expect("patch multiline keep");
    let p2 = load_project(root).project.expect("reload 2");
    assert_eq!(
        p2.functions[0].item.description.as_deref(),
        Some(multi_keep)
    );

    // 3. Leading spaces on first line round-trip losslessly
    let leading_space = "  indented first\nnormal second";
    patch_entity(
        root,
        "fn-a",
        &[FieldPatch::set(["description"], leading_space).expect("build patch")],
    )
    .expect("patch leading space multiline");
    let p3 = load_project(root).project.expect("reload 3");
    assert_eq!(
        p3.functions[0].item.description.as_deref(),
        Some(leading_space)
    );

    // 4. CRLF inside string value round-trips losslessly
    let crlf_val = "Win1\r\nWin2";
    patch_entity(
        root,
        "fn-a",
        &[FieldPatch::set(["description"], crlf_val).expect("build patch")],
    )
    .expect("patch crlf string");
    let p4 = load_project(root).project.expect("reload 4");
    assert_eq!(p4.functions[0].item.description.as_deref(), Some(crlf_val));

    // 5. Special scalar quoting (`:\t`, uppercase radix `0X1F`, Unicode line separator `\u{2028}`)
    for tricky in ["a:\tb", "0X1F", "0O77", "0B101", "line1\u{2028}line2"] {
        patch_entity(
            root,
            "fn-a",
            &[FieldPatch::set(["description"], tricky).expect("build patch")],
        )
        .expect("patch tricky scalar");
        let p = load_project(root).project.expect("reload tricky scalar");
        assert_eq!(
            p.functions[0].item.description.as_deref(),
            Some(tricky),
            "failed roundtrip for {tricky:?}"
        );
    }
}

#[test]
fn decoupled_layout_validates_view_names_on_load_and_handles_custom_stem_without_duplicate() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - id: team-adas\n    name: ADAS\n    github_team: \"@org/adas\"\ndomains:\n  - id: domain-adas\n    name: ADAS\n    default_owner: team-adas\n",
    );

    // 1. Invalid `view:` inside layout file must be rejected on load and build_pages_bundle
    write_file(
        root,
        ".arction/views/bad.layout.yaml",
        "view: \"../evil\"\nnodes:\n  node-ccu:\n    x: 10\n    y: 20\n",
    );
    assert!(matches!(
        load_view_layouts(root),
        Err(LayoutError::InvalidViewName { .. })
    ));
    assert!(build_pages_bundle(root).is_err());
    fs::remove_file(root.join(".arction/views/bad.layout.yaml")).unwrap();

    // 2. Custom stem (`custom.layout.yaml`) declaring `view: communication`
    write_file(
        root,
        ".arction/views/custom.layout.yaml",
        "view: communication\nnodes:\n  node-ccu:\n    x: 100\n    y: 200\n",
    );

    // Upsert must update `custom.layout.yaml` in place without creating `communication.layout.yaml`
    let mut updates = BTreeMap::new();
    updates.insert(
        "node-radar".to_string(),
        NodeLayout {
            x: 300.0,
            y: 400.0,
            width: None,
            height: None,
        },
    );
    upsert_view_node_layouts(root, "communication", updates).expect("upsert custom-stem layout");
    assert!(
        !root.join(".arction/views/communication.layout.yaml").exists(),
        "must not create duplicate communication.layout.yaml"
    );
    assert!(root.join(".arction/views/custom.layout.yaml").exists());

    let layouts = load_view_layouts(root).expect("load without DuplicateView");
    assert_eq!(layouts["communication"].nodes.len(), 2);
    let bundle = build_pages_bundle(root).expect("build_pages_bundle succeeds");
    assert_eq!(bundle.layouts["communication"].nodes.len(), 2);

    // Remove a node updates in place without duplicating
    remove_view_node_layouts(root, "communication", &["node-radar".to_string()])
        .expect("remove node from custom-stem layout");
    assert!(!root.join(".arction/views/communication.layout.yaml").exists());
    assert_eq!(
        load_view_layout(root, "communication")
            .expect("reload")
            .unwrap()
            .nodes
            .len(),
        1
    );

    // Reset removes `custom.layout.yaml` cleanly
    assert!(reset_view_layout(root, "communication").expect("reset custom-stem layout"));
    assert!(!root.join(".arction/views/custom.layout.yaml").exists());
    assert!(load_view_layout(root, "communication")
        .expect("load after reset")
        .is_none());
}

#[test]
fn utf8_bom_doc_end_marker_non_recursive_glob_and_empty_id_edge_cases() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    // Non-recursive manifest glob `logical/*.yaml`
    write_file(
        root,
        "arction.yaml",
        "schema_version: 1\npaths:\n  logical: \"logical/*.yaml\"\n",
    );
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - id: team-adas\n    name: ADAS\n    github_team: \"@org/adas\"\ndomains:\n  - id: domain-adas\n    name: ADAS\n    default_owner: team-adas\n",
    );
    // File with leading UTF-8 BOM and trailing `...` document end marker
    write_file(
        root,
        "logical/adas.yaml",
        "\u{FEFF}# BOM header comment\nfunctions:\n  - id: fn-bom\n    name: BOM Function\n    domain: domain-adas\n...\n",
    );

    // 1. BOM file loads with exact span and patches cleanly while keeping BOM + comment
    let project = load_project(root).project.expect("load BOM project");
    assert_eq!(
        project.entity_location("fn-bom").expect("fn-bom span").span,
        SourceSpan {
            start_line: 3,
            end_line: 5
        }
    );
    patch_entity(
        root,
        "fn-bom",
        &[FieldPatch::set(["name"], "BOM Updated").expect("build patch")],
    )
    .expect("patch BOM entity");
    let after_bom = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    assert!(after_bom.starts_with("\u{FEFF}# BOM header comment\n"));
    assert!(after_bom.contains("name: BOM Updated\n"));

    // 2. Adding a new section inserts before trailing `...` marker
    create_entity(
        root,
        "logical/adas.yaml",
        &EntityRecord::Interface(Interface {
            tsn_stream: None,
            data_elements: Vec::new(),
            max_latency_ms: None,
            vlan_id: None,
            priority: None,
            id: "if-after-bom".to_string(),
            name: "After BOM".to_string(),
            kind: InterfaceKind::Signal,
            domain: Some("domain-adas".to_string()),
            owner: None,
            producer: Some("fn-bom".to_string()),
            consumers: vec!["fn-bom".to_string()],
            description: None,
            payload_bytes: Some(8),
            rate_hz: Some(10.0),
            bandwidth_mbps: None,
            avg_mbps: None,
            peak_mbps: None,
            overhead_factor: None,
        }),
    )
    .expect("create interface before doc-end marker");
    let after_iface = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    let iface_pos = after_iface.find("interfaces:").expect("interfaces section");
    let end_pos = after_iface.find("\n...\n").expect("trailing doc end");
    assert!(iface_pos < end_pos, "new section must precede `...`:\n{after_iface}");

    // 3. Non-recursive glob `logical/*.yaml` must reject `logical/sub/nested.yaml`
    let nested_err = create_entity(
        root,
        "logical/sub/nested.yaml",
        &EntityRecord::LogicalFunction(LogicalFunction {
            id: "fn-nested".to_string(),
            name: "Nested".to_string(),
            domain: Some("domain-adas".to_string()),
            owner: None,
            description: None,
            compute_demand: Default::default(),
        }),
    )
    .expect_err("non-recursive glob must reject nested subdirectory");
    assert!(matches!(nested_err, MutationError::LayerMismatch { .. }));

    // 4. `patch_entity` must reject renaming `id` to empty/whitespace
    let empty_id_err = patch_entity(
        root,
        "fn-bom",
        &[FieldPatch::set(["id"], "   ").expect("build patch")],
    )
    .expect_err("empty id rename must fail");
    assert!(matches!(empty_id_err, MutationError::InvalidPatch { .. }));
}

#[test]
fn update_entity_preserves_sibling_sequence_comments_and_removes_empty_mappings() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - id: team-adas\n    name: ADAS\n    github_team: \"@org/adas\"\ndomains:\n  - id: domain-adas\n    name: ADAS\n    default_owner: team-adas\n",
    );
    write_file(
        root,
        "logical/adas.yaml",
        concat!(
            "functions:\n",
            "  - id: fn-a\n",
            "    name: A\n",
            "    domain: domain-adas\n",
            "  - id: fn-b\n",
            "    name: B\n",
            "    domain: domain-adas\n",
            "  - id: fn-c\n",
            "    name: C\n",
            "    domain: domain-adas\n",
            "interfaces:\n",
            "  - id: if-sig\n",
            "    name: Sig\n",
            "    kind: signal\n",
            "    domain: domain-adas\n",
            "    producer: fn-a\n",
            "    consumers:\n",
            "      - fn-b # primary consumer\n",
            "      - fn-c # secondary consumer\n",
            "    payload_bytes: 8\n",
            "    rate_hz: 10.0\n",
        ),
    );
    write_file(
        root,
        "physical/nodes/ccu.yaml",
        concat!(
            "nodes:\n",
            "  - id: node-ccu\n",
            "    name: CCU\n",
            "    kind: ecu\n",
            "    domain: domain-adas\n",
            "    power_draw:\n",
            "      sleep: {}\n",
            "      normal:\n",
            "        power_w: 20.0 # nominal\n",
            "    partitions:\n",
            "      - id: part-a\n",
            "        name: Part A # keep part-a comment\n",
            "        compute_capacity:\n",
            "          cpu_cores: 4.0\n",
            "      - id: part-b\n",
            "        name: Part B # keep part-b comment\n",
            "        compute_capacity:\n",
            "          cpu_cores: 2.0\n",
        ),
    );

    // 1. Append partition `part-c` and remove empty `power_draw.sleep: {}` via `update_entity`
    let project = load_project(root).project.expect("load project");
    let mut node = project.nodes[0].item.clone();
    node.power_draw.remove("sleep");
    node.partitions.push(arction_core::model::ComputePartition {
        id: "part-c".to_string(),
        name: "Part C".to_string(),
        description: None,
        compute_capacity: Some(ComputeResources {
            cpu_cores: Some(2.0),
            ram_mb: None,
            flash_mb: None,
            npu_tops: None,
        }),
    });
    update_entity(root, &EntityRecord::Node(node)).expect("update node with appended partition");

    let node_yaml = fs::read_to_string(root.join("physical/nodes/ccu.yaml")).unwrap();
    assert!(
        node_yaml.contains("name: Part A # keep part-a comment\n"),
        "sibling comment on part-a must survive partition append:\n{node_yaml}"
    );
    assert!(
        node_yaml.contains("name: Part B # keep part-b comment\n"),
        "sibling comment on part-b must survive partition append:\n{node_yaml}"
    );
    assert!(node_yaml.contains("- id: part-c\n"), "{node_yaml}");
    assert!(
        !node_yaml.contains("sleep:"),
        "explicitly removed empty mapping `sleep: {{}}` must be deleted:\n{node_yaml}"
    );
    assert!(node_yaml.contains("power_w: 20.0 # nominal\n"));

    // 2. Delete `part-b` via `update_entity` -> `part-a` comment survives
    let project2 = load_project(root).project.expect("reload 2");
    let mut node2 = project2.nodes[0].item.clone();
    node2.partitions.retain(|p| p.id != "part-b");
    update_entity(root, &EntityRecord::Node(node2)).expect("delete part-b");
    let node_yaml2 = fs::read_to_string(root.join("physical/nodes/ccu.yaml")).unwrap();
    assert!(node_yaml2.contains("name: Part A # keep part-a comment\n"));
    assert!(!node_yaml2.contains("part-b"));
    assert!(node_yaml2.contains("- id: part-c\n"));

    // 3. Remove `fn-c` from `consumers` via `update_entity` -> `# primary consumer` survives
    let mut iface = project2.interfaces[0].item.clone();
    iface.consumers.retain(|c| c != "fn-c");
    update_entity(root, &EntityRecord::Interface(iface)).expect("remove consumer");
    let iface_yaml = fs::read_to_string(root.join("logical/adas.yaml")).unwrap();
    assert!(
        iface_yaml.contains("- fn-b # primary consumer\n"),
        "sibling consumer comment must survive removal:\n{iface_yaml}"
    );
    assert!(!iface_yaml.contains("- fn-c"));
}

#[test]
fn load_view_layout_files_discovers_yml_and_custom_stem_paths_and_validates_before_write() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - id: team-adas\n    name: ADAS\n    github_team: \"@org/adas\"\ndomains:\n  - id: domain-adas\n    name: ADAS\n    default_owner: team-adas\n",
    );
    write_file(
        root,
        ".arction/views/power.layout.yml",
        "nodes:\n  rail-12v:\n    x: 10\n    y: 20\n",
    );
    write_file(
        root,
        ".arction/views/custom-topo.layout.yaml",
        "view: communication\nnodes:\n  node-ccu:\n    x: 50\n    y: 60\n",
    );

    let discovered = arction_core::load_view_layout_files(root).expect("discover layout files");
    assert_eq!(
        discovered.get("power").map(String::as_str),
        Some(".arction/views/power.layout.yml")
    );
    assert_eq!(
        discovered.get("communication").map(String::as_str),
        Some(".arction/views/custom-topo.layout.yaml")
    );

    // Validating an in-place edit to custom-topo.layout.yaml passes (does not conflict with itself)
    let ok = arction_core::layout::validate_view_layout_content(
        root,
        ".arction/views/custom-topo.layout.yaml",
        "view: communication\nnodes:\n  node-ccu:\n    x: 75\n    y: 90\n",
    );
    assert!(ok.is_ok(), "in-place edit should validate: {ok:?}");

    // Validating a layout file that duplicates another file's view fails before writing
    let dup = arction_core::layout::validate_view_layout_content(
        root,
        ".arction/views/other.layout.yaml",
        "view: communication\nnodes:\n  node-ccu:\n    x: 1\n    y: 2\n",
    );
    assert!(matches!(dup, Err(LayoutError::DuplicateView { .. })));

    // Validating invalid coordinates or unknown fields fails before writing
    let bad_coord = arction_core::layout::validate_view_layout_content(
        root,
        ".arction/views/power.layout.yml",
        "view: power\nnodes:\n  rail-12v:\n    x: 10\n    y: 20\n    width: -5\n",
    );
    assert!(matches!(bad_coord, Err(LayoutError::InvalidCoordinates { .. })));
}

#[test]
fn mutations_and_layout_writes_replace_files_atomically_and_leave_no_temp_files() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        "teams:\n  - id: team-adas\n    name: ADAS\n    github_team: \"@org/adas\"\ndomains:\n  - id: domain-adas\n    name: ADAS\n    default_owner: team-adas\n",
    );
    write_file(
        root,
        "physical/nodes/ccu.yaml",
        concat!(
            "nodes:\n",
            "  - id: node-ccu\n",
            "    name: Central Compute\n",
            "    kind: ecu\n",
            "    domain: domain-adas\n",
            "    # Power draw section\n",
            "    power_draw: # draw inline\n",
            "      normal: # normal inline\n",
            "        # keep leading comment\n",
            "        power_w: 60.0\n",
            "    description: Untouched trailing field\n",
        ),
    );
    write_file(
        root,
        ".arction/views/communication.layout.yaml",
        "view: communication\nnodes:\n  node-ccu:\n    x: 10\n    y: 20\n",
    );

    let ccu_path = root.join("physical/nodes/ccu.yaml");
    let layout_path = root.join(".arction/views/communication.layout.yaml");

    #[cfg(unix)]
    let (ccu_ino_before, layout_ino_before) = {
        use std::os::unix::fs::MetadataExt;
        (
            fs::metadata(&ccu_path).unwrap().ino(),
            fs::metadata(&layout_path).unwrap().ino(),
        )
    };

    // Switch single-mode power_w -> current_a using set-before-remove: preserves parent keys, order, comments
    patch_entity(
        root,
        "node-ccu",
        &[
            FieldPatch::set(["power_draw", "normal", "current_a"], 5.0).unwrap(),
            FieldPatch::remove(["power_draw", "normal", "power_w"]),
        ],
    )
    .expect("patch power_w -> current_a");

    let after_ccu = fs::read_to_string(&ccu_path).unwrap();
    assert_eq!(
        after_ccu,
        concat!(
            "nodes:\n",
            "  - id: node-ccu\n",
            "    name: Central Compute\n",
            "    kind: ecu\n",
            "    domain: domain-adas\n",
            "    # Power draw section\n",
            "    power_draw: # draw inline\n",
            "      normal: # normal inline\n",
            "        # keep leading comment\n",
            "        current_a: 5.0\n",
            "    description: Untouched trailing field\n",
        )
    );

    let mut updates = BTreeMap::new();
    updates.insert(
        "node-ccu".to_string(),
        NodeLayout {
            x: 120.0,
            y: 240.0,
            width: None,
            height: None,
        },
    );
    upsert_view_node_layouts(root, "communication", updates).expect("upsert layout");

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_ne!(
            fs::metadata(&ccu_path).unwrap().ino(),
            ccu_ino_before,
            "patch_entity must atomically replace file via temp file + rename"
        );
        assert_ne!(
            fs::metadata(&layout_path).unwrap().ino(),
            layout_ino_before,
            "write_view_layout must atomically replace file via temp file + rename"
        );
    }

    // No stray .tmp files left in either directory
    for dir_path in [root.join("physical/nodes"), root.join(".arction/views")] {
        for entry in fs::read_dir(&dir_path).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().to_string();
            assert!(!name.ends_with(".tmp"), "stray temp file left behind: {name}");
        }
    }
}

#[test]
fn link_allowed_vlans_empty_list_preserves_deny_all_semantics_distinct_from_omission() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        concat!(
            "teams:\n",
            "  - id: team-net\n",
            "    name: Network\n",
            "    github_team: \"@org/net\"\n",
            "domains:\n",
            "  - id: domain-net\n",
            "    name: Network\n",
            "    default_owner: team-net\n",
        ),
    );
    write_file(
        root,
        "logical/net.yaml",
        concat!(
            "functions:\n",
            "  - id: fn-a\n",
            "    name: A\n",
            "    domain: domain-net\n",
            "  - id: fn-b\n",
            "    name: B\n",
            "    domain: domain-net\n",
            "interfaces:\n",
            "  - id: if-v10\n",
            "    name: VLAN 10 Flow\n",
            "    kind: signal\n",
            "    domain: domain-net\n",
            "    producer: fn-a\n",
            "    consumers: [fn-b]\n",
            "    vlan_id: 10\n",
            "    payload_bytes: 8\n",
            "    rate_hz: 10\n",
        ),
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        concat!(
            "nodes:\n",
            "  - id: node-a\n",
            "    name: Node A\n",
            "    kind: ecu\n",
            "    domain: domain-net\n",
            "  - id: node-b\n",
            "    name: Node B\n",
            "    kind: ecu\n",
            "    domain: domain-net\n",
        ),
    );
    write_file(
        root,
        "physical/networks/nets.yaml",
        concat!(
            "networks:\n",
            "  - id: net-eth\n",
            "    name: Ethernet\n",
            "    technology: ethernet\n",
            "    topology: switched\n",
            "    max_bandwidth_mbps: 1000\n",
            "    domain: domain-net\n",
            "    ethernet:\n",
            "      vlans:\n",
            "        - id: 10\n",
            "          name: Control\n",
            "links:\n",
            "  - id: link-ab\n",
            "    name: A to B\n",
            "    from_node: node-a\n",
            "    to_node: node-b\n",
            "    network: net-eth\n",
            "    max_bandwidth_mbps: 1000\n",
            "    domain: domain-net\n",
            "    ethernet:\n",
            "      allowed_vlans: [10] # keep comment\n",
            "      queues:\n",
            "        - id: 3\n",
            "          name: ctrl\n",
        ),
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        concat!(
            "function_allocations:\n",
            "  - id: alloc-a\n",
            "    function: fn-a\n",
            "    node: node-a\n",
            "    domain: domain-net\n",
            "  - id: alloc-b\n",
            "    function: fn-b\n",
            "    node: node-b\n",
            "    domain: domain-net\n",
        ),
    );

    let baseline_check = check_project(root);
    assert_eq!(
        baseline_check.status,
        CheckStatus::Ok,
        "baseline problems: {:?}",
        baseline_check.problems
    );

    // 1. Clearing allowed_vlans to [] while keeping queues must write `allowed_vlans: []`
    //    (deny all VLANs), NOT remove the field (unrestricted).
    patch_entity(
        root,
        "link-ab",
        &[FieldPatch::set(
            ["ethernet"],
            serde_json::json!({
                "allowed_vlans": [],
                "queues": [{ "id": 3, "name": "ctrl" }]
            }),
        )
        .unwrap()],
    )
    .expect("patch allowed_vlans to empty list");

    let raw = fs::read_to_string(root.join("physical/networks/nets.yaml")).unwrap();
    assert!(
        raw.contains("allowed_vlans: []"),
        "expected explicit empty list in YAML:\n{raw}"
    );
    let reloaded = load_project(root).project.expect("reload project");
    assert_eq!(
        reloaded.links[0]
            .item
            .ethernet
            .as_ref()
            .and_then(|e| e.allowed_vlans.as_ref()),
        Some(&vec![]),
        "reloaded allowed_vlans must be Some([])"
    );
    let check_denied = check_project(root);
    assert!(
        check_denied
            .problems
            .iter()
            .any(|p| p.code == "vlan_unreachable" || p.code == "undeclared_vlan"),
        "empty allowed_vlans must deny VLAN 10, got: {:?}",
        check_denied.problems
    );

    // 2. Omitting allowed_vlans removes the field and restores unrestricted semantics.
    patch_entity(
        root,
        "link-ab",
        &[FieldPatch::set(
            ["ethernet"],
            serde_json::json!({
                "queues": [{ "id": 3, "name": "ctrl" }]
            }),
        )
        .unwrap()],
    )
    .expect("patch ethernet removing allowed_vlans");

    let raw_unrestricted = fs::read_to_string(root.join("physical/networks/nets.yaml")).unwrap();
    assert!(
        !raw_unrestricted.contains("allowed_vlans"),
        "omitting allowed_vlans should remove the key:\n{raw_unrestricted}"
    );
    let reloaded_unrestricted = load_project(root).project.expect("reload project");
    assert_eq!(
        reloaded_unrestricted.links[0]
            .item
            .ethernet
            .as_ref()
            .and_then(|e| e.allowed_vlans.as_ref()),
        None
    );
    let baseline_check = check_project(root);
    assert_eq!(
        baseline_check.status,
        CheckStatus::Ok,
        "baseline problems: {:?}",
        baseline_check.problems
    );

    // 3. Adding allowed_vlans: [] to an existing ethernet block (where it was previously omitted)
    //    must write `allowed_vlans: []` and deny VLAN 10 again.
    patch_entity(
        root,
        "link-ab",
        &[FieldPatch::set(
            ["ethernet"],
            serde_json::json!({
                "allowed_vlans": [],
                "queues": [{ "id": 3, "name": "ctrl" }]
            }),
        )
        .unwrap()],
    )
    .expect("add empty allowed_vlans");
    let raw_re_added = fs::read_to_string(root.join("physical/networks/nets.yaml")).unwrap();
    assert!(
        raw_re_added.contains("allowed_vlans: []"),
        "adding empty allowed_vlans must persist:\n{raw_re_added}"
    );
    let reloaded_re_added = load_project(root).project.expect("reload");
    assert_eq!(
        reloaded_re_added.links[0]
            .item
            .ethernet
            .as_ref()
            .and_then(|e| e.allowed_vlans.as_ref()),
        Some(&vec![])
    );

    // 4. Creating a new Link with allowed_vlans: Some(vec![]) must also preserve `allowed_vlans: []`.
    let mut denied_link = reloaded_re_added.links[0].item.clone();
    denied_link.id = "link-ab-2".to_string();
    denied_link.name = "A to B Denied".to_string();
    denied_link.ethernet = Some(arction_core::model::LinkEthernet {
        allowed_vlans: Some(vec![]),
        queues: vec![],
    });
    create_entity(
        root,
        "physical/networks/nets.yaml",
        &EntityRecord::Link(denied_link),
    )
    .expect("create link with empty allowed_vlans");
    let reloaded_created = load_project(root).project.expect("reload after create");
    let created = reloaded_created
        .links
        .iter()
        .find(|l| l.item.id == "link-ab-2")
        .expect("find created link");
    assert_eq!(
        created.item.ethernet.as_ref().and_then(|e| e.allowed_vlans.as_ref()),
        Some(&vec![])
    );
}

#[test]
fn patch_flow_entity_keeps_inline_comments_and_siblings() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(root, "arction.yaml", "schema_version: 2\n");
    let file = "logical/functions.yaml";
    let before = "functions: [\n  {id: fn-a, name: Alpha}, # target\n  {id: fn-b, name: Beta} # sibling\n]\n";
    write_file(root, file, before);
    patch_entity(root, "fn-a", &[FieldPatch::set(["name"], "New").unwrap()]).unwrap();
    let after = fs::read_to_string(root.join(file)).unwrap();
    assert_eq!(after, before.replace("Alpha", "New"));
}

#[test]
fn delete_flow_entity_keeps_other_entities_comments() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    write_file(root, "arction.yaml", "schema_version: 2\n");
    let file = "logical/functions.yaml";
    write_file(root, file, "functions: [\n  {id: fn-a, name: Alpha}, # keep\n  {id: fn-b, name: Beta}\n]\n");
    delete_entity(root, "fn-b").unwrap();
    let after = fs::read_to_string(root.join(file)).unwrap();
    assert!(after.contains("{id: fn-a, name: Alpha}, # keep"), "{after}");
}
