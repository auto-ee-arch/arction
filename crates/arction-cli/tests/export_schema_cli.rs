use serde_json::Value;
use std::fs;
use std::process::Command;
use tempfile::TempDir;

fn run_arction_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .args(args)
        .output()
        .expect("run arction-cli")
}

#[test]
fn export_schema_writes_deterministic_draft07_schemas_for_all_layers() {
    let dir1 = TempDir::new().expect("create tempdir 1");
    let out1 = dir1.path().join("schemas");
    let dir2 = TempDir::new().expect("create tempdir 2");
    let out2 = dir2.path().join("schemas");

    let res1 = run_arction_cli(&["export-schema", "--out-dir", out1.to_str().unwrap()]);
    assert!(
        res1.status.success(),
        "expected export-schema exit 0, stderr: {}",
        String::from_utf8_lossy(&res1.stderr)
    );

    let res2 = run_arction_cli(&["export-schema", "--out-dir", out2.to_str().unwrap()]);
    assert!(res2.status.success());

    let expected_files = [
        "arction.schema.json",
        "teams.schema.json",
        "logical.schema.json",
        "communication.schema.json",
        "nodes.schema.json",
        "networks.schema.json",
        "power.schema.json",
        "allocations.schema.json",
    ];

    for filename in expected_files {
        let p1 = out1.join(filename);
        let p2 = out2.join(filename);
        assert!(p1.is_file(), "expected exported schema file {filename}");
        let raw1 = fs::read_to_string(&p1).expect("read schema 1");
        let raw2 = fs::read_to_string(&p2).expect("read schema 2");
        assert_eq!(raw1, raw2, "schema output for {filename} must be deterministic");

        let doc: Value = serde_json::from_str(&raw1).expect("valid JSON schema");
        assert_eq!(
            doc["$schema"], "http://json-schema.org/draft-07/schema#",
            "{filename} must declare JSON Schema Draft-07"
        );
        assert_eq!(doc["type"], "object");
        assert_eq!(doc["additionalProperties"], false);
        assert!(doc["title"].is_string());
        assert!(doc["description"].is_string());
    }

    // Verify key ADR 0008 typed unit-suffixed fields & strict constraints
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(out1.join("arction.schema.json")).unwrap())
            .unwrap();
    assert_eq!(
        manifest["properties"]["schema_version"]["enum"],
        serde_json::json!([1, 2])
    );
    assert_eq!(manifest["required"], serde_json::json!(["schema_version"]));
    let threshold_props = &manifest["definitions"]["ThresholdConfig"]["properties"];
    assert_eq!(threshold_props["warning_pct"]["type"], "number");
    assert_eq!(threshold_props["error_pct"]["type"], "number");

    let logical: Value =
        serde_json::from_str(&fs::read_to_string(out1.join("logical.schema.json")).unwrap())
            .unwrap();
    let compute_props = &logical["definitions"]["ComputeResources"]["properties"];
    for field in ["cpu_cores", "ram_mb", "flash_mb", "npu_tops"] {
        assert_eq!(compute_props[field]["type"], "number");
        assert_eq!(compute_props[field]["minimum"], 0.0);
    }
    let iface_props = &logical["definitions"]["Interface"]["properties"];
    assert_eq!(iface_props["payload_bytes"]["type"], "integer");
    assert_eq!(iface_props["payload_bytes"]["minimum"], 0);
    assert_eq!(iface_props["overhead_factor"]["type"], "number");
    assert_eq!(iface_props["overhead_factor"]["minimum"], 1.0);
    for field in ["rate_hz", "bandwidth_mbps", "avg_mbps", "peak_mbps"] {
        assert_eq!(iface_props[field]["type"], "number");
        assert_eq!(iface_props[field]["minimum"], 0.0);
    }
    assert_eq!(
        iface_props["kind"]["enum"],
        serde_json::json!(["signal", "service"])
    );

    let rules_props = manifest["properties"]["rules"]["properties"]
        .as_object()
        .expect("explicit rules properties for VS Code autocomplete");
    assert!(rules_props.contains_key("network_budget_warning"));
    assert!(rules_props.contains_key("compute_partition_budget_warning"));
    assert_eq!(manifest["properties"]["rules"]["additionalProperties"], false);

    let allocations: Value =
        serde_json::from_str(&fs::read_to_string(out1.join("allocations.schema.json")).unwrap())
            .unwrap();
    let route_def = &allocations["definitions"]["InterfaceRoute"];
    assert_eq!(
        route_def["required"],
        serde_json::json!(["id", "interface", "path"])
    );
    assert_eq!(route_def["properties"]["path"]["minItems"], 1);

    let nodes: Value =
        serde_json::from_str(&fs::read_to_string(out1.join("nodes.schema.json")).unwrap())
            .unwrap();
    let port = &nodes["definitions"]["CommunicationPort"]["properties"];
    assert_eq!(
        port["can_fd"]["properties"]["data_bitrate_kbps"]["exclusiveMinimum"],
        0
    );
    assert_eq!(
        port["ethernet"]["properties"]["queues"]["items"]["properties"]["id"]["maximum"],
        7
    );
    assert_eq!(iface_props["max_latency_ms"]["exclusiveMinimum"], 0);
    assert_eq!(iface_props["priority"]["maximum"], 7);
    assert_eq!(iface_props["vlan_id"]["maximum"], 4094);
    let node_props = &nodes["definitions"]["Node"]["properties"];
    assert_eq!(node_props["voltage_v"]["type"], "number");
    assert_eq!(node_props["voltage_v"]["exclusiveMinimum"], 0.0);
    assert_eq!(
        node_props["kind"]["enum"],
        serde_json::json!([
            "ecu",
            "switch",
            "sensor",
            "actuator",
            "pdu"
        ])
    );
    let power_draw = &nodes["definitions"]["PowerDraw"];
    assert_eq!(power_draw["properties"]["power_w"]["type"], "number");
    assert_eq!(power_draw["properties"]["current_a"]["type"], "number");
    assert!(power_draw["oneOf"].is_array());

    let networks: Value =
        serde_json::from_str(&fs::read_to_string(out1.join("networks.schema.json")).unwrap())
            .unwrap();
    assert_eq!(
        networks["definitions"]["Network"]["properties"]["topology"]["enum"],
        serde_json::json!(["bus", "switched", "point_to_point"])
    );
    assert_eq!(
        networks["definitions"]["Network"]["properties"]["max_bandwidth_mbps"]["type"],
        "number"
    );
    assert_eq!(
        networks["definitions"]["Link"]["properties"]["max_bandwidth_mbps"]["type"],
        "number"
    );
    assert!(networks["definitions"]["Link"]["anyOf"].is_array());

    let power: Value =
        serde_json::from_str(&fs::read_to_string(out1.join("power.schema.json")).unwrap())
            .unwrap();
    let rail_props = &power["definitions"]["PowerRail"]["properties"];
    assert_eq!(rail_props["voltage_v"]["type"], "number");
    assert_eq!(rail_props["voltage_v"]["exclusiveMinimum"], 0.0);
    assert_eq!(rail_props["max_current_a"]["type"], "number");
    assert_eq!(rail_props["max_power_w"]["type"], "number");
    let ch_props = &power["definitions"]["PowerChannel"]["properties"];
    assert_eq!(ch_props["efficiency"]["exclusiveMinimum"], 0.0);
    assert_eq!(ch_props["efficiency"]["maximum"], 1.0);
    assert_eq!(ch_props["share_ratio"]["minimum"], 0.0);
    assert_eq!(ch_props["share_ratio"]["maximum"], 1.0);
}

