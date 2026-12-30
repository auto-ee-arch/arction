use arction_core::model::{
    BudgetConfig, ComputePartition, ComputeResources, Domain, Network, Node, NodeKind,
    PowerBudgetConfig, PowerDraw, PowerRail, Team, ThresholdConfig,
};
use arction_core::{
    check_project, check_schemas_in_dir, init_project, load_project, preview_init_project,
    sync_codeowners, CheckStatus, CompanionFilesConfig, InitProjectError, InitProjectRequest,
    InitTemplate, SchemaCheckOutcome, Severity, SyncCodeownersOutcome,
    DEFAULT_WORKFLOW_RELEASE_TAG,
};
use std::collections::BTreeMap;
use std::fs;
use std::process::Command;
use tempfile::TempDir;

#[test]
fn blank_template_previews_without_writing_and_initializes_clean_project() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("my-vehicle-arch");

    let req = InitProjectRequest {
        target_dir: target.clone(),
        template: InitTemplate::Blank,
        companion_files: CompanionFilesConfig::default(),
        ..InitProjectRequest::default()
    };

    let preview = preview_init_project(&req).expect("preview blank project");
    assert!(
        !target.exists(),
        "preview_init_project must not create target directory on disk"
    );
    assert!(preview.can_create, "blank preview should be creatable");
    assert!(preview.conflicts.is_empty(), "expected no path conflicts");
    assert!(
        preview.problems.is_empty(),
        "expected zero problems, got: {:?}",
        preview.problems
    );

    let expected_files = vec![
        ".arction/schemas/allocations.schema.json",
        ".arction/schemas/arction.schema.json",
        ".arction/schemas/communication.schema.json",
        ".arction/schemas/logical.schema.json",
        ".arction/schemas/networks.schema.json",
        ".arction/schemas/nodes.schema.json",
        ".arction/schemas/power.schema.json",
        ".arction/schemas/teams.schema.json",
        ".github/CODEOWNERS",
        ".vscode/settings.json",
        "allocations/function_allocations.yaml",
        "arction.yaml",
        "communication/communication.yaml",
        "logical/functions.yaml",
        "physical/networks/networks.yaml",
        "physical/nodes/nodes.yaml",
        "physical/power/power_rails.yaml",
        "teams.yaml",
    ];
    assert_eq!(preview.planned_files, expected_files);

    let outcome = init_project(&req).expect("init blank project");
    assert_eq!(outcome.target_dir, target);
    assert_eq!(outcome.created_files, expected_files);
    for rel in &expected_files {
        assert!(
            target.join(rel).is_file(),
            "expected created file '{rel}' to exist"
        );
    }

    let report = check_project(&target);
    assert_eq!(
        report.status,
        CheckStatus::Ok,
        "blank project problems: {:?}",
        report.problems
    );
    assert_eq!(report.summary.errors, 0);
    assert_eq!(report.summary.warnings, 0);
    assert_eq!(report.summary.entities.teams, 1);
    assert_eq!(report.summary.entities.domains, 1);
    assert_eq!(report.summary.entities.nodes, 0);
    assert_eq!(report.summary.entities.networks, 0);
    assert_eq!(report.summary.entities.links, 0);
    assert_eq!(report.summary.entities.power_rails, 0);
    assert_eq!(report.summary.entities.power_channels, 0);
    assert_eq!(report.summary.entities.functions, 0);
    assert_eq!(report.summary.entities.interfaces, 0);
    assert_eq!(report.summary.entities.function_allocations, 0);

    let schema_check =
        check_schemas_in_dir(&target.join(".arction/schemas")).expect("check exported schemas");
    assert_eq!(schema_check, SchemaCheckOutcome::UpToDate { count: 8 });

    let codeowners_check = sync_codeowners(&target, None, true).expect("check CODEOWNERS");
    assert!(matches!(
        codeowners_check,
        SyncCodeownersOutcome::UpToDate { rule_count: 0, .. }
    ));
}

