use crate::model::{DiagnosticRole, InterfaceKind, NetworkTopology, NodeKind, RuleSeverity};
use crate::validator::CONFIGURABLE_RULES;
use serde_json::{json, Value};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const JSON_SCHEMA_DRAFT_07: &str = "http://json-schema.org/draft-07/schema#";

const SLUG_PATTERN: &str = "^[a-z0-9][a-z0-9_-]*$";
const NON_EMPTY_TEXT_PATTERN: &str = "\\S";
const GITHUB_TEAM_PATTERN: &str = "^(?:@?[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)?|[^\\s@#/]+@[^\\s@#/.]+(?:\\.[^\\s@#/.]+)+)$";

#[derive(Debug, Clone)]
pub struct ExportedSchema {
    pub filename: &'static str,
    pub schema: Value,
}

pub fn generate_schemas() -> Vec<ExportedSchema> {
    vec![
        ExportedSchema {
            filename: "arction.schema.json",
            schema: manifest_schema(),
        },
        ExportedSchema {
            filename: "teams.schema.json",
            schema: teams_schema(),
        },
        ExportedSchema {
            filename: "logical.schema.json",
            schema: logical_schema(),
        },
        ExportedSchema {
            filename: "communication.schema.json",
            schema: communication_schema(),
        },
        ExportedSchema {
            filename: "nodes.schema.json",
            schema: nodes_schema(),
        },
        ExportedSchema {
            filename: "networks.schema.json",
            schema: networks_schema(),
        },
        ExportedSchema {
            filename: "power.schema.json",
            schema: power_schema(),
        },
        ExportedSchema {
            filename: "allocations.schema.json",
            schema: allocations_schema(),
        },
    ]
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SchemaMismatch {
    Missing(PathBuf),
    OutOfDate(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SchemaCheckOutcome {
    UpToDate { count: usize },
    OutOfDate { mismatches: Vec<SchemaMismatch> },
}

fn render_schema(schema: &Value) -> io::Result<String> {
    let mut content = serde_json::to_string_pretty(schema)
        .map_err(|err| io::Error::other(format!("failed to serialize schema: {err}")))?;
    content.push('\n');
    Ok(content)
}

pub fn export_schemas_to_dir(out_dir: &Path) -> io::Result<Vec<PathBuf>> {
    fs::create_dir_all(out_dir)?;
    let mut written = Vec::new();
    for entry in generate_schemas() {
        let dest = out_dir.join(entry.filename);
        let content = render_schema(&entry.schema)?;
        fs::write(&dest, content)?;
        written.push(dest);
    }
    Ok(written)
}

pub fn check_schemas_in_dir(out_dir: &Path) -> io::Result<SchemaCheckOutcome> {
    let schemas = generate_schemas();
    let mut mismatches = Vec::new();
    for entry in &schemas {
        let dest = out_dir.join(entry.filename);
        let expected = render_schema(&entry.schema)?;
        match fs::read_to_string(&dest) {
            Ok(actual) if actual == expected => {}
            Ok(_) => mismatches.push(SchemaMismatch::OutOfDate(dest)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                mismatches.push(SchemaMismatch::Missing(dest));
            }
            Err(err) => return Err(err),
        }
    }

    if mismatches.is_empty() {
        Ok(SchemaCheckOutcome::UpToDate {
            count: schemas.len(),
        })
    } else {
        Ok(SchemaCheckOutcome::OutOfDate { mismatches })
    }
}

fn slug_id_def() -> Value {
    json!({
        "type": "string",
        "pattern": SLUG_PATTERN,
        "description": "Globally unique lowercase slug identifier (ASCII lowercase letters, digits, '-', or '_', starting with a letter or digit)."
    })
}

fn compute_resources_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "description": "Multi-dimensional compute capacity or demand using strictly typed unit-suffixed numeric fields.",
        "properties": {
            "cpu_cores": {
                "type": "number",
                "minimum": 0.0,
                "description": "CPU core count (vCPU or physical cores)."
            },
            "ram_mb": {
                "type": "number",
                "minimum": 0.0,
                "description": "Volatile memory in megabytes (MB)."
            },
            "flash_mb": {
                "type": "number",
                "minimum": 0.0,
                "description": "Non-volatile flash storage in megabytes (MB)."
            },
            "npu_tops": {
                "type": "number",
                "minimum": 0.0,
                "description": "Neural processing throughput in TOPS (trillion operations per second)."
            }
        }
    })
}

fn power_limit_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "description": "Upper electrical capacity limit for a PowerRail or PowerChannel.",
        "properties": {
            "max_current_a": {
                "type": "number",
                "minimum": 0.0,
                "description": "Maximum allowed electrical current in amperes (A)."
            },
            "max_power_w": {
                "type": "number",
                "minimum": 0.0,
                "description": "Maximum allowed electrical power in watts (W)."
            }
        }
    })
}

