use super::{InitProjectRequest, InitTemplate};
use crate::model::{
    AllocationsFile, ComputeResources, Domain, FunctionAllocation, Interface, InterfaceKind, Link,
    LogicalFile, LogicalFunction, Network, NetworksFile, Node, NodeKind, NodesFile, PowerChannel,
    PowerDraw, PowerFile, PowerRail, Team,
};
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
struct DefaultOwnership {
    domain: Option<String>,
    owner: Option<String>,
}

pub(super) struct ProjectLayers {
    pub logical: LogicalFile,
    pub nodes: NodesFile,
    pub networks: NetworksFile,
    pub power: PowerFile,
    pub allocations: AllocationsFile,
}

pub(super) fn default_teams() -> Vec<Team> {
    vec![Team {
        id: "team-architecture".to_string(),
        name: "E/E Architecture Team".to_string(),
        github_team: Some("@org/ee-architecture".to_string()),
        email: None,
        description: Some("Vehicle E/E architecture governance and platform team".to_string()),
    }]
}

pub(super) fn default_domains(teams: &[Team]) -> Vec<Domain> {
    vec![Domain {
        id: "domain-platform".to_string(),
        name: "Platform".to_string(),
        default_owner: teams.first().map(|t| t.id.clone()),
        description: Some("Core vehicle E/E platform domain".to_string()),
    }]
}

pub(super) fn build_layers(
    request: &InitProjectRequest,
    teams: &[Team],
    domains: &[Domain],
    power_modes: &[String],
) -> ProjectLayers {
    match request.template {
        InitTemplate::Blank => ProjectLayers {
            logical: LogicalFile::default(),
            nodes: NodesFile {
                nodes: request.nodes.clone().unwrap_or_default(),
            },
            networks: NetworksFile {
                networks: request.networks.clone().unwrap_or_default(),
                links: Vec::new(),
            },
            power: PowerFile {
                power_rails: request.power_rails.clone().unwrap_or_default(),
                power_channels: Vec::new(),
            },
            allocations: AllocationsFile::default(),
        },
        InitTemplate::Minimal => build_minimal_layers(request, teams, domains, power_modes),
    }
}

fn default_entity_ownership(teams: &[Team], domains: &[Domain]) -> DefaultOwnership {
    if let Some(dom) = domains.iter().find(|d| d.default_owner.is_some()) {
        return DefaultOwnership {
            domain: Some(dom.id.clone()),
            owner: None,
        };
    }
    if let Some(dom) = domains.first() {
        return DefaultOwnership {
            domain: Some(dom.id.clone()),
            owner: teams.first().map(|t| t.id.clone()),
        };
    }
    DefaultOwnership {
        domain: None,
        owner: teams.first().map(|t| t.id.clone()),
    }
}

fn starter_power_draw(power_modes: &[String], scale: f64) -> BTreeMap<String, PowerDraw> {
    let mut map = BTreeMap::new();
    for mode in power_modes {
        let base_w = match mode.as_str() {
            "sleep" => 0.2,
            "standby" => 4.0,
            "normal" => 25.0,
            "peak" => 45.0,
            _ => 15.0,
        };
        map.insert(
            mode.clone(),
            PowerDraw {
                power_w: Some((base_w * scale * 100.0).round() / 100.0),
                current_a: None,
            },
        );
    }
    map
}