#[test]
fn minimal_template_initializes_connected_four_layer_baseline_with_an_unattached_bus() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("zonal-starter");

    let req = InitProjectRequest {
        target_dir: target.clone(),
        template: InitTemplate::Minimal,
        ..InitProjectRequest::default()
    };

    let preview = preview_init_project(&req).expect("preview minimal project");
    assert!(preview.can_create);
    assert!(preview.conflicts.is_empty());
    assert!(
        preview.problems.len() == 1 && preview.problems[0].code == "unattached_network",
        "expected an unattached Network in minimal preview, got: {:?}",
        preview.problems
    );

    let outcome = init_project(&req).expect("init minimal project");
    assert_eq!(outcome.status, CheckStatus::Warning);
    assert_eq!(outcome.problems, preview.problems);

    let report = check_project(&target);
    assert_eq!(
        report.status,
        CheckStatus::Warning,
        "minimal project problems: {:?}",
        report.problems
    );
    assert_eq!(report.summary.errors, 0);
    assert_eq!(report.summary.warnings, 1);
    assert_eq!(report.summary.entities.nodes, 2);
    assert_eq!(report.summary.entities.networks, 1);
    assert_eq!(report.summary.entities.links, 1);
    assert_eq!(report.summary.entities.power_rails, 1);
    assert_eq!(report.summary.entities.power_channels, 1);
    assert_eq!(report.summary.entities.functions, 2);
    assert_eq!(report.summary.entities.interfaces, 1);
    assert_eq!(report.summary.entities.function_allocations, 2);

    let link_budget = report
        .budgets
        .network
        .links
        .get("link-ccu-zone-front")
        .expect("starter link budget report");
    assert_eq!(link_budget.status, CheckStatus::Ok);
    assert_eq!(link_budget.avg_mbps, 0.0);
    assert_eq!(link_budget.peak_mbps, 0.0);
    assert!(link_budget.interfaces.is_empty());

    let loaded = load_project(&target);
    let project = loaded.project.expect("loaded minimal project");
    assert_eq!(project.manifest.schema_version, 2);
    assert_eq!(project.functions.len(), 2);
    assert!(project
        .functions
        .iter()
        .any(|f| f.item.id == "fn-vehicle-control"));
    assert!(project
        .functions
        .iter()
        .any(|f| f.item.id == "fn-front-zone-io"));
    assert_eq!(project.interfaces.len(), 1);
    let starter_iface = &project.interfaces[0].item;
    assert_eq!(starter_iface.id, "if-vehicle-state");
    assert_eq!(
        starter_iface.producer.as_deref(),
        Some("fn-vehicle-control")
    );
    assert_eq!(
        starter_iface.consumers,
        vec!["fn-front-zone-io".to_string()]
    );
    assert_eq!(project.function_allocations.len(), 2);
    assert!(project
        .function_allocations
        .iter()
        .any(|a| a.item.function == "fn-vehicle-control" && a.item.node == "node-ccu"));
    assert!(project
        .function_allocations
        .iter()
        .any(|a| a.item.function == "fn-front-zone-io" && a.item.node == "node-ccu"));
    assert_eq!(project.networks.len(), 1);
    let starter_net = &project.networks[0].item;
    assert_eq!(starter_net.id, "net-canfd-front");
    assert_eq!(starter_net.technology.as_deref(), Some("can_fd"));
    assert_eq!(starter_net.max_bandwidth_mbps, Some(5.0));

    assert_eq!(project.links.len(), 1);
    let starter_link = &project.links[0].item;
    assert_eq!(starter_link.id, "link-ccu-zone-front");
    assert_eq!(starter_link.from_node, "node-ccu");
    assert_eq!(starter_link.to_node.as_deref(), Some("node-zone-front"));
    assert_eq!(
        starter_link.network, None,
        "direct P2P Ethernet starter link must not attach to a shared bus Network"
    );
    assert_eq!(starter_link.max_bandwidth_mbps, Some(1000.0));

    let schema_check =
        check_schemas_in_dir(&target.join(".arction/schemas")).expect("check exported schemas");
    assert_eq!(schema_check, SchemaCheckOutcome::UpToDate { count: 8 });

    let codeowners_check = sync_codeowners(&target, None, true).expect("check CODEOWNERS");
    assert!(
        matches!(
            codeowners_check,
            SyncCodeownersOutcome::UpToDate { rule_count, .. } if rule_count == 5
        ),
        "expected 5 owned layer files in CODEOWNERS, got: {:?}",
        codeowners_check
    );
}