#[test]
fn export_schema_defaults_to_dot_arction_schemas_and_errors_on_file_target() {
    let dir = TempDir::new().expect("create tempdir");
    let res = Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .arg("export-schema")
        .current_dir(dir.path())
        .output()
        .expect("run arction-cli");
    assert!(
        res.status.success(),
        "expected default export-schema exit 0, stderr: {}",
        String::from_utf8_lossy(&res.stderr)
    );
    assert!(dir.path().join(".arction/schemas/arction.schema.json").is_file());
    assert!(dir.path().join(".arction/schemas/allocations.schema.json").is_file());

    let blocking_file = dir.path().join("not-a-dir");
    fs::write(&blocking_file, "occupied").expect("write blocking file");
    let fail = run_arction_cli(&["export-schema", "--out-dir", blocking_file.to_str().unwrap()]);
    assert!(!fail.status.success(), "expected non-zero exit when out-dir is a file");
    assert!(
        !String::from_utf8_lossy(&fail.stderr).trim().is_empty(),
        "expected actionable error message on stderr"
    );
}

#[test]
fn export_schema_check_verifies_presence_and_staleness_without_modifying_files() {
    let dir = TempDir::new().expect("create tempdir");
    let schemas_dir = dir.path().join("schemas");
    let dir_str = schemas_dir.to_str().unwrap();

    // Missing directory / files -> non-zero, does not create directory
    let missing = run_arction_cli(&["export-schema", "--out-dir", dir_str, "--check"]);
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("missing:"));
    assert!(!schemas_dir.exists());

    // Export then --check -> succeeds
    assert!(run_arction_cli(&["export-schema", "--out-dir", dir_str])
        .status
        .success());
    let ok = run_arction_cli(&["export-schema", "--out-dir", dir_str, "--check"]);
    assert!(
        ok.status.success(),
        "expected --check exit 0 when schemas are up to date, stderr: {}",
        String::from_utf8_lossy(&ok.stderr)
    );

    // Corrupt one schema file -> non-zero and file remains unmodified
    let target = schemas_dir.join("arction.schema.json");
    let stale_content = "{}\n";
    fs::write(&target, stale_content).expect("corrupt schema file");

    let stale = run_arction_cli(&["export-schema", "--out-dir", dir_str, "--check"]);
    assert!(!stale.status.success());
    let stderr = String::from_utf8_lossy(&stale.stderr);
    assert!(
        stderr.contains("stale:") && stderr.contains("arction.schema.json"),
        "expected stale schema report, got:\n{stderr}"
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), stale_content);
}