fn build_minimal_layers(
    request: &InitProjectRequest,
    teams: &[Team],
    domains: &[Domain],
    power_modes: &[String],
) -> ProjectLayers {
    let ownership = default_entity_ownership(teams, domains);

    let nodes = request.nodes.clone().unwrap_or_else(|| {
        vec![
            Node {
                id: "node-ccu".to_string(),
                name: "Central Compute Unit".to_string(),
                kind: NodeKind::Ecu,
                parent_node: None,
                domain: ownership.domain.clone(),
                owner: ownership.owner.clone(),
                voltage_v: Some(12.0),
                power_draw: starter_power_draw(power_modes, 1.0),
                compute_capacity: Some(ComputeResources {
                    cpu_cores: Some(8.0),
                    ram_mb: Some(8192.0),
                    flash_mb: Some(32768.0),
                    npu_tops: None,
                }),
                partitions: Vec::new(),
                ports: Vec::new(),
                diagnostics: None,
                description: Some("Primary vehicle central compute Node".to_string()),
            },
            Node {
                id: "node-zone-front".to_string(),
                name: "Front Zone Controller".to_string(),
                kind: NodeKind::Ecu,
                parent_node: None,
                domain: ownership.domain.clone(),
                owner: ownership.owner.clone(),
                voltage_v: Some(12.0),
                power_draw: starter_power_draw(power_modes, 0.4),
                compute_capacity: Some(ComputeResources {
                    cpu_cores: Some(2.0),
                    ram_mb: Some(512.0),
                    flash_mb: Some(4096.0),
                    npu_tops: None,
                }),
                partitions: Vec::new(),
                ports: Vec::new(),
                diagnostics: None,
                description: Some("Front zonal gateway and I/O controller Node".to_string()),
            },
        ]
    });

    let networks = request.networks.clone().unwrap_or_else(|| {
        vec![Network {
            can_fd: None,
            ethernet: None,
            id: "net-canfd-front".to_string(),
            name: "Front CAN-FD Bus".to_string(),
            technology: Some("can_fd".to_string()),
            topology: None,
            max_bandwidth_mbps: Some(5.0),
            domain: ownership.domain.clone(),
            owner: ownership.owner.clone(),
            description: Some("Starter front-zone shared CAN-FD bus".to_string()),
        }]
    });

    let power_rails = request.power_rails.clone().unwrap_or_else(|| {
        vec![PowerRail {
            id: "rail-12v".to_string(),
            name: "12V Primary Power Rail".to_string(),
            voltage_v: 12.0,
            max_current_a: Some(100.0),
            max_power_w: None,
            mode_limits: BTreeMap::new(),
            domain: ownership.domain.clone(),
            owner: ownership.owner.clone(),
            description: Some("Primary 12V vehicle electrical supply rail".to_string()),
        }]
    });

    let links = build_starter_links(&nodes, &ownership);
    let power_channels = build_starter_power_channels(&nodes, &power_rails, &ownership);
    let (functions, interfaces, function_allocations) =
        build_starter_logical_and_allocations(&nodes, &ownership);

    ProjectLayers {
        logical: LogicalFile {
            functions,
            interfaces,
        },
        nodes: NodesFile { nodes },
        networks: NetworksFile { networks, links },
        power: PowerFile {
            power_rails,
            power_channels,
        },
        allocations: AllocationsFile {
            function_allocations,
            interface_routes: Vec::new(),
            diagnostic_routes: Vec::new(),
        },
    }
}

fn select_starter_node_pair(nodes: &[Node]) -> Option<(&Node, Option<&Node>)> {
    let primary = nodes
        .iter()
        .find(|n| n.id == "node-ccu")
        .or_else(|| nodes.first())?;
    let secondary = nodes
        .iter()
        .find(|n| n.id == "node-zone-front" && n.id != primary.id)
        .or_else(|| nodes.iter().find(|n| n.id != primary.id));
    Some((primary, secondary))
}

fn build_starter_links(nodes: &[Node], ownership: &DefaultOwnership) -> Vec<Link> {
    let Some((from_node, Some(to_node))) = select_starter_node_pair(nodes) else {
        return Vec::new();
    };

    vec![Link {
        ethernet: None,
        id: "link-ccu-zone-front".to_string(),
        name: format!("{} to {} Link", from_node.name, to_node.name),
        from_node: from_node.id.clone(),
        from_port: None,
        to_node: Some(to_node.id.clone()),
        to_port: None,
        network: None,
        max_bandwidth_mbps: Some(1000.0),
        domain: ownership.domain.clone(),
        owner: ownership.owner.clone(),
        description: Some("Starter point-to-point Ethernet link between physical Nodes".to_string()),
    }]
}