fn manifest_schema() -> Value {
    let string_or_vec = json!({
        "oneOf": [
            {
                "type": "string",
                "minLength": 1
            },
            {
                "type": "array",
                "items": {
                    "type": "string",
                    "minLength": 1
                }
            }
        ],
        "description": "A relative glob pattern or list of relative glob patterns from the Architecture Project root."
    });

    let threshold_config = json!({
        "type": "object",
        "additionalProperties": false,
        "description": "Utilization percentage thresholds triggering Warning and Error problems.",
        "properties": {
            "warning_pct": {
                "type": "number",
                "minimum": 0.0,
                "description": "Utilization percentage above which a Warning problem is emitted."
            },
            "error_pct": {
                "type": "number",
                "minimum": 0.0,
                "description": "Utilization percentage above which an Error problem is emitted."
            }
        }
    });

    let power_budget_config = json!({
        "type": "object",
        "additionalProperties": false,
        "description": "Power Budget thresholds with optional per-PowerMode overrides.",
        "properties": {
            "warning_pct": {
                "type": "number",
                "minimum": 0.0,
                "description": "Default power utilization warning threshold percentage."
            },
            "error_pct": {
                "type": "number",
                "minimum": 0.0,
                "description": "Default power utilization error threshold percentage."
            },
            "modes": {
                "type": "object",
                "propertyNames": { "$ref": "#/definitions/SlugId" },
                "additionalProperties": { "$ref": "#/definitions/ThresholdConfig" },
                "description": "Optional per-PowerMode warning/error threshold overrides."
            }
        }
    });

    let reprogramming_budget_config = json!({
        "type": "object",
        "additionalProperties": false,
        "description": "Schema v2 Reprogramming Budget transfer efficiency and Warning/Error threshold percentages.",
        "properties": {
            "efficiency": {
                "type": "number",
                "exclusiveMinimum": 0.0,
                "maximum": 1.0,
                "description": "Effective transfer efficiency factor in (0.0, 1.0] applied to nominal path bottleneck capacity (defaults to 0.5)."
            },
            "warning_pct": {
                "type": "number",
                "minimum": 0.0,
                "description": "Reprogramming time utilization percentage above which a Warning problem is emitted (defaults to 80.0)."
            },
            "error_pct": {
                "type": "number",
                "minimum": 0.0,
                "description": "Reprogramming time utilization percentage above which an Error problem is emitted (defaults to 100.0)."
            }
        }
    });

    let v2_only: serde_json::Map<_, _> = crate::validator::V2_ONLY_RULES
        .iter()
        .map(|&name| (name.to_owned(), json!(false)))
        .collect();
    let mut rules_properties = serde_json::Map::new();
    for rule in CONFIGURABLE_RULES {
        rules_properties.insert(
            (*rule).to_string(),
            json!({
                "type": "string",
                "enum": RuleSeverity::VARIANTS,
                "description": format!("Severity override for validation rule '{rule}'.")
            }),
        );
    }

    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v2/arction.schema.json",
        "title": "Arction Project Manifest (arction.yaml)",
        "description": "Root manifest configuring an Arction Architecture Project, layer globs, PowerModes, Budget thresholds, and rule severities.",
        "type": "object",
        "additionalProperties": false,
        "required": ["schema_version"],
        "if": { "properties": { "schema_version": { "const": 1 } } },
        "then": {
            "properties": {
                "rules": { "type": "object", "properties": v2_only },
                "budgets": { "type": "object", "properties": { "reprogramming": false } }
            }
        },
        "properties": {
            "schema_version": {
                "type": "integer",
                "enum": crate::model::SUPPORTED_SCHEMA_VERSIONS,
                "description": "Arction Architecture Project schema version (1 or 2)."
            },
            "project": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name"],
                "description": "Metadata identifying the Architecture Project.",
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the Architecture Project."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the vehicle E/E architecture baseline."
                    }
                }
            },
            "paths": {
                "type": "object",
                "additionalProperties": false,
                "description": "Optional relative glob overrides for architecture layer YAML files.",
                "properties": {
                    "teams": { "$ref": "#/definitions/StringOrVec" },
                    "logical": { "$ref": "#/definitions/StringOrVec" },
                    "nodes": { "$ref": "#/definitions/StringOrVec" },
                    "communication": { "$ref": "#/definitions/StringOrVec" },
                    "networks": { "$ref": "#/definitions/StringOrVec" },
                    "power": { "$ref": "#/definitions/StringOrVec" },
                    "allocations": { "$ref": "#/definitions/StringOrVec" }
                }
            },
            "power_modes": {
                "type": "array",
                "minItems": 1,
                "uniqueItems": true,
                "items": { "$ref": "#/definitions/SlugId" },
                "description": "Declared vehicle electrical PowerModes (defaults to sleep, standby, normal, peak)."
            },
            "budgets": {
                "type": "object",
                "additionalProperties": false,
                "description": "Configurable Warning and Error utilization thresholds for Network, Power, Compute, and Reprogramming Budgets.",
                "properties": {
                    "network": { "$ref": "#/definitions/ThresholdConfig" },
                    "power": { "$ref": "#/definitions/PowerBudgetConfig" },
                    "compute": { "$ref": "#/definitions/ThresholdConfig" },
                    "reprogramming": { "$ref": "#/definitions/ReprogrammingBudgetConfig" }
                }
            },
            "rules": {
                "type": "object",
                "description": "Project-level severity overrides for configurable validation rules.",
                "additionalProperties": false,
                "properties": Value::Object(rules_properties)
            }
        },
        "definitions": {
            "SlugId": slug_id_def(),
            "StringOrVec": string_or_vec,
            "ThresholdConfig": threshold_config,
            "PowerBudgetConfig": power_budget_config,
            "ReprogrammingBudgetConfig": reprogramming_budget_config
        }
    })
}

fn teams_schema() -> Value {
    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v1/teams.schema.json",
        "title": "Arction Teams and Domains (teams.yaml)",
        "description": "Organizational Teams (with GitHub handles for CODEOWNERS and PR reviews) and vehicle Domains with default Owners.",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "teams": {
                "type": "array",
                "description": "Organizational Teams owning Domains or individual architecture elements.",
                "items": { "$ref": "#/definitions/Team" }
            },
            "domains": {
                "type": "array",
                "description": "Functional vehicle Domains providing default Owners for their elements.",
                "items": { "$ref": "#/definitions/Domain" }
            }
        },
        "definitions": {
            "SlugId": slug_id_def(),
            "Team": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Display name of the Team."
                    },
                    "github_team": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": GITHUB_TEAM_PATTERN,
                        "description": "GitHub user, team slug (e.g., '@org/adas'), or email used for CODEOWNERS and PR notifications."
                    },
                    "email": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Optional contact email address for the Team."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional summary of the Team's responsibilities."
                    }
                }
            },
            "Domain": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Display name of the vehicle Domain."
                    },
                    "default_owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Team ID inherited as the default Owner by elements belonging to this Domain."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the vehicle Domain."
                    }
                }
            }
        }
    })
}