#[test]
fn custom_metadata_teams_domains_power_modes_budgets_and_blank_physical_entities() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("custom-ev");

    let mut power_mode_thresholds = BTreeMap::new();
    power_mode_thresholds.insert(
        "parked".to_string(),
        ThresholdConfig {
            warning_pct: Some(60.0),
            error_pct: Some(80.0),
        },
    );

    let mut node_draw = BTreeMap::new();
    node_draw.insert(
        "parked".to_string(),
        PowerDraw {
            power_w: Some(0.5),
            current_a: None,
        },
    );
    node_draw.insert(
        "drive".to_string(),
        PowerDraw {
            power_w: Some(30.0),
            current_a: None,
        },
    );

    let req = InitProjectRequest {
        target_dir: target.clone(),
        template: InitTemplate::Blank,
        project_id: Some("ev-platform-2027".to_string()),
        project_name: Some("EV Platform 2027".to_string()),
        description: Some("Next-gen EV zonal baseline".to_string()),
        teams: Some(vec![Team {
            id: "team-adas".to_string(),
            name: "ADAS Engineering".to_string(),
            github_team: Some("@acme/adas".to_string()),
            email: None,
            description: None,
        }]),
        domains: Some(vec![Domain {
            id: "domain-adas".to_string(),
            name: "ADAS".to_string(),
            default_owner: Some("team-adas".to_string()),
            description: None,
        }]),
        power_modes: Some(vec!["parked".to_string(), "drive".to_string()]),
        budgets: Some(BudgetConfig {
            network: ThresholdConfig {
                warning_pct: Some(65.0),
                error_pct: Some(85.0),
            },
            power: PowerBudgetConfig {
                warning_pct: Some(75.0),
                error_pct: Some(90.0),
                modes: power_mode_thresholds,
            },
            compute: ThresholdConfig {
                warning_pct: Some(72.0),
                error_pct: Some(88.0),
            },
            reprogramming: Default::default(),
        }),
        nodes: Some(vec![Node {
            id: "node-adas-ecu".to_string(),
            name: "ADAS ECU".to_string(),
            kind: NodeKind::Ecu,
            parent_node: None,
            domain: Some("domain-adas".to_string()),
            owner: None,
            voltage_v: Some(48.0),
            power_draw: node_draw,
            compute_capacity: Some(ComputeResources {
                cpu_cores: Some(4.0),
                ram_mb: Some(4096.0),
                flash_mb: None,
                npu_tops: Some(32.0),
            }),
            partitions: Vec::new(),
            ports: Vec::new(),
            diagnostics: None,
            description: None,
        }]),
        networks: Some(vec![Network {
            can_fd: None,
            ethernet: None,
            id: "net-adas-eth".to_string(),
            name: "ADAS Ethernet".to_string(),
            technology: Some("ethernet".to_string()),
            topology: None,
            max_bandwidth_mbps: Some(2500.0),
            domain: Some("domain-adas".to_string()),
            owner: None,
            description: None,
        }]),
        power_rails: Some(vec![PowerRail {
            id: "rail-48v".to_string(),
            name: "48V Main Rail".to_string(),
            voltage_v: 48.0,
            max_current_a: Some(50.0),
            max_power_w: Some(2400.0),
            mode_limits: BTreeMap::new(),
            domain: Some("domain-adas".to_string()),
            owner: None,
            description: None,
        }]),
        companion_files: CompanionFilesConfig::default(),
    };

    init_project(&req).expect("init customized blank project");

    let loaded = load_project(&target);
    let project = loaded.project.expect("loaded project");
    let meta = project.manifest.project.expect("project metadata");
    assert_eq!(meta.id, "ev-platform-2027");
    assert_eq!(meta.name, "EV Platform 2027");
    assert_eq!(
        meta.description.as_deref(),
        Some("Next-gen EV zonal baseline")
    );
    assert_eq!(project.manifest.power_modes, vec!["parked", "drive"]);
    assert_eq!(project.manifest.budgets.network_thresholds(), (65.0, 85.0));
    assert_eq!(project.manifest.budgets.power_thresholds(), (75.0, 90.0));
    assert_eq!(
        project.manifest.budgets.power.mode_thresholds("parked"),
        (60.0, 80.0)
    );
    assert_eq!(project.manifest.budgets.compute_thresholds(), (72.0, 88.0));

    let report = check_project(&target);
    assert_eq!(
        report.status,
        CheckStatus::Warning,
        "customized project problems: {:?}",
        report.problems
    );
    assert_eq!(report.summary.entities.teams, 1);
    assert_eq!(report.summary.entities.domains, 1);
    assert_eq!(report.summary.entities.nodes, 1);
    assert_eq!(report.summary.entities.networks, 1);
    assert_eq!(report.summary.entities.power_rails, 1);
    assert_eq!(report.summary.entities.links, 0);
    assert_eq!(report.summary.entities.power_channels, 0);
}

#[test]
fn minimal_template_prunes_and_rebinds_starter_relations_when_physical_entities_change() {
    let parent = TempDir::new().expect("create parent tempdir");

    // Case 1: Replace both starter nodes with one renamed partitioned 48V node and a 48V rail,
    // and delete all networks -> starter Link pruned, PowerChannel rebound to 48V rail + new node,
    // FunctionAllocation rebound to new node + its ComputePartition.
    let target_single_node = parent.path().join("single-partitioned-node");
    let mut custom_draw = BTreeMap::new();
    custom_draw.insert(
        "drive".to_string(),
        PowerDraw {
            power_w: Some(40.0),
            current_a: None,
        },
    );
    let req_single = InitProjectRequest {
        target_dir: target_single_node.clone(),
        template: InitTemplate::Minimal,
        power_modes: Some(vec!["drive".to_string()]),
        nodes: Some(vec![Node {
            id: "node-hpc".to_string(),
            name: "High Performance Computer".to_string(),
            kind: NodeKind::Ecu,
            parent_node: None,
            domain: Some("domain-platform".to_string()),
            owner: None,
            voltage_v: Some(48.0),
            power_draw: custom_draw,
            compute_capacity: None,
            partitions: vec![ComputePartition {
                id: "part-safety".to_string(),
                name: "Safety MCU".to_string(),
                compute_capacity: Some(ComputeResources {
                    cpu_cores: Some(2.0),
                    ram_mb: Some(256.0),
                    flash_mb: Some(512.0),
                    npu_tops: None,
                }),
                description: None,
            }],
            ports: Vec::new(),
            diagnostics: None,
            description: None,
        }]),
        networks: Some(Vec::new()),
        power_rails: Some(vec![PowerRail {
            id: "rail-48v".to_string(),
            name: "48V Rail".to_string(),
            voltage_v: 48.0,
            max_current_a: Some(60.0),
            max_power_w: Some(2880.0),
            mode_limits: BTreeMap::new(),
            domain: Some("domain-platform".to_string()),
            owner: None,
            description: None,
        }]),
        ..InitProjectRequest::default()
    };

    init_project(&req_single).expect("init minimal with single renamed partitioned node");
    let report_single = check_project(&target_single_node);
    assert_eq!(
        report_single.status,
        CheckStatus::Ok,
        "single-node customized minimal problems: {:?}",
        report_single.problems
    );
    assert_eq!(report_single.summary.entities.nodes, 1);
    assert_eq!(report_single.summary.entities.networks, 0);
    assert_eq!(report_single.summary.entities.links, 0);
    assert_eq!(report_single.summary.entities.power_rails, 1);
    assert_eq!(report_single.summary.entities.power_channels, 1);
    assert_eq!(report_single.summary.entities.function_allocations, 1);

    // Case 2: Delete all Nodes and PowerRails from minimal -> starter Link, PowerChannel,
    // FunctionAllocation, LogicalFunction, and Interface are cleanly pruned so only the unattached bus warning remain.
    let target_no_nodes = parent.path().join("minimal-no-nodes");
    let req_no_nodes = InitProjectRequest {
        target_dir: target_no_nodes.clone(),
        template: InitTemplate::Minimal,
        nodes: Some(Vec::new()),
        power_rails: Some(Vec::new()),
        ..InitProjectRequest::default()
    };

    init_project(&req_no_nodes).expect("init minimal with deleted nodes and power rails");
    let report_no_nodes = check_project(&target_no_nodes);
    assert_eq!(
        report_no_nodes.status,
        CheckStatus::Warning,
        "no-nodes minimal problems: {:?}",
        report_no_nodes.problems
    );
    assert_eq!(report_no_nodes.summary.entities.nodes, 0);
    assert_eq!(report_no_nodes.summary.entities.links, 0);
    assert_eq!(report_no_nodes.summary.entities.power_rails, 0);
    assert_eq!(report_no_nodes.summary.entities.power_channels, 0);
    assert_eq!(report_no_nodes.summary.entities.function_allocations, 0);
    assert_eq!(report_no_nodes.summary.entities.functions, 0);
    assert_eq!(report_no_nodes.summary.entities.interfaces, 0);
}

