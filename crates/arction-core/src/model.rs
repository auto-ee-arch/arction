use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SUPPORTED_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum StringOrVec {
    Single(String),
    Multiple(Vec<String>),
}

impl StringOrVec {
    pub fn as_slice_vec(&self) -> Vec<&str> {
        match self {
            Self::Single(s) => vec![s.as_str()],
            Self::Multiple(v) => v.iter().map(String::as_str).collect(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectMetadata {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectPaths {
    #[serde(default = "default_teams_paths")]
    pub teams: StringOrVec,
    #[serde(default = "default_logical_paths")]
    pub logical: StringOrVec,
    #[serde(default = "default_nodes_paths")]
    pub nodes: StringOrVec,
    #[serde(default = "default_networks_paths")]
    pub networks: StringOrVec,
    #[serde(default = "default_power_paths")]
    pub power: StringOrVec,
    #[serde(default = "default_allocations_paths")]
    pub allocations: StringOrVec,
}

fn default_teams_paths() -> StringOrVec {
    StringOrVec::Multiple(vec!["teams.yaml".to_string(), "teams.yml".to_string()])
}

fn default_logical_paths() -> StringOrVec {
    StringOrVec::Multiple(vec![
        "logical/**/*.yaml".to_string(),
        "logical/**/*.yml".to_string(),
    ])
}

fn default_nodes_paths() -> StringOrVec {
    StringOrVec::Multiple(vec![
        "physical/nodes/**/*.yaml".to_string(),
        "physical/nodes/**/*.yml".to_string(),
    ])
}

fn default_networks_paths() -> StringOrVec {
    StringOrVec::Multiple(vec![
        "physical/networks/**/*.yaml".to_string(),
        "physical/networks/**/*.yml".to_string(),
    ])
}

fn default_power_paths() -> StringOrVec {
    StringOrVec::Multiple(vec![
        "physical/power/**/*.yaml".to_string(),
        "physical/power/**/*.yml".to_string(),
    ])
}

fn default_allocations_paths() -> StringOrVec {
    StringOrVec::Multiple(vec![
        "allocations/**/*.yaml".to_string(),
        "allocations/**/*.yml".to_string(),
    ])
}

impl Default for ProjectPaths {
    fn default() -> Self {
        Self {
            teams: default_teams_paths(),
            logical: default_logical_paths(),
            nodes: default_nodes_paths(),
            networks: default_networks_paths(),
            power: default_power_paths(),
            allocations: default_allocations_paths(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ThresholdConfig {
    #[serde(default)]
    pub warning_pct: Option<f64>,
    #[serde(default)]
    pub error_pct: Option<f64>,
}

impl ThresholdConfig {
    pub fn resolve(&self, default_warning: f64, default_error: f64) -> (f64, f64) {
        (
            self.warning_pct.unwrap_or(default_warning),
            self.error_pct.unwrap_or(default_error),
        )
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PowerBudgetConfig {
    #[serde(default)]
    pub warning_pct: Option<f64>,
    #[serde(default)]
    pub error_pct: Option<f64>,
    #[serde(default)]
    pub modes: BTreeMap<String, ThresholdConfig>,
}

impl PowerBudgetConfig {
    pub fn base_thresholds(&self) -> (f64, f64) {
        (
            self.warning_pct.unwrap_or(80.0),
            self.error_pct.unwrap_or(95.0),
        )
    }

    pub fn mode_thresholds(&self, mode: &str) -> (f64, f64) {
        let (base_warn, base_err) = self.base_thresholds();
        match self.modes.get(mode) {
            Some(cfg) => cfg.resolve(base_warn, base_err),
            None => (base_warn, base_err),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BudgetConfig {
    #[serde(default)]
    pub network: ThresholdConfig,
    #[serde(default)]
    pub power: PowerBudgetConfig,
    #[serde(default)]
    pub compute: ThresholdConfig,
}

impl BudgetConfig {
    pub fn network_thresholds(&self) -> (f64, f64) {
        self.network.resolve(70.0, 85.0)
    }

    pub fn power_thresholds(&self) -> (f64, f64) {
        self.power.base_thresholds()
    }

    pub fn compute_thresholds(&self) -> (f64, f64) {
        self.compute.resolve(80.0, 95.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleSeverity {
    Error,
    Warning,
    Off,
}

impl RuleSeverity {
    pub const VARIANTS: [&'static str; 3] = ["error", "warning", "off"];
}

fn default_power_modes() -> Vec<String> {
    vec![
        "sleep".to_string(),
        "standby".to_string(),
        "normal".to_string(),
        "peak".to_string(),
    ]
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u32,
    #[serde(default)]
    pub project: Option<ProjectMetadata>,
    #[serde(default)]
    pub paths: ProjectPaths,
    #[serde(default = "default_power_modes")]
    pub power_modes: Vec<String>,
    #[serde(default)]
    pub budgets: BudgetConfig,
    #[serde(default)]
    pub rules: BTreeMap<String, RuleSeverity>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Team {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub github_team: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Domain {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub default_owner: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TeamsFile {
    #[serde(default)]
    pub teams: Vec<Team>,
    #[serde(default)]
    pub domains: Vec<Domain>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ComputeResources {
    #[serde(default)]
    pub cpu_cores: Option<f64>,
    #[serde(default)]
    pub ram_mb: Option<f64>,
    #[serde(default)]
    pub flash_mb: Option<f64>,
    #[serde(default)]
    pub npu_tops: Option<f64>,
}

impl ComputeResources {
    pub const DIMENSION_NAMES: [&'static str; 4] = ["cpu_cores", "ram_mb", "flash_mb", "npu_tops"];

    pub fn dimensions(&self) -> [(&'static str, Option<f64>); 4] {
        [
            ("cpu_cores", self.cpu_cores),
            ("ram_mb", self.ram_mb),
            ("flash_mb", self.flash_mb),
            ("npu_tops", self.npu_tops),
        ]
    }

    pub fn valid_dimension(&self, name: &str) -> Option<f64> {
        let value = match name {
            "cpu_cores" => self.cpu_cores,
            "ram_mb" => self.ram_mb,
            "flash_mb" => self.flash_mb,
            "npu_tops" => self.npu_tops,
            _ => None,
        };
        value.filter(|v| v.is_finite() && *v >= 0.0)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LogicalFunction {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub compute_demand: Option<ComputeResources>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InterfaceKind {
    Signal,
    Service,
}

impl InterfaceKind {
    pub const VARIANTS: [&'static str; 2] = ["signal", "service"];
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Interface {
    pub id: String,
    pub name: String,
    pub kind: InterfaceKind,
    #[serde(default)]
    pub producer: Option<String>,
    #[serde(default)]
    pub consumers: Vec<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub payload_bytes: Option<u64>,
    #[serde(default)]
    pub rate_hz: Option<f64>,
    #[serde(default)]
    pub overhead_factor: Option<f64>,
    #[serde(default)]
    pub bandwidth_mbps: Option<f64>,
    #[serde(default)]
    pub avg_mbps: Option<f64>,
    #[serde(default)]
    pub peak_mbps: Option<f64>,
    #[serde(default)]
    pub description: Option<String>,
}

impl Interface {
    pub fn producer_id(&self) -> Option<&str> {
        self.producer.as_deref().filter(|p| !p.trim().is_empty())
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LogicalFile {
    #[serde(default)]
    pub functions: Vec<LogicalFunction>,
    #[serde(default)]
    pub interfaces: Vec<Interface>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    CentralCompute,
    ZoneController,
    Ecu,
    Gateway,
    Sensor,
    Actuator,
    Pdu,
}

impl NodeKind {
    pub const VARIANTS: [&'static str; 7] = [
        "central_compute",
        "zone_controller",
        "ecu",
        "gateway",
        "sensor",
        "actuator",
        "pdu",
    ];
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PowerDraw {
    #[serde(default)]
    pub power_w: Option<f64>,
    #[serde(default)]
    pub current_a: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ComputePartition {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub compute_capacity: Option<ComputeResources>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub name: String,
    pub kind: NodeKind,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub voltage_v: Option<f64>,
    #[serde(default)]
    pub power_draw: BTreeMap<String, PowerDraw>,
    #[serde(default)]
    pub compute_capacity: Option<ComputeResources>,
    #[serde(default)]
    pub partitions: Vec<ComputePartition>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NodesFile {
    #[serde(default)]
    pub nodes: Vec<Node>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Network {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub technology: Option<String>,
    #[serde(default)]
    pub max_bandwidth_mbps: Option<f64>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Link {
    pub id: String,
    pub name: String,
    pub from_node: String,
    #[serde(default)]
    pub to_node: Option<String>,
    #[serde(default)]
    pub network: Option<String>,
    #[serde(default)]
    pub max_bandwidth_mbps: Option<f64>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NetworksFile {
    #[serde(default)]
    pub networks: Vec<Network>,
    #[serde(default)]
    pub links: Vec<Link>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PowerLimit {
    #[serde(default)]
    pub max_current_a: Option<f64>,
    #[serde(default)]
    pub max_power_w: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PowerRail {
    pub id: String,
    pub name: String,
    pub voltage_v: f64,
    #[serde(default)]
    pub max_current_a: Option<f64>,
    #[serde(default)]
    pub max_power_w: Option<f64>,
    #[serde(default)]
    pub mode_limits: BTreeMap<String, PowerLimit>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PowerChannel {
    pub id: String,
    pub name: String,
    pub source: String,
    #[serde(default)]
    pub targets: Vec<String>,
    #[serde(default)]
    pub voltage_v: Option<f64>,
    #[serde(default)]
    pub max_current_a: Option<f64>,
    #[serde(default)]
    pub max_power_w: Option<f64>,
    #[serde(default)]
    pub mode_limits: BTreeMap<String, PowerLimit>,
    #[serde(default)]
    pub efficiency: Option<f64>,
    #[serde(default)]
    pub share_ratio: Option<f64>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PowerFile {
    #[serde(default)]
    pub power_rails: Vec<PowerRail>,
    #[serde(default)]
    pub power_channels: Vec<PowerChannel>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FunctionAllocation {
    pub id: String,
    pub function: String,
    pub node: String,
    #[serde(default)]
    pub partition: Option<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InterfaceRoute {
    pub id: String,
    pub interface: String,
    #[serde(default)]
    pub path: Vec<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AllocationsFile {
    #[serde(default)]
    pub function_allocations: Vec<FunctionAllocation>,
    #[serde(default)]
    pub interface_routes: Vec<InterfaceRoute>,
}

#[derive(Debug, Clone)]
pub struct Sourced<T> {
    pub item: T,
    pub file: String,
}

#[derive(Debug, Clone)]
pub struct LoadedProject {
    pub manifest: Manifest,
    pub teams: Vec<Sourced<Team>>,
    pub domains: Vec<Sourced<Domain>>,
    pub functions: Vec<Sourced<LogicalFunction>>,
    pub interfaces: Vec<Sourced<Interface>>,
    pub nodes: Vec<Sourced<Node>>,
    pub networks: Vec<Sourced<Network>>,
    pub links: Vec<Sourced<Link>>,
    pub power_rails: Vec<Sourced<PowerRail>>,
    pub power_channels: Vec<Sourced<PowerChannel>>,
    pub function_allocations: Vec<Sourced<FunctionAllocation>>,
    pub interface_routes: Vec<Sourced<InterfaceRoute>>,
}