fn logical_schema() -> Value {
    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v2/logical.schema.json",
        "title": "Arction Logical Layer (logical/*.yaml)",
        "description": "Hardware-independent LogicalFunctions and cross-team Interfaces (Signals and Services).",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "functions": {
                "type": "array",
                "description": "LogicalFunctions consuming compute resources and exchanging Interfaces.",
                "items": { "$ref": "#/definitions/LogicalFunction" }
            },
            "interfaces": {
                "type": "array",
                "description": "Cross-team Signal and Service Interfaces binding producer and consumer LogicalFunctions.",
                "items": { "$ref": "#/definitions/Interface" }
            }
        },
        "definitions": {
            "SlugId": slug_id_def(),
            "ComputeResources": compute_resources_def(),
            "LogicalFunction": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the LogicalFunction."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this LogicalFunction belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    },
                    "compute_demand": {
                        "$ref": "#/definitions/ComputeResources",
                        "description": "Multi-dimensional compute resource demand for this LogicalFunction."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional functional summary."
                    }
                }
            },
            "DataElement": {
                "type":"object", "additionalProperties":false,
                "required":["id","name","type","length_bits"],
                "properties":{
                    "id":{"$ref":"#/definitions/SlugId"}, "name":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
                    "type":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
                    "length_bits":{"type":"integer","minimum":1},
                    "unit":{"type":"string"}, "factor":{"type":"number"}, "offset":{"type":"number"},
                    "min":{"type":"number"}, "max":{"type":"number"},
                    "enum":{"type":"object","additionalProperties":{"type":"string"}}
                }
            },
            "Interface": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name", "kind"],
                "allOf": [
                    {
                        "if": {
                            "properties": {
                                "kind": { "const": "signal" }
                            },
                            "required": ["kind"]
                        },
                        "then": {
                            "dependencies": {
                                "avg_mbps": ["peak_mbps"],
                                "peak_mbps": {
                                    "properties":{"avg_mbps":true,"payload_bytes":false,"rate_hz":false,"overhead_factor":false,"bandwidth_mbps":false},
                                    "required":["avg_mbps"]
                                },
                                "payload_bytes": ["rate_hz"],
                                "rate_hz": ["payload_bytes"],
                                "overhead_factor": ["payload_bytes", "rate_hz"],
                                "bandwidth_mbps": {
                                    "properties": {
                                        "payload_bytes": false,
                                        "rate_hz": false,
                                        "overhead_factor": false
                                    }
                                }
                            }
                        }
                    },
                    {
                        "if": {
                            "properties": {
                                "kind": { "const": "service" }
                            },
                            "required": ["kind"]
                        },
                        "then": {
                            "properties": {
                                "data_elements": false,
                                "payload_bytes": false,
                                "rate_hz": false,
                                "overhead_factor": false
                            },
                            "dependencies": {
                                "bandwidth_mbps": {
                                    "properties": {
                                        "avg_mbps": false,
                                        "peak_mbps": false
                                    }
                                }
                            }
                        }
                    }
                ],
                "properties": {
                    "data_elements":{"type":"array","items":{"$ref":"#/definitions/DataElement"}},
                    "tsn_stream": {"type":"object","additionalProperties":false,"required":["stream_id","traffic_class"],
                        "properties":{"stream_id":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},"traffic_class":pcp_def()}},
                    "max_latency_ms": {"type":"number","exclusiveMinimum":0},
                    "priority": pcp_def(),
                    "vlan_id": vlan_id_def(),
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the Interface."
                    },
                    "kind": {
                        "type": "string",
                        "enum": InterfaceKind::VARIANTS,
                        "description": "Communication paradigm: periodic/event 'signal' or service-oriented 'service'."
                    },
                    "producer": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Producer LogicalFunction ID (single source of truth)."
                    },
                    "consumers": {
                        "type": "array",
                        "items": { "$ref": "#/definitions/SlugId" },
                        "description": "Consumer LogicalFunction IDs subscribing to this Interface."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this Interface belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    },
                    "payload_bytes": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Signal payload size in bytes (used with rate_hz to derive bandwidth)."
                    },
                    "rate_hz": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Signal transmission frequency in hertz (Hz)."
                    },
                    "overhead_factor": {
                        "type": "number",
                        "minimum": 1.0,
                        "description": "Protocol framing overhead multiplier (>= 1.0) applied to payload_bytes * rate_hz (defaults to 1.0)."
                    },
                    "bandwidth_mbps": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Explicit bandwidth demand in megabits per second (Mbps)."
                    },
                    "avg_mbps": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Average bandwidth profile in megabits per second (Mbps) for Services or v2 media Signals."
                    },
                    "peak_mbps": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Peak bandwidth profile in megabits per second (Mbps) for Services or v2 media Signals."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the Interface."
                    }
                }
            }
        }
    })
}