#[test]
fn companion_files_can_toggle_schemas_codeowners_workflows_and_gitignore() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("with-workflows");

    let req = InitProjectRequest {
        target_dir: target.clone(),
        template: InitTemplate::Minimal,
        companion_files: CompanionFilesConfig {
            schemas: false,
            codeowners: false,
            workflows: true,
            gitignore: true,
            workflow_release_tag: None,
        },
        ..InitProjectRequest::default()
    };

    let outcome = init_project(&req).expect("init with workflows and gitignore");
    assert!(!target.join(".arction/schemas").exists());
    assert!(!target.join(".vscode/settings.json").exists());
    assert!(!target.join(".github/CODEOWNERS").exists());
    assert!(target.join(".github/workflows/pr-review.yml").is_file());
    assert!(target.join(".github/workflows/deploy-pages.yml").is_file());
    assert!(target.join(".gitignore").is_file());
    assert!(outcome
        .created_files
        .contains(&".github/workflows/pr-review.yml".to_string()));
    assert!(outcome
        .created_files
        .contains(&".github/workflows/deploy-pages.yml".to_string()));
    assert!(outcome.created_files.contains(&".gitignore".to_string()));

    let pr_review = fs::read_to_string(target.join(".github/workflows/pr-review.yml"))
        .expect("read pr-review.yml");
    let deploy_pages = fs::read_to_string(target.join(".github/workflows/deploy-pages.yml"))
        .expect("read deploy-pages.yml");
    let gitignore = fs::read_to_string(target.join(".gitignore")).expect("read .gitignore");

    let expected_pr_uses = format!(
        "auto-ee-arch/arction/.github/workflows/pr-review.yml@{DEFAULT_WORKFLOW_RELEASE_TAG}"
    );
    let expected_pages_uses = format!(
        "auto-ee-arch/arction/.github/workflows/deploy-pages.yml@{DEFAULT_WORKFLOW_RELEASE_TAG}"
    );
    assert!(
        pr_review.contains(&expected_pr_uses),
        "pr-review.yml should reference release tag {DEFAULT_WORKFLOW_RELEASE_TAG}:\n{pr_review}"
    );
    assert!(pr_review.contains(&format!("version: {DEFAULT_WORKFLOW_RELEASE_TAG}")));
    assert!(pr_review.contains("check_codeowners: false"));
    assert!(
        deploy_pages.contains(&expected_pages_uses),
        "deploy-pages.yml should reference release tag {DEFAULT_WORKFLOW_RELEASE_TAG}:\n{deploy_pages}"
    );
    assert!(deploy_pages.contains(&format!("version: {DEFAULT_WORKFLOW_RELEASE_TAG}")));
    assert!(gitignore.contains("dist-pages/"));

    // Verify both generated workflows parse cleanly as YAML.
    serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&pr_review).expect("valid pr-review YAML");
    serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&deploy_pages)
        .expect("valid deploy-pages YAML");
}