#[test]
fn exported_schemas_include_parent_node_communication_ports_and_link_port_bindings() {
    let dir = TempDir::new().expect("create tempdir");
    let schemas_dir = dir.path().join("schemas");
    assert!(
        run_arction_cli(&["export-schema", "--out-dir", schemas_dir.to_str().unwrap()])
            .status
            .success()
    );

    let nodes: Value =
        serde_json::from_str(&fs::read_to_string(schemas_dir.join("nodes.schema.json")).unwrap())
            .unwrap();
    let node_props = &nodes["definitions"]["Node"]["properties"];
    assert_eq!(node_props["parent_node"]["$ref"], "#/definitions/SlugId");
    assert_eq!(
        node_props["ports"]["items"]["$ref"],
        "#/definitions/CommunicationPort"
    );
    let port_props = &nodes["definitions"]["CommunicationPort"]["properties"];
    assert_eq!(port_props["phy"]["type"], "string");
    assert_eq!(port_props["max_bandwidth_mbps"]["type"], "number");

    let networks: Value = serde_json::from_str(
        &fs::read_to_string(schemas_dir.join("networks.schema.json")).unwrap(),
    )
    .unwrap();
    let link_props = &networks["definitions"]["Link"]["properties"];
    assert_eq!(link_props["from_port"]["$ref"], "#/definitions/SlugId");
    assert_eq!(link_props["to_port"]["$ref"], "#/definitions/SlugId");
}