fn nodes_schema() -> Value {
    let diag_string_list = |description: &str| {
        json!({
            "type": "array",
            "uniqueItems": true,
            "items": {
                "type": "string",
                "minLength": 1,
                "pattern": NON_EMPTY_TEXT_PATTERN
            },
            "description": description
        })
    };

    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v2/nodes.schema.json",
        "title": "Arction Physical Nodes (physical/nodes/*.yaml)",
        "description": "Physical hardware Nodes, optional ComputePartitions, compute capacity, per-PowerMode power draw, and optional vehicle diagnostics capability.",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "nodes": {
                "type": "array",
                "description": "Hardware Nodes in the vehicle E/E topology.",
                "items": { "$ref": "#/definitions/Node" }
            }
        },
        "definitions": {
            "SlugId": slug_id_def(),
            "ComputeResources": compute_resources_def(),
            "PowerDraw": {
                "type": "object",
                "additionalProperties": false,
                "description": "Electrical consumption for a single PowerMode (specify either power_w or current_a, not both).",
                "properties": {
                    "power_w": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Power consumption in watts (W)."
                    },
                    "current_a": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Electrical current draw in amperes (A) at the Node's operating voltage."
                    }
                },
                "oneOf": [
                    {
                        "required": ["power_w"],
                        "properties": {
                            "power_w": {
                                "type": "number",
                                "minimum": 0.0
                            }
                        }
                    },
                    {
                        "required": ["current_a"],
                        "properties": {
                            "current_a": {
                                "type": "number",
                                "minimum": 0.0
                            }
                        }
                    }
                ]
            },
            "ComputePartition": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name"],
                "description": "Isolated compute resource pool inside a Node (e.g., ADAS SoC, Cockpit SoC, or Safety MCU).",
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the ComputePartition."
                    },
                    "compute_capacity": {
                        "$ref": "#/definitions/ComputeResources",
                        "description": "Compute resource capacity available within this ComputePartition."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the ComputePartition."
                    }
                }
            },
            "CommunicationPort": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id"],
                "description": "Physical or logical CommunicationPort on a hardware Node (e.g., ETH0, P1, CAN0, LIN0).",
                "dependencies": protocol_dependencies(),
                "properties": {
                    "can_fd": can_fd_def(),
                    "ethernet": ethernet_def(EthernetScope::Port),
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Optional short display label for the port (e.g., 'P1', 'ETH0', 'CAN0')."
                    },
                    "technology": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Communication technology of the port (e.g., ethernet, can_fd, can, lin)."
                    },
                    "phy": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Optional physical-layer standard or speed label (e.g., '100BASE-T1', '100BASE-TX', '1000BASE-T1', '2.5GBASE-T1', '10GBASE-T1')."
                    },
                    "max_bandwidth_mbps": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Maximum port bandwidth capacity in megabits per second (Mbps)."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the communication port."
                    }
                }
            },
            "DoIpConfig": {
                "type": "object",
                "additionalProperties": false,
                "required": ["logical_address"],
                "description": "DoIP (ISO 13400) diagnostic addressing and routing activation capability.",
                "properties": {
                    "logical_address": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 65535,
                        "description": "Globally unique 16-bit DoIP logical address (e.g., 0x0E00 for Tester, 0x0100 for Gateway)."
                    },
                    "routing_activation": diag_string_list("Supported DoIP routing activation types (e.g., default, wwh_obd, central_security).")
                }
            },
            "CanTpConfig": {
                "type": "object",
                "additionalProperties": false,
                "minProperties": 1,
                "description": "CAN-TP (ISO 15765-2) diagnostic request and response CAN identifiers.",
                "properties": {
                    "physical_request_id": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 536870911,
                        "description": "Physical UDS request CAN identifier (11-bit or 29-bit)."
                    },
                    "functional_request_id": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 536870911,
                        "description": "Optional functional broadcast UDS request CAN identifier (e.g., 0x7DF)."
                    },
                    "response_id": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 536870911,
                        "description": "Physical UDS response CAN identifier (11-bit or 29-bit)."
                    }
                }
            },
            "UdsConfig": {
                "type": "object",
                "additionalProperties": false,
                "description": "Architecture-level UDS capability catalog (no ECU-internal DID/DTC/Routine data).",
                "properties": {
                    "services": diag_string_list("Supported UDS service identifiers or names (e.g., '0x10', '0x22', '0x27', '0x3E')."),
                    "sessions": diag_string_list("Supported UDS diagnostic sessions (e.g., default, extended, programming)."),
                    "security_levels": diag_string_list("Supported UDS security access levels (e.g., level_1, programming).")
                }
            },
            "ReprogrammingConfig": {
                "type": "object",
                "additionalProperties": false,
                "required": ["image_mb", "max_time_min"],
                "description": "Software reprogramming image size and maximum allowed reprogramming time for Reprogramming Budget analysis.",
                "properties": {
                    "image_mb": {
                        "type": "number",
                        "exclusiveMinimum": 0.0,
                        "description": "Software image size to transfer in megabytes (MB)."
                    },
                    "max_time_min": {
                        "type": "number",
                        "exclusiveMinimum": 0.0,
                        "description": "Maximum allowed reprogramming time in minutes."
                    }
                }
            },
            "NodeDiagnostics": {
                "type": "object",
                "additionalProperties": false,
                "required": ["role"],
                "description": "Optional schema v2 vehicle diagnostics capability block on a hardware Node.",
                "allOf": [
                    {
                        "if": {
                            "type": "object",
                            "required": ["role", "cantp"],
                            "properties": {
                                "role": { "not": { "const": "tester" } },
                                "cantp": { "type": "object" }
                            }
                        },
                        "then": {
                            "type": "object",
                            "properties": {
                                "cantp": {
                                    "type": "object",
                                    "required": ["physical_request_id", "response_id"],
                                    "properties": {
                                        "physical_request_id": { "type": "integer" },
                                        "response_id": { "type": "integer" }
                                    }
                                }
                            }
                        }
                    },
                    {
                        "if": {
                            "type": "object",
                            "required": ["role"],
                            "properties": {
                                "role": { "const": "tester" }
                            }
                        },
                        "then": {
                            "type": "object",
                            "properties": {
                                "reprogramming": false
                            }
                        }
                    }
                ],
                "properties": {
                    "role": {
                        "type": "string",
                        "enum": DiagnosticRole::VARIANTS,
                        "description": "Diagnostic role of this Node: tester (ecu only), gateway, edge, or node."
                    },
                    "doip": {
                        "$ref": "#/definitions/DoIpConfig"
                    },
                    "cantp": {
                        "$ref": "#/definitions/CanTpConfig"
                    },
                    "uds": {
                        "$ref": "#/definitions/UdsConfig"
                    },
                    "reprogramming": {
                        "$ref": "#/definitions/ReprogrammingConfig"
                    }
                }
            },
            "Node": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name", "kind"],
                "allOf": [
                    {
                        "if": {
                            "type": "object",
                            "required": ["diagnostics"],
                            "properties": {
                                "diagnostics": {
                                    "type": "object",
                                    "required": ["role"],
                                    "properties": {
                                        "role": { "const": "tester" }
                                    }
                                }
                            }
                        },
                        "then": {
                            "type": "object",
                            "properties": {
                                "kind": { "const": "ecu" }
                            }
                        }
                    }
                ],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the hardware Node."
                    },
                    "kind": {
                        "type": "string",
                        "enum": NodeKind::VARIANTS,
                        "description": "Hardware classification of the Node."
                    },
                    "parent_node": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional host Node ID when a switch Node is integrated inside a host Node (e.g., ecu)."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this Node belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    },
                    "voltage_v": {
                        "type": "number",
                        "exclusiveMinimum": 0.0,
                        "description": "Nominal operating input voltage of the Node in volts (V)."
                    },
                    "power_draw": {
                        "type": "object",
                        "propertyNames": { "$ref": "#/definitions/SlugId" },
                        "additionalProperties": { "$ref": "#/definitions/PowerDraw" },
                        "description": "Per-PowerMode electrical consumption keyed by declared PowerMode slug."
                    },
                    "compute_capacity": {
                        "$ref": "#/definitions/ComputeResources",
                        "description": "Aggregate or single-pool compute resource capacity of the Node."
                    },
                    "partitions": {
                        "type": "array",
                        "items": { "$ref": "#/definitions/ComputePartition" },
                        "description": "Optional isolated ComputePartitions hosted inside this Node."
                    },
                    "ports": {
                        "type": "array",
                        "items": { "$ref": "#/definitions/CommunicationPort" },
                        "description": "Optional declared communication ports on this Node (including spare/unconnected ports)."
                    },
                    "diagnostics": {
                        "$ref": "#/definitions/NodeDiagnostics",
                        "description": "Optional vehicle diagnostics capability catalog (DoIP, CAN-TP, UDS; schema_version: 2)."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional hardware description."
                    }
                }
            }
        }
    })
}