#[test]
fn codeowners_without_github_handles_reports_actionable_problems() {
    let parent = TempDir::new().expect("create parent tempdir");

    // Minimal project (has owned entities) with team missing github_team + codeowners enabled -> Error
    let minimal_target = parent.path().join("missing-handle-minimal");
    let minimal_req = InitProjectRequest {
        target_dir: minimal_target.clone(),
        template: InitTemplate::Minimal,
        teams: Some(vec![Team {
            id: "team-core".to_string(),
            name: "Core Team".to_string(),
            github_team: None,
            email: None,
            description: None,
        }]),
        companion_files: CompanionFilesConfig {
            codeowners: true,
            ..CompanionFilesConfig::default()
        },
        ..InitProjectRequest::default()
    };

    let preview = preview_init_project(&minimal_req).expect("preview minimal missing handle");
    assert!(!preview.can_create);
    assert_eq!(preview.status, CheckStatus::Error);
    assert!(
        preview.problems.iter().any(|d| {
            d.severity == Severity::Error
                && d.code == "codeowners_missing_github_team"
                && d.entity_id.as_deref() == Some("team-core")
        }),
        "expected codeowners_missing_github_team error, got: {:?}",
        preview.problems
    );

    let err = init_project(&minimal_req).expect_err("init should fail validation");
    assert!(matches!(err, InitProjectError::ValidationFailed(_)));
    assert!(
        !minimal_target.exists(),
        "failed init must not leave target directory on disk"
    );

    // Disabling CODEOWNERS makes the exact same request succeed cleanly.
    let mut no_codeowners_req = minimal_req;
    no_codeowners_req.companion_files.codeowners = false;
    init_project(&no_codeowners_req).expect("init succeeds when CODEOWNERS is disabled");

    // Blank project (no owned entities yet) with team missing github_team + codeowners enabled -> Warning
    let blank_target = parent.path().join("missing-handle-blank");
    let blank_req = InitProjectRequest {
        target_dir: blank_target,
        template: InitTemplate::Blank,
        teams: Some(vec![Team {
            id: "team-core".to_string(),
            name: "Core Team".to_string(),
            github_team: None,
            email: None,
            description: None,
        }]),
        companion_files: CompanionFilesConfig {
            codeowners: true,
            ..CompanionFilesConfig::default()
        },
        ..InitProjectRequest::default()
    };
    let blank_preview = preview_init_project(&blank_req).expect("preview blank missing handle");
    assert!(blank_preview.can_create);
    assert_eq!(blank_preview.status, CheckStatus::Warning);
    assert!(
        blank_preview.problems.iter().any(|d| {
            d.severity == Severity::Warning
                && d.code == "codeowners_missing_github_team"
                && d.entity_id.as_deref() == Some("team-core")
        }),
        "expected codeowners_missing_github_team warning on blank template, got: {:?}",
        blank_preview.problems
    );
}

#[test]
fn allows_empty_dir_and_precloned_git_repo_without_modifying_git_or_existing_files() {
    let parent = TempDir::new().expect("create parent tempdir");

    // Empty existing directory succeeds and never creates .git/
    let empty_dir = parent.path().join("empty-target");
    fs::create_dir(&empty_dir).expect("create empty target");
    let empty_req = InitProjectRequest {
        target_dir: empty_dir.clone(),
        template: InitTemplate::Blank,
        ..InitProjectRequest::default()
    };
    init_project(&empty_req).expect("init in empty existing directory");
    assert!(
        !empty_dir.join(".git").exists(),
        "must never invoke git init"
    );

    // Pre-cloned Git repository with README.md and LICENSE succeeds without modifying them or .git/
    let repo_dir = parent.path().join("precloned-repo");
    fs::create_dir(&repo_dir).expect("create repo dir");
    let git_init = Command::new("git")
        .args(["init", "-q"])
        .current_dir(&repo_dir)
        .status()
        .expect("run git init for test fixture");
    assert!(git_init.success(), "fixture git init failed");

    let readme_content = "# Existing Vehicle Architecture Repo\n";
    let license_content = "Apache-2.0\n";
    fs::write(repo_dir.join("README.md"), readme_content).expect("write README");
    fs::write(repo_dir.join("LICENSE"), license_content).expect("write LICENSE");
    let head_before = fs::read(repo_dir.join(".git/HEAD")).expect("read .git/HEAD before");

    let repo_req = InitProjectRequest {
        target_dir: repo_dir.clone(),
        template: InitTemplate::Minimal,
        ..InitProjectRequest::default()
    };
    let preview = preview_init_project(&repo_req).expect("preview in precloned repo");
    assert!(preview.can_create);
    assert!(preview.conflicts.is_empty());

    init_project(&repo_req).expect("init in precloned repo");
    assert_eq!(
        fs::read_to_string(repo_dir.join("README.md")).expect("read README after"),
        readme_content
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("LICENSE")).expect("read LICENSE after"),
        license_content
    );
    assert_eq!(
        fs::read(repo_dir.join(".git/HEAD")).expect("read .git/HEAD after"),
        head_before
    );
    assert!(
        !repo_dir.join(".git/index").exists(),
        "scaffolding must not stage files or touch .git/index"
    );
}