fn build_starter_power_channels(
    nodes: &[Node],
    power_rails: &[PowerRail],
    ownership: &DefaultOwnership,
) -> Vec<PowerChannel> {
    let compatible_for_rail = |rail: &PowerRail| -> Vec<&Node> {
        nodes
            .iter()
            .filter(|n| {
                n.voltage_v
                    .map(|v| (v - rail.voltage_v).abs() <= 1e-6)
                    .unwrap_or(true)
            })
            .collect()
    };

    let selected = power_rails
        .iter()
        .find(|r| r.id == "rail-12v")
        .into_iter()
        .chain(power_rails.iter().filter(|r| r.id != "rail-12v"))
        .find_map(|rail| {
            let compatible = compatible_for_rail(rail);
            if compatible.is_empty() {
                None
            } else {
                Some((rail, compatible))
            }
        });

    let Some((rail, compatible_nodes)) = selected else {
        return Vec::new();
    };

    let max_mode_current_a = estimate_peak_current_a(&compatible_nodes, rail.voltage_v);
    let max_current_a = (max_mode_current_a * 2.0).ceil().max(40.0);

    vec![PowerChannel {
        id: "pwr-ch-main".to_string(),
        name: "Primary Compute & Zone Channel".to_string(),
        source: rail.id.clone(),
        targets: compatible_nodes.iter().map(|n| n.id.clone()).collect(),
        voltage_v: Some(rail.voltage_v),
        max_current_a: Some(max_current_a),
        max_power_w: None,
        mode_limits: BTreeMap::new(),
        efficiency: None,
        share_ratio: None,
        domain: ownership.domain.clone(),
        owner: ownership.owner.clone(),
        description: Some("Protected supply channel supplying starter Nodes".to_string()),
    }]
}

fn estimate_peak_current_a(nodes: &[&Node], rail_voltage_v: f64) -> f64 {
    if !rail_voltage_v.is_finite() || rail_voltage_v <= 0.0 {
        return 0.0;
    }
    let mut per_mode_a: BTreeMap<&str, f64> = BTreeMap::new();
    for node in nodes {
        for (mode, draw) in &node.power_draw {
            let current = match (draw.current_a, draw.power_w) {
                (Some(i), _) if i.is_finite() && i >= 0.0 => i,
                (None, Some(w)) if w.is_finite() && w >= 0.0 => w / rail_voltage_v,
                _ => 0.0,
            };
            *per_mode_a.entry(mode.as_str()).or_insert(0.0) += current;
        }
    }
    per_mode_a.values().copied().fold(0.0, f64::max)
}

fn clamp_starter_dimension(default_val: f64, capacity: Option<f64>) -> Option<f64> {
    match capacity {
        Some(cap) if cap.is_finite() && cap > 0.0 => {
            let safe_limit = (cap * 0.25 * 100.0).floor() / 100.0;
            let chosen = default_val.min(safe_limit);
            if chosen > 0.0 {
                Some(chosen)
            } else {
                Some(cap * 0.1)
            }
        }
        Some(_) => None,
        None => Some(default_val),
    }
}