fn communication_schema() -> Value {
    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v2/communication.schema.json",
        "title":"Arction Communication (communication/*.yaml)",
        "description":"Schema v2 PDUs, CAN/CAN-FD and LIN Frames, LIN ScheduleTables, Ethernet SocketConnections, and SOME/IP & DDS ServiceBindings.",
        "type":"object", "additionalProperties":false,
        "properties":{
            "pdus":{"type":"array","items":{"$ref":"#/definitions/PDU"}},
            "frames":{"type":"array","items":{"$ref":"#/definitions/Frame"}},
            "schedule_tables":{"type":"array","items":{"$ref":"#/definitions/ScheduleTable"}},
            "socket_connections":{"type":"array","items":{"$ref":"#/definitions/SocketConnection"}},
            "service_bindings":{"type":"array","items":{"$ref":"#/definitions/ServiceBinding"}}
        },
        "definitions":{
            "SlugId":slug_id_def(),
            "Frame":{"oneOf":[{"$ref":"#/definitions/CanFrame"},{"$ref":"#/definitions/LinFrame"}]},
            "CanFrame":{
                "type":"object","additionalProperties":false,
                "required":["id","name","network","pdu","length_bytes","can_id","id_format","fd","brs","send_type","transmitter"],
                "properties":{
                    "id":{"$ref":"#/definitions/SlugId"},"name":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
                    "network":{"$ref":"#/definitions/SlugId"},"pdu":{"$ref":"#/definitions/SlugId"},
                    "transmitter":{"$ref":"#/definitions/SlugId"},
                    "can_id":{"type":"integer","minimum":0,"maximum":536870911},
                    "id_format":{"enum":["standard","extended"]},
                    "fd":{"type":"boolean"},"brs":{"type":"boolean"},
                    "length_bytes":{"type":"integer","enum":crate::model::CAN_FD_DLC_LENGTHS},
                    "send_type":{"enum":["cyclic","event","mixed"]},
                    "cycle_ms":{"type":"number","exclusiveMinimum":0},
                    "owner":{"$ref":"#/definitions/SlugId"}
                },
                "allOf":[
                    {"if":{"properties":{"id_format":{"const":"standard"}}},"then":{"properties":{"can_id":{"type":"integer","maximum":2047}}}},
                    {"if":{"properties":{"fd":{"const":false}}},"then":{"properties":{"brs":{"const":false},"length_bytes":{"type":"integer","maximum":crate::model::CAN_CLASSIC_MAX_LENGTH_BYTES}}}},
                    {"if":{"properties":{"send_type":{"enum":["cyclic","mixed"]}}},"then":{"properties":{"cycle_ms":true},"required":["cycle_ms"]}}
                ]
            },
            "LinFrame":{
                "type":"object","additionalProperties":false,
                "required":["id","name","network","pdu","length_bytes","frame_id","publisher"],
                "properties":{
                    "id":{"$ref":"#/definitions/SlugId"},"name":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
                    "network":{"$ref":"#/definitions/SlugId"},"pdu":{"$ref":"#/definitions/SlugId"},
                    "publisher":{"$ref":"#/definitions/SlugId"},
                    "frame_id":{"type":"integer","minimum":0,"maximum":63},
                    "length_bytes":{"type":"integer","minimum":1,"maximum":8},
                    "owner":{"$ref":"#/definitions/SlugId"}
                }
            },
            "ScheduleTable":{
                "type":"object","additionalProperties":false,"required":["id","name","network","slots"],
                "properties":{
                    "id":{"$ref":"#/definitions/SlugId"},"name":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
                    "network":{"$ref":"#/definitions/SlugId"},
                    "owner":{"$ref":"#/definitions/SlugId"},
                    "slots":{"type":"array","minItems":1,"items":{
                        "type":"object","additionalProperties":false,"required":["frame","delay_ms"],
                        "properties":{"frame":{"$ref":"#/definitions/SlugId"},"delay_ms":{"type":"number","exclusiveMinimum":0}}
                    }}
                }
            },
            "PDU":{
                "type":"object","additionalProperties":false,
                "required":["id","name","length_kind"],
                "properties":{
                    "id":{"$ref":"#/definitions/SlugId"},"name":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
                    "owner":{"$ref":"#/definitions/SlugId"},"domain":{"$ref":"#/definitions/SlugId","description":"Legacy field. Ownership follows the producer Domain unless owner is set."},
                    "length_kind":{"enum":["fixed","variable"]},
                    "length_bytes":{"type":"integer","minimum":1},
                    "max_length_bytes":{"type":"integer","minimum":1},
                    "mappings":{"type":"array","items":{"$ref":"#/definitions/SignalMapping"}},
                    "e2e":{"$ref":"#/definitions/Protection"},
                    "secoc":{"$ref":"#/definitions/Protection"}
                },
                "oneOf":[
                    {"properties":{"length_kind":{"const":"fixed"},"length_bytes":true,"max_length_bytes":false},"required":["length_bytes"]},
                    {"properties":{"length_kind":{"const":"variable"},"max_length_bytes":true,"length_bytes":false},"required":["max_length_bytes"]}
                ]
            },
            "SignalMapping":{
                "type":"object","additionalProperties":false,
                "required":["start_bit","byte_order"],
                "properties":{
                    "element":{"$ref":"#/definitions/SlugId"},"interface":{"$ref":"#/definitions/SlugId"},
                    "start_bit":{"type":"integer","minimum":0},
                    "byte_order":{"enum":["little_endian","big_endian"]}
                },
                "oneOf":[{"properties":{"element":true},"required":["element"]},{"properties":{"interface":true},"required":["interface"]}]
            },
            "Protection":{
                "type":"object","additionalProperties":false,"required":["reserved_bits"],
                "properties":{"reserved_bits":{"type":"integer","minimum":0}}
            },
            "L4Port":{
                "oneOf":[
                    {"type":"integer","minimum":1,"maximum":65535},
                    {"const":"dynamic"}
                ],
                "description":"Fixed L4 port (1..65535) or 'dynamic' for client/sender endpoints."
            },
            "Listener":{
                "type":"object","properties":{"l4_port":{"type":"integer"}}
            },
            "SocketEndpoint":{
                "type":"object","additionalProperties":false,
                "required":["node","ip","l4_port"],
                "properties":{
                    "node":{"$ref":"#/definitions/SlugId"},
                    "ip":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
                    "l4_port":{"$ref":"#/definitions/L4Port"}
                }
            },
            "TcpConfig":{
                "type":"object","additionalProperties":false,
                "properties":{
                    "role":{"type":"string","enum":crate::model::TcpRole::VARIANTS},
                    "connection":{"type":"string","enum":crate::model::TcpConnectionMode::VARIANTS},
                    "overhead_factor":{"type":"number","minimum":1.0}
                }
            },
            "SocketConnection":{
                "type":"object","additionalProperties":false,
                "required":["id","name","protocol","pdus","provider","consumers"],
                "properties":{
                    "id":{"$ref":"#/definitions/SlugId"},
                    "name":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
                    "protocol":{"type":"string","enum":crate::model::SocketProtocol::VARIANTS},
                    "network":{"$ref":"#/definitions/SlugId"},
                    "vlan_id":vlan_id_def(),
                    "priority":pcp_def(),
                    "pdus":{"type":"array","minItems":1,"uniqueItems":true,"items":{"$ref":"#/definitions/SlugId"}},
                    "provider":{"$ref":"#/definitions/SocketEndpoint"},
                    "consumers":{"type":"array","minItems":1,"items":{"$ref":"#/definitions/SocketEndpoint"}},
                    "tcp":{"$ref":"#/definitions/TcpConfig"},
                    "owner":{"$ref":"#/definitions/SlugId"}
                },
                "allOf":[
                    {"if":{"properties":{"protocol":{"const":"udp"}}},"then":{"properties":{"tcp":false}}},
                    {
                        "if":{"properties":{
                            "protocol":{"const":"tcp"},
                            "tcp":{"type":"object","properties":{"role":{"const":"server"}}}
                        }},
                        "then":{"properties":{"provider":{"$ref":"#/definitions/Listener"}}},
                        "else":{"properties":{"consumers":{"type":"array","items":{"$ref":"#/definitions/Listener"}}}}
                    }
                ]
            },
            "ServiceEndpoint": service_endpoint_def(),
            "SomeIpSdConfig": someip_sd_def(),
            "SomeIpMethod": someip_method_def(),
            "SomeIpEvent": someip_event_def(),
            "SomeIpField": someip_field_def(),
            "SomeIpEventgroup": someip_eventgroup_def(),
            "SomeIpConfig": someip_config_def(),
            "DdsQos": dds_qos_def(),
            "DdsReaderQos": dds_reader_qos_def(),
            "DdsTopic": dds_topic_def(),
            "DdsConfig": dds_config_def(),
            "ServiceBinding": service_binding_def()
        }
    })
}