#[test]
fn refuses_existing_arction_yaml_or_any_scheduled_file_without_partial_writes() {
    let parent = TempDir::new().expect("create parent tempdir");

    // Case 1: Existing arction.yaml
    let existing_manifest_dir = parent.path().join("existing-manifest");
    fs::create_dir(&existing_manifest_dir).expect("create dir");
    let original_manifest = "schema_version: 1\n# custom existing manifest\n";
    fs::write(
        existing_manifest_dir.join("arction.yaml"),
        original_manifest,
    )
    .expect("write existing arction.yaml");

    let req1 = InitProjectRequest {
        target_dir: existing_manifest_dir.clone(),
        template: InitTemplate::Minimal,
        ..InitProjectRequest::default()
    };
    let preview1 = preview_init_project(&req1).expect("preview with existing arction.yaml");
    assert!(!preview1.can_create);
    assert!(
        preview1.conflicts.iter().any(|c| c.path == "arction.yaml"),
        "expected arction.yaml conflict, got: {:?}",
        preview1.conflicts
    );
    let err1 = init_project(&req1).expect_err("must refuse existing arction.yaml");
    assert!(matches!(err1, InitProjectError::PathConflicts(_)));
    assert_eq!(
        fs::read_to_string(existing_manifest_dir.join("arction.yaml"))
            .expect("read preserved arction.yaml"),
        original_manifest
    );
    assert!(
        !existing_manifest_dir.join("teams.yaml").exists(),
        "must not write other files when conflict exists"
    );

    // Case 2: Existing scheduled companion file (.github/CODEOWNERS) even when team handle is also missing
    let existing_codeowners_dir = parent.path().join("existing-codeowners");
    fs::create_dir_all(existing_codeowners_dir.join(".github")).expect("create .github");
    let original_codeowners = "* @existing/team\n";
    fs::write(
        existing_codeowners_dir.join(".github/CODEOWNERS"),
        original_codeowners,
    )
    .expect("write existing CODEOWNERS");

    let req2 = InitProjectRequest {
        target_dir: existing_codeowners_dir.clone(),
        template: InitTemplate::Minimal,
        teams: Some(vec![Team {
            id: "team-core".to_string(),
            name: "Core".to_string(),
            github_team: None,
            email: None,
            description: None,
        }]),
        ..InitProjectRequest::default()
    };
    let preview2 = preview_init_project(&req2).expect("preview with existing CODEOWNERS");
    assert!(!preview2.can_create);
    assert!(
        preview2
            .conflicts
            .iter()
            .any(|c| c.path == ".github/CODEOWNERS"),
        "expected .github/CODEOWNERS conflict even when CODEOWNERS generation errored, got: {:?}",
        preview2.conflicts
    );
    assert!(
        preview2
            .planned_files
            .contains(&".github/CODEOWNERS".to_string()),
        "planned_files should still include .github/CODEOWNERS"
    );

    // Case 3: Parent path exists as a regular file (`logical` is a file, not a directory)
    let file_parent_dir = parent.path().join("file-parent-conflict");
    fs::create_dir(&file_parent_dir).expect("create dir");
    fs::write(file_parent_dir.join("logical"), "not a directory\n").expect("write logical file");
    let req3 = InitProjectRequest {
        target_dir: file_parent_dir.clone(),
        template: InitTemplate::Blank,
        ..InitProjectRequest::default()
    };
    let preview3 = preview_init_project(&req3).expect("preview file-parent conflict");
    assert!(!preview3.can_create);
    assert!(
        preview3
            .conflicts
            .iter()
            .any(|c| c.path == "logical/functions.yaml"),
        "expected conflict for logical/functions.yaml, got: {:?}",
        preview3.conflicts
    );
    assert!(matches!(
        init_project(&req3),
        Err(InitProjectError::PathConflicts(_))
    ));
    assert!(!file_parent_dir.join("arction.yaml").exists());

    // Case 4: Target directory itself is an existing regular file
    let regular_file = parent.path().join("not-a-dir.txt");
    fs::write(&regular_file, "hello").expect("write regular file");
    let req4 = InitProjectRequest {
        target_dir: regular_file,
        template: InitTemplate::Blank,
        ..InitProjectRequest::default()
    };
    assert!(matches!(
        init_project(&req4),
        Err(InitProjectError::InvalidTargetDir { .. })
    ));
}

#[cfg(unix)]
#[test]
fn allows_symlinked_target_directory_and_symlinked_ancestor_while_rejecting_broken_symlink() {
    use std::os::unix::fs::symlink;

    let parent = TempDir::new().expect("create parent tempdir");

    // 1. Target directory itself is a symlink pointing to an existing empty directory.
    let real_target = parent.path().join("real-target");
    fs::create_dir(&real_target).expect("create real target dir");
    let target_link = parent.path().join("target-link");
    symlink(&real_target, &target_link).expect("create target symlink");

    let req_target_link = InitProjectRequest {
        target_dir: target_link.clone(),
        template: InitTemplate::Blank,
        ..InitProjectRequest::default()
    };
    let preview = preview_init_project(&req_target_link).expect("preview via symlinked target dir");
    assert!(preview.can_create);
    init_project(&req_target_link).expect("init via symlinked target dir");
    assert!(real_target.join("arction.yaml").is_file());

    // 2. Target directory does not yet exist, under a symlinked parent directory.
    let real_parent = parent.path().join("real-parent");
    fs::create_dir(&real_parent).expect("create real parent dir");
    let parent_link = parent.path().join("parent-link");
    symlink(&real_parent, &parent_link).expect("create parent symlink");
    let nested_target = parent_link.join("new-project");

    let req_parent_link = InitProjectRequest {
        target_dir: nested_target.clone(),
        template: InitTemplate::Blank,
        ..InitProjectRequest::default()
    };
    init_project(&req_parent_link).expect("init under symlinked parent dir");
    assert!(real_parent.join("new-project/arction.yaml").is_file());

    // 3. Broken symlink at target directory must still be rejected.
    let broken_link = parent.path().join("broken-link");
    symlink(parent.path().join("does-not-exist"), &broken_link).expect("create broken symlink");
    let req_broken = InitProjectRequest {
        target_dir: broken_link,
        template: InitTemplate::Blank,
        ..InitProjectRequest::default()
    };
    assert!(matches!(
        preview_init_project(&req_broken),
        Err(InitProjectError::InvalidTargetDir { .. })
    ));
}