#[test]
fn exported_schemas_enforce_link_dependencies_github_team_interface_constraints_and_glossary_wording()
{
    let dir = TempDir::new().expect("create tempdir");
    let schemas_dir = dir.path().join("schemas");
    assert!(
        run_arction_cli(&["export-schema", "--out-dir", schemas_dir.to_str().unwrap()])
            .status
            .success()
    );

    let read_schema = |name: &str| -> (String, Value) {
        let raw = fs::read_to_string(schemas_dir.join(name)).expect("read schema");
        let json: Value = serde_json::from_str(&raw).expect("valid JSON");
        (raw, json)
    };

    for filename in [
        "arction.schema.json",
        "teams.schema.json",
        "logical.schema.json",
        "communication.schema.json",
        "nodes.schema.json",
        "networks.schema.json",
        "power.schema.json",
        "allocations.schema.json",
    ] {
        let (raw, _) = read_schema(filename);
        assert!(
            !raw.to_ascii_lowercase().contains("contract"),
            "{filename} must not use GLOSSARY-avoided term 'contract'"
        );
        assert!(
            !raw.contains("Node or Switch"),
            "{filename} must not use GLOSSARY-avoided phrase 'Node or Switch'"
        );
    }

    let (_, manifest) = read_schema("arction.schema.json");
    assert_eq!(
        manifest["properties"]["project"]["properties"]["name"]["pattern"],
        "\\S"
    );

    let (_, teams) = read_schema("teams.schema.json");
    assert_eq!(teams["definitions"]["Team"]["properties"]["name"]["pattern"], "\\S");
    assert_eq!(teams["definitions"]["Domain"]["properties"]["name"]["pattern"], "\\S");
    let gh_pattern = teams["definitions"]["Team"]["properties"]["github_team"]["pattern"]
        .as_str()
        .expect("github_team pattern");
    assert_ne!(
        gh_pattern, "^[^\\s#]+$",
        "github_team schema pattern must enforce handle/team/email syntax, not just non-whitespace"
    );

    let (_, logical) = read_schema("logical.schema.json");
    assert_eq!(
        logical["definitions"]["LogicalFunction"]["properties"]["name"]["pattern"],
        "\\S"
    );
    assert_eq!(
        logical["definitions"]["Interface"]["properties"]["name"]["pattern"],
        "\\S"
    );
    let iface_all_of = logical["definitions"]["Interface"]["allOf"]
        .as_array()
        .expect("Interface must declare allOf constraints for signal vs service");
    assert!(
        iface_all_of.len() >= 2,
        "expected separate signal and service if/then constraints in Interface.allOf"
    );

    let (_, nodes) = read_schema("nodes.schema.json");
    assert_eq!(nodes["definitions"]["Node"]["properties"]["name"]["pattern"], "\\S");
    assert_eq!(
        nodes["definitions"]["ComputePartition"]["properties"]["name"]["pattern"],
        "\\S"
    );
    assert_eq!(
        nodes["definitions"]["CommunicationPort"]["properties"]["name"]["pattern"],
        "\\S"
    );

    let (_, networks) = read_schema("networks.schema.json");
    let port = &nodes["definitions"]["CommunicationPort"]["properties"]["ethernet"]["properties"];
    let cable = &networks["definitions"]["Link"]["properties"]["ethernet"]["properties"];
    let catalog = &networks["definitions"]["Network"]["properties"]["ethernet"]["properties"];
    assert_eq!(port["pvid"]["maximum"], 4094);
    assert_eq!(port["tagged_vlans"]["uniqueItems"], true);
    assert_eq!(cable["allowed_vlans"]["uniqueItems"], true);
    assert!(port.get("vlans").is_none() && cable.get("vlans").is_none());
    assert_eq!(catalog["vlans"]["items"]["properties"]["id"]["minimum"], 1);
    assert_eq!(
        networks["definitions"]["Network"]["properties"]["name"]["pattern"],
        "\\S"
    );
    assert_eq!(
        networks["definitions"]["Link"]["properties"]["name"]["pattern"],
        "\\S"
    );
    assert_eq!(
        networks["definitions"]["Link"]["dependencies"]["to_port"],
        serde_json::json!(["to_node"])
    );

    let (_, power) = read_schema("power.schema.json");
    assert_eq!(
        power["definitions"]["PowerRail"]["properties"]["name"]["pattern"],
        "\\S"
    );
    assert_eq!(
        power["definitions"]["PowerChannel"]["properties"]["name"]["pattern"],
        "\\S"
    );
}