fn service_endpoint_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["node","ip","l4_port","l4_protocol"],
        "properties":{
            "node":{"$ref":"#/definitions/SlugId"},
            "ip":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "l4_port":{"$ref":"#/definitions/L4Port"},
            "l4_protocol":{"type":"string","enum":crate::model::SocketProtocol::VARIANTS},
            "major_version":{"type":"integer","minimum":0,"maximum":255}
        }
    })
}

fn someip_sd_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "properties":{
            "multicast_ip":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "port":{"type":"integer","minimum":1,"maximum":65535},
            "ttl_s":{"type":"integer","minimum":0,"maximum":4294967295u64},
            "initial_delay_ms":{"type":"number","minimum":0.0},
            "cyclic_offer_ms":{"type":"number","exclusiveMinimum":0.0}
        }
    })
}

fn someip_method_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["id","name"],
        "properties":{
            "id":{"type":"integer","minimum":0,"maximum":32767},
            "name":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "kind":{"type":"string","enum":crate::model::SomeIpMethodKind::VARIANTS},
            "avg_mbps":{"type":"number","minimum":0.0},
            "peak_mbps":{"type":"number","minimum":0.0}
        }
    })
}

fn someip_event_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["id","name"],
        "properties":{
            "id":{"type":"integer","minimum":32768,"maximum":65535},
            "name":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "avg_mbps":{"type":"number","minimum":0.0},
            "peak_mbps":{"type":"number","minimum":0.0}
        }
    })
}

fn someip_field_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["name"],
        "anyOf":[
            {"properties":{"getter_id":true},"required":["getter_id"]},
            {"properties":{"setter_id":true},"required":["setter_id"]},
            {"properties":{"notifier_id":true},"required":["notifier_id"]}
        ],
        "properties":{
            "name":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "getter_id":{"type":"integer","minimum":0,"maximum":32767},
            "setter_id":{"type":"integer","minimum":0,"maximum":32767},
            "notifier_id":{"type":"integer","minimum":32768,"maximum":65535},
            "avg_mbps":{"type":"number","minimum":0.0},
            "peak_mbps":{"type":"number","minimum":0.0}
        }
    })
}

fn someip_eventgroup_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["id","name","events"],
        "dependencies":{"multicast_port":["multicast_ip"]},
        "properties":{
            "id":{"type":"integer","minimum":0,"maximum":65535},
            "name":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "events":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"integer","minimum":32768,"maximum":65535}},
            "multicast_ip":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "multicast_port":{"type":"integer","minimum":1,"maximum":65535}
        }
    })
}

fn someip_config_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["service_id","instance_id","major_version","minor_version","transport"],
        "properties":{
            "service_id":{"type":"integer","minimum":0,"maximum":65535},
            "instance_id":{"type":"integer","minimum":0,"maximum":65535},
            "major_version":{"type":"integer","minimum":0,"maximum":255},
            "minor_version":{"type":"integer","minimum":0,"maximum":4294967295u64},
            "transport":{"type":"string","enum":crate::model::SomeIpTransport::VARIANTS},
            "sd":{"$ref":"#/definitions/SomeIpSdConfig"},
            "methods":{"type":"array","items":{"$ref":"#/definitions/SomeIpMethod"}},
            "events":{"type":"array","items":{"$ref":"#/definitions/SomeIpEvent"}},
            "fields":{"type":"array","items":{"$ref":"#/definitions/SomeIpField"}},
            "eventgroups":{"type":"array","items":{"$ref":"#/definitions/SomeIpEventgroup"}}
        }
    })
}

fn dds_qos_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["reliability","durability"],
        "allOf":[
            {"if":{"required":["history"],"properties":{"history":{"const":"keep_all"}}},"then":{"properties":{"depth":false}}}
        ],
        "properties":{
            "reliability":{"type":"string","enum":crate::model::DdsReliability::VARIANTS},
            "durability":{"type":"string","enum":crate::model::DdsDurability::VARIANTS},
            "history":{"type":"string","enum":crate::model::DdsHistory::VARIANTS},
            "depth":{"type":"integer","minimum":1,"maximum":4294967295u64},
            "deadline_ms":{"type":"number","exclusiveMinimum":0.0},
            "latency_budget_ms":{"type":"number","minimum":0.0}
        }
    })
}

fn dds_reader_qos_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["node","qos"],
        "properties":{
            "node":{"$ref":"#/definitions/SlugId"},
            "qos":{"$ref":"#/definitions/DdsQos"}
        }
    })
}

fn dds_topic_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["name","type_name","qos"],
        "properties":{
            "name":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "type_name":{"type":"string","minLength":1,"pattern":NON_EMPTY_TEXT_PATTERN},
            "qos":{"$ref":"#/definitions/DdsQos"},
            "readers":{"type":"array","items":{"$ref":"#/definitions/DdsReaderQos"}},
            "avg_mbps":{"type":"number","minimum":0.0},
            "peak_mbps":{"type":"number","minimum":0.0}
        }
    })
}

fn dds_config_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["domain_id","topics"],
        "properties":{
            "domain_id":{"type":"integer","minimum":0,"maximum":232},
            "topics":{"type":"array","minItems":1,"items":{"$ref":"#/definitions/DdsTopic"}}
        }
    })
}

fn service_binding_def() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["id","name","interface","protocol","provider","consumers"],
        "properties":{
            "id":{"$ref":"#/definitions/SlugId"},
            "name":{"type":"string","pattern":NON_EMPTY_TEXT_PATTERN},
            "interface":{"$ref":"#/definitions/SlugId"},
            "protocol":{"type":"string","enum":crate::model::ServiceProtocol::VARIANTS},
            "network":{"$ref":"#/definitions/SlugId"},
            "vlan_id":vlan_id_def(),
            "priority":pcp_def(),
            "provider":{"allOf":[{"$ref":"#/definitions/ServiceEndpoint"},{"$ref":"#/definitions/Listener"}]},
            "consumers":{"type":"array","minItems":1,"items":{"$ref":"#/definitions/ServiceEndpoint"}},
            "someip":{"$ref":"#/definitions/SomeIpConfig"},
            "dds":{"$ref":"#/definitions/DdsConfig"},
            "owner":{"$ref":"#/definitions/SlugId"}
        },
        "allOf":[
            {"if":{"properties":{"protocol":{"const":"someip"}}},"then":{"properties":{"someip":true,"dds":false},"required":["someip"]}},
            {
                "if":{"properties":{"protocol":{"const":"dds"}}},
                "then":{
                    "properties":{
                        "dds":true,
                        "someip":false,
                        "provider":{"type":"object","properties":{"major_version":false}},
                        "consumers":{"type":"array","items":{"type":"object","properties":{"major_version":false}}}
                    },
                    "required":["dds"]
                }
            }
        ]
    })
}