#[test]
fn minimal_clamps_starter_demand_against_both_partition_and_node_capacity_and_picks_compatible_rail(
) {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("partitioned-and-multi-rail");

    let mut draw = BTreeMap::new();
    draw.insert(
        "normal".to_string(),
        PowerDraw {
            power_w: Some(48.0),
            current_a: None,
        },
    );

    let req = InitProjectRequest {
        target_dir: target.clone(),
        template: InitTemplate::Minimal,
        power_modes: Some(vec!["normal".to_string()]),
        nodes: Some(vec![Node {
            id: "node-hpc".to_string(),
            name: "HPC 48V".to_string(),
            kind: NodeKind::Ecu,
            parent_node: None,
            domain: Some("domain-platform".to_string()),
            owner: None,
            voltage_v: Some(48.0),
            power_draw: draw,
            // Node-level capacity is tighter than the starter defaults (1.0 CPU, 512 MB RAM, 1024 MB Flash).
            compute_capacity: Some(ComputeResources {
                cpu_cores: Some(2.0),
                ram_mb: Some(256.0),
                flash_mb: Some(512.0),
                npu_tops: None,
            }),
            // Partition leaves ram_mb and flash_mb unset, so node-level capacity governs those dimensions.
            partitions: vec![ComputePartition {
                id: "part-rt".to_string(),
                name: "Realtime Core".to_string(),
                compute_capacity: Some(ComputeResources {
                    cpu_cores: Some(1.0),
                    ram_mb: None,
                    flash_mb: None,
                    npu_tops: None,
                }),
                description: None,
            }],
            ports: Vec::new(),
            diagnostics: None,
            description: None,
        }]),
        power_rails: Some(vec![
            PowerRail {
                id: "rail-12v".to_string(),
                name: "12V Rail".to_string(),
                voltage_v: 12.0,
                max_current_a: Some(50.0),
                max_power_w: Some(600.0),
                mode_limits: BTreeMap::new(),
                domain: Some("domain-platform".to_string()),
                owner: None,
                description: None,
            },
            PowerRail {
                id: "rail-48v".to_string(),
                name: "48V Rail".to_string(),
                voltage_v: 48.0,
                max_current_a: Some(60.0),
                max_power_w: Some(2880.0),
                mode_limits: BTreeMap::new(),
                domain: Some("domain-platform".to_string()),
                owner: None,
                description: None,
            },
        ]),
        ..InitProjectRequest::default()
    };

    let preview = preview_init_project(&req).expect("preview partitioned multi-rail minimal");
    assert!(
        preview.can_create
            && preview.problems.len() == 1
            && preview.problems[0].code == "unattached_network",
        "expected unattached bus, got problems: {:?}",
        preview.problems
    );

    init_project(&req).expect("init partitioned multi-rail minimal");
    let report = check_project(&target);
    assert_eq!(
        report.status,
        CheckStatus::Warning,
        "expected unattached bus warning, got: {:?}",
        report.problems
    );
    assert_eq!(report.summary.entities.power_channels, 1);

    let loaded = load_project(&target);
    let project = loaded.project.expect("loaded project");
    assert_eq!(project.power_channels[0].item.source, "rail-48v");
}