fn min_effective_capacity(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn build_starter_compute_demand(
    node: &Node,
    function_count: f64,
    default_cpu: f64,
    default_ram_mb: f64,
    default_flash_mb: f64,
) -> (Option<String>, Option<ComputeResources>) {
    let (partition_id, part_cap) = match node.partitions.first() {
        Some(part) => (Some(part.id.clone()), part.compute_capacity.as_ref()),
        None => (None, None),
    };
    let node_cap = node.compute_capacity.as_ref();

    // Local functions share the same node and (when present) partition.
    let per_function =
        |partition, node| min_effective_capacity(partition, node).map(|cap| cap / function_count);
    let demand = ComputeResources {
        cpu_cores: clamp_starter_dimension(
            default_cpu,
            per_function(
                part_cap.and_then(|c| c.cpu_cores),
                node_cap.and_then(|c| c.cpu_cores),
            ),
        ),
        ram_mb: clamp_starter_dimension(
            default_ram_mb,
            per_function(
                part_cap.and_then(|c| c.ram_mb),
                node_cap.and_then(|c| c.ram_mb),
            ),
        ),
        flash_mb: clamp_starter_dimension(
            default_flash_mb,
            per_function(
                part_cap.and_then(|c| c.flash_mb),
                node_cap.and_then(|c| c.flash_mb),
            ),
        ),
        npu_tops: None,
    };
    let compute_demand = if demand.cpu_cores.is_some()
        || demand.ram_mb.is_some()
        || demand.flash_mb.is_some()
    {
        Some(demand)
    } else {
        None
    };

    (partition_id, compute_demand)
}

fn build_starter_logical_and_allocations(
    nodes: &[Node],
    ownership: &DefaultOwnership,
) -> (Vec<LogicalFunction>, Vec<Interface>, Vec<FunctionAllocation>) {
    let Some((primary_node, secondary_node)) = select_starter_node_pair(nodes) else {
        return (Vec::new(), Vec::new(), Vec::new());
    };

    let function_count = if secondary_node.is_some() { 2.0 } else { 1.0 };
    let (primary_partition, primary_demand) =
        build_starter_compute_demand(primary_node, function_count, 1.0, 512.0, 1024.0);

    let mut functions = vec![LogicalFunction {
        id: "fn-vehicle-control".to_string(),
        name: "Vehicle Control".to_string(),
        domain: ownership.domain.clone(),
        owner: ownership.owner.clone(),
        compute_demand: primary_demand,
        description: Some("Starter core vehicle control LogicalFunction".to_string()),
    }];

    let mut allocations = vec![FunctionAllocation {
        id: "alloc-fn-vehicle-control".to_string(),
        function: "fn-vehicle-control".to_string(),
        node: primary_node.id.clone(),
        partition: primary_partition,
        domain: ownership.domain.clone(),
        owner: ownership.owner.clone(),
    }];

    let consumer_id = if secondary_node.is_some() {
        let (zonal_partition, zonal_demand) =
            build_starter_compute_demand(primary_node, function_count, 0.25, 64.0, 256.0);
        functions.push(LogicalFunction {
            id: "fn-front-zone-io".to_string(),
            name: "Front Zone I/O".to_string(),
            domain: ownership.domain.clone(),
            owner: ownership.owner.clone(),
            compute_demand: zonal_demand,
            description: Some("Starter lightweight zonal I/O LogicalFunction".to_string()),
        });
        allocations.push(FunctionAllocation {
            id: "alloc-fn-front-zone-io".to_string(),
            function: "fn-front-zone-io".to_string(),
            node: primary_node.id.clone(),
            partition: zonal_partition,
            domain: ownership.domain.clone(),
            owner: ownership.owner.clone(),
        });
        "fn-front-zone-io".to_string()
    } else {
        "fn-vehicle-control".to_string()
    };

    let interfaces = vec![Interface {
        tsn_stream: None,
        data_elements: Vec::new(),
        max_latency_ms: None,
        priority: None,
        vlan_id: None,
        id: "if-vehicle-state".to_string(),
        name: "Vehicle State Signal".to_string(),
        kind: InterfaceKind::Signal,
        producer: Some("fn-vehicle-control".to_string()),
        consumers: vec![consumer_id],
        domain: ownership.domain.clone(),
        owner: ownership.owner.clone(),
        payload_bytes: Some(1024),
        rate_hz: Some(250.0),
        overhead_factor: None,
        bandwidth_mbps: None,
        avg_mbps: None,
        peak_mbps: None,
        description: Some("Starter local vehicle operating state Signal".to_string()),
    }];

    (functions, interfaces, allocations)
}