fn networks_schema() -> Value {
    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v2/networks.schema.json",
        "title": "Arction Communication Topology (physical/networks/*.yaml)",
        "description": "Communication Networks (Ethernet, CAN-FD, CAN, LIN) and physical/logical Links connecting Nodes. Define schema v2 PDUs separately in communication/.",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "networks": {
                "type": "array",
                "description": "Shared communication mediums or backbones carrying routed Interfaces.",
                "items": { "$ref": "#/definitions/Network" }
            },
            "links": {
                "type": "array",
                "description": "Communication Links attaching Nodes to a Network or directly to another Node.",
                "items": { "$ref": "#/definitions/Link" }
            }
        },
        "definitions": {
            "SlugId": slug_id_def(),
            "Network": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name"],
                "dependencies": protocol_dependencies(),
                "properties": {
                    "can_fd": can_fd_def(),
                    "ethernet": ethernet_def(EthernetScope::Network),
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the Network."
                    },
                    "technology": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Network technology (e.g., ethernet, automotive_ethernet_10g, can_fd, can, lin)."
                    },
                    "topology": {
                        "type": "string",
                        "enum": NetworkTopology::VARIANTS,
                        "description": "Optional communication topology of the Network (bus, switched, or point_to_point). Inferred from technology when omitted."
                    },
                    "max_bandwidth_mbps": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Maximum bandwidth capacity of the Network in megabits per second (Mbps)."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this Network belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the Network."
                    }
                }
            },
            "Link": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name", "from_node"],
                "dependencies": {
                    "to_port": ["to_node"]
                },
                "anyOf": [
                    {
                        "required": ["to_node"],
                        "properties": {
                            "to_node": { "$ref": "#/definitions/SlugId" }
                        }
                    },
                    {
                        "required": ["network"],
                        "properties": {
                            "network": { "$ref": "#/definitions/SlugId" }
                        }
                    }
                ],
                "properties": {
                    "ethernet": ethernet_def(EthernetScope::Link),
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the Link."
                    },
                    "from_node": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Origin Node ID for this Link."
                    },
                    "from_port": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional CommunicationPort ID on from_node."
                    },
                    "to_node": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Destination Node ID for a point-to-point Link."
                    },
                    "to_port": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional CommunicationPort ID on to_node (valid only when to_node is specified)."
                    },
                    "network": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Attached Network ID for a Node-to-Network link (or underlying Network for a point-to-point Link)."
                    },
                    "max_bandwidth_mbps": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Maximum link speed in megabits per second (Mbps)."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this Link belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the Link."
                    }
                }
            }
        }
    })
}

fn power_schema() -> Value {
    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v1/power.schema.json",
        "title": "Arction Power Topology (physical/power/*.yaml)",
        "description": "Vehicle PowerRails (voltage domains) and cascading or redundant PowerChannels feeding Nodes.",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "power_rails": {
                "type": "array",
                "description": "Vehicle voltage domains and primary supply buses (e.g., 12V, 48V).",
                "items": { "$ref": "#/definitions/PowerRail" }
            },
            "power_channels": {
                "type": "array",
                "description": "Protected power distribution paths (fuses, eFuses, DC-DC outputs) supplying downstream Nodes.",
                "items": { "$ref": "#/definitions/PowerChannel" }
            }
        },
        "definitions": {
            "SlugId": slug_id_def(),
            "PowerLimit": power_limit_def(),
            "PowerRail": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name", "voltage_v"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the PowerRail."
                    },
                    "voltage_v": {
                        "type": "number",
                        "exclusiveMinimum": 0.0,
                        "description": "Nominal rail voltage in volts (V)."
                    },
                    "max_current_a": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Maximum rail current capacity in amperes (A)."
                    },
                    "max_power_w": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Maximum rail power capacity in watts (W)."
                    },
                    "mode_limits": {
                        "type": "object",
                        "propertyNames": { "$ref": "#/definitions/SlugId" },
                        "additionalProperties": { "$ref": "#/definitions/PowerLimit" },
                        "description": "Per-PowerMode capacity overrides (e.g., sleep quiescent dark-current limits)."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this PowerRail belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the PowerRail."
                    }
                }
            },
            "PowerChannel": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "name", "source"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "name": {
                        "type": "string",
                        "minLength": 1,
                        "pattern": NON_EMPTY_TEXT_PATTERN,
                        "description": "Human-readable name of the PowerChannel."
                    },
                    "source": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Upstream PowerRail ID or intermediate Node ID feeding this PowerChannel."
                    },
                    "targets": {
                        "type": "array",
                        "items": { "$ref": "#/definitions/SlugId" },
                        "description": "Downstream Node IDs supplied by this PowerChannel."
                    },
                    "voltage_v": {
                        "type": "number",
                        "exclusiveMinimum": 0.0,
                        "description": "Output voltage in volts (V); set alongside efficiency when stepping voltage via DC-DC conversion."
                    },
                    "max_current_a": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Maximum protected channel current in amperes (A)."
                    },
                    "max_power_w": {
                        "type": "number",
                        "minimum": 0.0,
                        "description": "Maximum channel power capacity in watts (W)."
                    },
                    "mode_limits": {
                        "type": "object",
                        "propertyNames": { "$ref": "#/definitions/SlugId" },
                        "additionalProperties": { "$ref": "#/definitions/PowerLimit" },
                        "description": "Per-PowerMode capacity overrides (e.g., sleep dark-current limits)."
                    },
                    "efficiency": {
                        "type": "number",
                        "exclusiveMinimum": 0.0,
                        "maximum": 1.0,
                        "description": "Conversion efficiency in (0.0, 1.0] applied when rolling downstream power up to the source."
                    },
                    "share_ratio": {
                        "type": "number",
                        "minimum": 0.0,
                        "maximum": 1.0,
                        "description": "Explicit load share ratio in [0.0, 1.0] for multi-fed redundant Nodes (omitting uses N-1 100% sizing)."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this PowerChannel belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional description of the PowerChannel."
                    }
                }
            }
        }
    })
}