#[test]
fn preview_rejects_malformed_github_handle_and_invalid_workflow_release_tags() {
    let parent = TempDir::new().expect("create parent tempdir");

    // 1. Malformed github_team handle with CODEOWNERS enabled
    let bad_handle_target = parent.path().join("bad-github-handle");
    let bad_handle_req = InitProjectRequest {
        target_dir: bad_handle_target.clone(),
        template: InitTemplate::Minimal,
        teams: Some(vec![Team {
            id: "team-core".to_string(),
            name: "Core Team".to_string(),
            github_team: Some("bad handle#1".to_string()),
            email: None,
            description: None,
        }]),
        companion_files: CompanionFilesConfig {
            codeowners: true,
            ..CompanionFilesConfig::default()
        },
        ..InitProjectRequest::default()
    };
    let handle_preview = preview_init_project(&bad_handle_req).expect("preview malformed handle");
    assert!(!handle_preview.can_create);
    assert_eq!(handle_preview.status, CheckStatus::Error);
    assert!(
        handle_preview.problems.iter().any(|d| {
            d.severity == Severity::Error
                && d.code == "codeowners_invalid_github_team"
                && d.entity_id.as_deref() == Some("team-core")
        }),
        "expected codeowners_invalid_github_team error, got: {:?}",
        handle_preview.problems
    );
    assert!(matches!(
        init_project(&bad_handle_req),
        Err(InitProjectError::ValidationFailed(_))
    ));
    assert!(!bad_handle_target.exists());

    // 2. Invalid workflow release tags ("latest" and path traversal "../bad")
    for bad_tag in ["latest", "../bad"] {
        let bad_tag_target = parent
            .path()
            .join(format!("bad-tag-{}", bad_tag.replace(['.', '/'], "_")));
        let bad_tag_req = InitProjectRequest {
            target_dir: bad_tag_target.clone(),
            template: InitTemplate::Blank,
            companion_files: CompanionFilesConfig {
                workflows: true,
                workflow_release_tag: Some(bad_tag.to_string()),
                ..CompanionFilesConfig::default()
            },
            ..InitProjectRequest::default()
        };
        let tag_preview = preview_init_project(&bad_tag_req).expect("preview invalid release tag");
        assert!(!tag_preview.can_create);
        assert_eq!(tag_preview.status, CheckStatus::Error);
        assert!(
            tag_preview.problems.iter().any(|d| {
                d.severity == Severity::Error && d.code == "invalid_workflow_release_tag"
            }),
            "expected invalid_workflow_release_tag error for '{bad_tag}', got: {:?}",
            tag_preview.problems
        );
        assert!(matches!(
            init_project(&bad_tag_req),
            Err(InitProjectError::ValidationFailed(_))
        ));
        assert!(!bad_tag_target.exists());
    }
}

#[test]
fn rendered_entity_yaml_omits_nested_structs_whose_fields_are_all_none() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("omit-empty-nested");

    let req = InitProjectRequest {
        target_dir: target.clone(),
        template: InitTemplate::Blank,
        nodes: Some(vec![Node {
            id: "node-sensor".to_string(),
            name: "Radar Sensor".to_string(),
            kind: NodeKind::Sensor,
            parent_node: None,
            domain: Some("domain-platform".to_string()),
            owner: None,
            voltage_v: Some(12.0),
            power_draw: BTreeMap::new(),
            compute_capacity: Some(ComputeResources::default()),
            partitions: Vec::new(),
            ports: Vec::new(),
            diagnostics: None,
            description: None,
        }]),
        ..InitProjectRequest::default()
    };

    init_project(&req).expect("init with all-None compute_capacity");
    let nodes_yaml =
        fs::read_to_string(target.join("physical/nodes/nodes.yaml")).expect("read nodes.yaml");
    assert!(
        !nodes_yaml.contains("compute_capacity"),
        "all-None nested compute_capacity should be omitted from YAML, got:\n{nodes_yaml}"
    );
}

#[test]
fn minimal_shares_compute_capacity_between_local_functions() {
    let target = TempDir::new().unwrap();
    let node = |id: &str, cores| Node {
        id: id.into(),
        name: id.into(),
        kind: NodeKind::Ecu,
        parent_node: None,
        domain: Some("domain-platform".into()),
        owner: None,
        voltage_v: Some(12.0),
        power_draw: BTreeMap::new(),
        compute_capacity: Some(ComputeResources {
            cpu_cores: Some(cores),
            ..Default::default()
        }),
        partitions: vec![],
        ports: vec![],
        diagnostics: None,
        description: None,
    };
    let req = InitProjectRequest {
        target_dir: target.path().into(),
        template: InitTemplate::Minimal,
        nodes: Some(vec![node("node-primary", 1.0), node("node-secondary", 2.0)]),
        budgets: Some(BudgetConfig {
            compute: ThresholdConfig {
                warning_pct: Some(30.0),
                error_pct: Some(40.0),
            },
            ..Default::default()
        }),
        ..Default::default()
    };
    let preview = preview_init_project(&req).unwrap();
    assert!(preview.can_create, "{:?}", preview.problems);
    init_project(&req).unwrap();
    let report = check_project(target.path());
    assert_eq!(report.summary.errors, 0);
    assert!(!report
        .problems
        .iter()
        .any(|p| p.code.starts_with("compute_")));
}

#[test]
fn existing_communication_yaml_blocks_creation_without_writes() {
    for rel in ["communication/notes.yaml", "communication/subdir/notes.yml"] {
        let target = TempDir::new().unwrap();
        let file = target.path().join(rel);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"notes: []\n").unwrap();
        let req = InitProjectRequest {
            target_dir: target.path().into(),
            ..Default::default()
        };
        let preview = preview_init_project(&req).unwrap();
        assert!(!preview.can_create, "{rel}");
        assert!(preview.conflicts.iter().any(|c| c.path == rel));
        assert!(matches!(
            init_project(&req),
            Err(InitProjectError::PathConflicts(_))
        ));
        for planned in preview.planned_files {
            assert!(!target.path().join(planned).exists());
        }
        assert_eq!(fs::read(file).unwrap(), b"notes: []\n");
    }
}