fn allocations_schema() -> Value {
    json!({
        "$schema": JSON_SCHEMA_DRAFT_07,
        "$id": "https://arction.dev/schemas/v2/allocations.schema.json",
        "title": "Arction Allocations (allocations/*.yaml)",
        "description": "Single-source-of-truth Allocations allocating LogicalFunctions to Nodes/ComputePartitions, explicit Interface routes, and optional DiagnosticRoutes.",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "function_allocations": {
                "type": "array",
                "description": "Allocations placing LogicalFunctions onto physical Nodes or ComputePartitions.",
                "items": { "$ref": "#/definitions/FunctionAllocation" }
            },
            "interface_routes": {
                "type": "array",
                "description": "Explicit single-hop or multi-hop Network/Link paths overriding shortest-path inference for Interfaces.",
                "items": { "$ref": "#/definitions/InterfaceRoute" }
            },
            "diagnostic_routes": {
                "type": "array",
                "description": "Optional explicit single-hop or multi-hop Network/Link paths from a diagnostic Tester Node to a target Node (schema_version: 2).",
                "items": { "$ref": "#/definitions/DiagnosticRoute" }
            }
        },
        "definitions": {
            "SlugId": slug_id_def(),
            "FunctionAllocation": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "function", "node"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "function": {
                        "$ref": "#/definitions/SlugId",
                        "description": "LogicalFunction ID being allocated."
                    },
                    "node": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Target hardware Node ID."
                    },
                    "partition": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Target ComputePartition ID (required when the target Node declares partitions)."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this Allocation belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    }
                }
            },
            "InterfaceRoute": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "interface", "path"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "interface": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Interface ID whose communication path is explicitly routed."
                    },
                    "frer": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["replication_node", "elimination_node", "max_differential_delay_us", "sequence_recovery"],
                        "properties": {
                            "replication_node": {"$ref": "#/definitions/SlugId"},
                            "elimination_node": {"$ref": "#/definitions/SlugId"},
                            "max_differential_delay_us": {"type": "integer", "minimum": 1, "maximum": 4294967295u64},
                            "sequence_recovery": {
                                "type": "object",
                                "additionalProperties": false,
                                "required": ["algorithm", "history_length", "reset_timeout_ms"],
                                "properties": {
                                    "algorithm": {"type":"string", "enum": ["vector", "match"]},
                                    "history_length": {"type": "integer", "minimum": 1, "maximum": 4294967295u64},
                                    "reset_timeout_ms": {"type": "integer", "minimum": 1, "maximum": 4294967295u64}
                                }
                            }
                        }
                    },
                    "redundant_paths":{"type":"array","items":{"type":"array","minItems":1,"items":{"$ref":"#/definitions/SlugId"}}},
                    "shared_points":{"type":"array","items":{"$ref":"#/definitions/SlugId"}},
                    "path": {
                        "type": "array",
                        "minItems": 1,
                        "items": { "$ref": "#/definitions/SlugId" },
                        "description": "Ordered non-empty sequence of Network and/or Link IDs traversed from producer Node to consumer Node."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Domain ID this InterfaceRoute belongs to."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the Domain default_owner."
                    }
                }
            },
            "DiagnosticRoute": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "tester", "target", "path"],
                "properties": {
                    "id": { "$ref": "#/definitions/SlugId" },
                    "tester": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Diagnostic Tester Node ID (must be an 'ecu' Node with diagnostics.role 'tester')."
                    },
                    "target": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Target Node ID declaring a non-tester diagnostics block."
                    },
                    "path": {
                        "type": "array",
                        "minItems": 1,
                        "items": { "$ref": "#/definitions/SlugId" },
                        "description": "Ordered non-empty sequence of Network and/or Link IDs traversed from Tester to target Node."
                    },
                    "domain": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Legacy field. Ownership follows the target Node's Domain unless owner is set."
                    },
                    "owner": {
                        "$ref": "#/definitions/SlugId",
                        "description": "Optional explicit Owner Team ID overriding the inherited Domain default_owner."
                    }
                }
            }
        }
    })
}

fn can_fd_def() -> Value {
    json!({
        "type":"object", "additionalProperties":false,
        "required":["arbitration_bitrate_kbps","data_bitrate_kbps"],
        "properties":{
            "arbitration_bitrate_kbps":{"type":"number","exclusiveMinimum":0},
            "data_bitrate_kbps":{"type":"number","exclusiveMinimum":0}
        }
    })
}

fn vlan_id_def() -> Value {
    json!({"type":"integer","minimum":1,"maximum":4094})
}

fn pcp_def() -> Value {
    json!({"type":"integer","minimum":0,"maximum":7})
}

fn protocol_dependencies() -> Value {
    json!({
        "can_fd": { "required": ["technology"], "properties": { "technology": {"type":"string","pattern":"^[Cc][Aa][Nn][_-]?[Ff][Dd]$"} } },
        "ethernet": { "required": ["technology"], "properties": { "technology": {"type":"string","pattern":"[Ee][Tt][Hh][Ee][Rr][Nn][Ee][Tt]|^[Ee][Tt][Hh]$"} } }
    })
}

enum EthernetScope {
    Network,
    Port,
    Link,
}

fn ethernet_def(scope: EthernetScope) -> Value {
    let name = json!({"type":"string","pattern":NON_EMPTY_TEXT_PATTERN});
    let vid_list = json!({"type":"array", "uniqueItems":true, "items":vlan_id_def()});
    let mut props = json!({
        "queues":{"type":"array","items":{
            "type":"object","additionalProperties":false,"required":["id"],
            "properties":{"id":pcp_def(),"name":name,"vlan_id":vlan_id_def()}
        }}
    });
    match scope {
        EthernetScope::Network => {
            props["gptp"] = json!({"type":"object","additionalProperties":false,"required":["domain","grandmaster_node"],
                "properties":{"domain":{"type":"integer","minimum":0,"maximum":255},"grandmaster_node":{"$ref":"#/definitions/SlugId"}}});
            props["vlans"] = json!({"type":"array","items":{
                "type":"object","additionalProperties":false,"required":["id"],
                "properties":{
                    "id":vlan_id_def(),
                    "name":name,
                    "subnet":{
                        "type":"string",
                        "minLength":1,
                        "pattern":NON_EMPTY_TEXT_PATTERN,
                        "description":"Optional CIDR subnet declared for this Ethernet VLAN (e.g. 10.10.0.0/24)."
                    }
                }
            }})
        }
        EthernetScope::Port => {
            props["vlan_network"] = json!({"$ref":"#/definitions/SlugId"});
            props["gptp_role"] = json!({"enum":["master","slave","passive"]});
            let time = json!({"type":"integer","minimum":0,"maximum":u32::MAX});
            props["tsn"] = json!({"type":"object","additionalProperties":false,"properties":{
                "qbv":{"type":"object","additionalProperties":false,"required":["cycle_us","gates"],"properties":{
                    "cycle_us":{"type":"integer","minimum":1,"maximum":u32::MAX},
                    "gates":{"type":"array","minItems":1,"items":{"type":"object","additionalProperties":false,
                        "required":["queue","open_us","close_us"],"properties":{"queue":pcp_def(),"open_us":time,"close_us":time}}}
                }},
                "cbs":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["queue","idle_slope_pct"],
                    "properties":{"queue":pcp_def(),"idle_slope_pct":{"type":"number","minimum":0,"maximum":100}}}}
            }});
            props["pvid"] = vlan_id_def();
            props["tagged_vlans"] = vid_list;
        }
        EthernetScope::Link => props["allowed_vlans"] = vid_list,
    }
    json!({"type":"object", "additionalProperties":false, "properties":props})
}
