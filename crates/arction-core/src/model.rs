use crate::layout::{NodeLayout, ViewLayout};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_SCHEMA_VERSION: u32 = 1;
pub const SUPPORTED_SCHEMA_VERSIONS: [u32; 2] = [1, 2];

pub const fn is_supported_schema_version(version: u32) -> bool {
    matches!(version, 1 | 2)
}

pub const fn supports_v2_packing(version: u32) -> bool {
    version >= 2
}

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
    #[serde(default = "default_communication_paths")]
    pub communication: StringOrVec,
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

fn default_communication_paths() -> StringOrVec {
    StringOrVec::Multiple(vec![
        "communication/**/*.yaml".into(),
        "communication/**/*.yml".into(),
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
            communication: default_communication_paths(),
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

pub const DEFAULT_REPROGRAMMING_EFFICIENCY: f64 = 0.5;
pub const DEFAULT_REPROGRAMMING_WARNING_PCT: f64 = 80.0;
pub const DEFAULT_REPROGRAMMING_ERROR_PCT: f64 = 100.0;

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReprogrammingBudgetConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub efficiency: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_pct: Option<f64>,
}

impl ReprogrammingBudgetConfig {
    pub fn is_valid_efficiency(eff: f64) -> bool {
        eff.is_finite() && eff > 0.0 && eff <= 1.0
    }

    pub fn efficiency(&self) -> f64 {
        self.efficiency.unwrap_or(DEFAULT_REPROGRAMMING_EFFICIENCY)
    }

    pub fn thresholds(&self) -> (f64, f64) {
        (
            self.warning_pct
                .unwrap_or(DEFAULT_REPROGRAMMING_WARNING_PCT),
            self.error_pct.unwrap_or(DEFAULT_REPROGRAMMING_ERROR_PCT),
        )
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reprogramming: Option<ReprogrammingBudgetConfig>,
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

    pub fn reprogramming_efficiency(&self) -> f64 {
        self.reprogramming
            .as_ref()
            .map_or(DEFAULT_REPROGRAMMING_EFFICIENCY, ReprogrammingBudgetConfig::efficiency)
    }

    pub fn reprogramming_thresholds(&self) -> (f64, f64) {
        self.reprogramming.as_ref().map_or(
            (
                DEFAULT_REPROGRAMMING_WARNING_PCT,
                DEFAULT_REPROGRAMMING_ERROR_PCT,
            ),
            ReprogrammingBudgetConfig::thresholds,
        )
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

pub(crate) fn default_power_modes() -> Vec<String> {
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

impl Manifest {
    pub const fn supports_v2_packing(&self) -> bool {
        supports_v2_packing(self.schema_version)
    }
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
pub struct DataElement {
    #[serde(skip)]
    pub source_span: Option<SourceSpan>,
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub data_type: String,
    pub length_bits: u64,
    pub unit: Option<String>,
    pub factor: Option<f64>,
    pub offset: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    #[serde(rename = "enum")]
    pub values: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LengthKind {
    Fixed,
    Variable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ByteOrder {
    LittleEndian,
    BigEndian,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SignalMapping {
    pub element: Option<String>,
    pub interface: Option<String>,
    pub start_bit: u64,
    pub byte_order: ByteOrder,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Protection {
    pub reserved_bits: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Pdu {
    pub id: String,
    pub name: String,
    pub owner: Option<String>,
    pub domain: Option<String>,
    pub length_kind: LengthKind,
    pub length_bytes: Option<u64>,
    pub max_length_bytes: Option<u64>,
    pub e2e: Option<Protection>,
    pub secoc: Option<Protection>,
    #[serde(default)]
    pub mappings: Vec<SignalMapping>,
}

impl Pdu {
    pub fn capacity_bits_u128(&self) -> Option<u128> {
        match (self.length_kind, self.length_bytes, self.max_length_bytes) {
            (LengthKind::Fixed, Some(n), None) | (LengthKind::Variable, None, Some(n)) if n > 0 => {
                Some(u128::from(n) * 8)
            }
            _ => None,
        }
    }

    pub fn reserved_bits_u128(&self) -> u128 {
        [&self.e2e, &self.secoc]
            .into_iter()
            .flatten()
            .map(|r| u128::from(r.reserved_bits))
            .sum()
    }

    pub fn usable_bits_u128(&self) -> Option<u128> {
        self.capacity_bits_u128()
            .map(|cap| cap.saturating_sub(self.reserved_bits_u128()))
    }

    /// Derive the effective bit width of a single mapping inside this PDU, deducting E2E/SecOC
    /// reserved bits for bounded opaque Signals that omit `payload_bytes`.
    pub fn effective_mapping_bits_u128(
        &self,
        element: Option<&DataElement>,
        signal: Option<&Interface>,
    ) -> Option<u128> {
        if let Some(elem) = element {
            return Some(u128::from(elem.length_bits));
        }
        if let Some(sig) = signal {
            return sig
                .payload_bytes
                .map(|n| u128::from(n) * 8)
                .or_else(|| self.usable_bits_u128());
        }
        None
    }

    /// Effective bit width of a mapping for matrix/UI presentation and bus export:
    /// fixed-length opaque Signals without `payload_bytes` use the PDU's usable bits
    /// (capacity minus E2E/SecOC reserved bits), while variable-length opaque Signals keep `None`.
    pub fn effective_mapping_bits(
        &self,
        element: Option<&DataElement>,
        signal: Option<&Interface>,
    ) -> Option<u64> {
        if let Some(elem) = element {
            return Some(elem.length_bits);
        }
        if let Some(sig) = signal {
            if let Some(bytes) = sig.payload_bytes {
                return bytes.checked_mul(8);
            }
            if self.length_kind == LengthKind::Fixed {
                return self
                    .usable_bits_u128()
                    .and_then(|bits| u64::try_from(bits).ok());
            }
        }
        None
    }
}

pub const CAN_CLASSIC_MAX_LENGTH_BYTES: u64 = 8;
pub const CAN_FD_DLC_LENGTHS: [u64; 16] =
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IdFormat {
    Standard,
    Extended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SendType {
    Cyclic,
    Event,
    Mixed,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum FrameFields {
    Can {
        can_id: i64,
        id_format: IdFormat,
        fd: bool,
        brs: bool,
        send_type: SendType,
        #[serde(skip_serializing_if = "Option::is_none")]
        cycle_ms: Option<f64>,
        transmitter: String,
    },
    Lin {
        frame_id: i64,
        publisher: String,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Frame {
    pub id: String,
    pub name: String,
    pub network: String,
    pub pdu: String,
    pub length_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(flatten)]
    pub fields: FrameFields,
}

impl Frame {
    pub fn is_valid_can_length(length_bytes: u64, fd: bool) -> bool {
        if fd {
            CAN_FD_DLC_LENGTHS.contains(&length_bytes)
        } else {
            length_bytes <= CAN_CLASSIC_MAX_LENGTH_BYTES
        }
    }

    pub fn can_dlc_code(length_bytes: u64) -> Option<u8> {
        CAN_FD_DLC_LENGTHS
            .iter()
            .position(|&b| b == length_bytes)
            .map(|i| i as u8)
    }

    pub fn next_valid_can_fd_length(bytes: u64) -> u64 {
        let min_bytes = bytes.max(1);
        CAN_FD_DLC_LENGTHS
            .iter()
            .copied()
            .find(|&dlc_len| dlc_len >= min_bytes)
            .unwrap_or(bytes)
    }

    pub(crate) fn min_lin_slot_ms(&self, speed_mbps: f64) -> f64 {
        self.lin_bits() * 1.4 / (speed_mbps * 1000.0)
    }

    pub(crate) fn lin_bits(&self) -> f64 {
        // Break, delimiter, sync and protected ID, then data and checksum.
        34.0 + 10.0 * (self.length_bytes as f64 + 1.0)
    }
}

impl Interface {
    /// Average and peak frame rate (Hz) implied by this Interface for a PDU of `pdu_length_bytes`.
    pub(crate) fn pdu_rate_hz(&self, pdu_length_bytes: Option<u64>) -> (f64, f64) {
        let payload_bits = pdu_length_bytes.unwrap_or_default().max(1) as f64 * 8.0;
        let frequency = |mbps: Option<f64>| {
            self.rate_hz.unwrap_or_else(|| {
                mbps.or(self.bandwidth_mbps).unwrap_or_default() * 1_000_000.0 / payload_bits
            })
        };
        let avg = frequency(self.avg_mbps);
        let peak = frequency(self.peak_mbps.or(self.avg_mbps));
        (
            if avg.is_finite() && avg > 0.0 {
                avg
            } else {
                0.0
            },
            if peak.is_finite() && peak > 0.0 {
                peak
            } else {
                0.0
            },
        )
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ScheduleSlot {
    pub frame: String,
    pub delay_ms: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ScheduleTable {
    pub id: String,
    pub name: String,
    pub network: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    pub slots: Vec<ScheduleSlot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SocketProtocol {
    Udp,
    Tcp,
}

impl SocketProtocol {
    pub const VARIANTS: [&'static str; 2] = ["udp", "tcp"];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum L4Port {
    Fixed(u16),
    Dynamic,
}

impl Serialize for L4Port {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Fixed(port) => serializer.serialize_u16(*port),
            Self::Dynamic => serializer.serialize_str("dynamic"),
        }
    }
}

impl<'de> Deserialize<'de> for L4Port {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct PortVisitor;
        impl serde::de::Visitor<'_> for PortVisitor {
            type Value = L4Port;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(f, "an integer port (1..=65535) or \"dynamic\"")
            }

            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
                u16::try_from(v)
                    .map(L4Port::Fixed)
                    .map_err(|_| E::custom(format!("l4_port {v} out of range (expected 1..=65535)")))
            }

            fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
                u16::try_from(v)
                    .map(L4Port::Fixed)
                    .map_err(|_| E::custom(format!("l4_port {v} out of range (expected 1..=65535)")))
            }

            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                if v == "dynamic" {
                    Ok(L4Port::Dynamic)
                } else {
                    Err(E::custom(format!(
                        "invalid l4_port '{v}' (expected integer 1..=65535 or \"dynamic\")"
                    )))
                }
            }
        }
        deserializer.deserialize_any(PortVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SocketEndpoint {
    pub node: String,
    pub ip: String,
    pub l4_port: L4Port,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TcpRole {
    Server,
    Client,
}

impl TcpRole {
    pub const VARIANTS: [&'static str; 2] = ["server", "client"];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TcpConnectionMode {
    Persistent,
    PerRequest,
}

impl TcpConnectionMode {
    pub const VARIANTS: [&'static str; 2] = ["persistent", "per_request"];
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TcpConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<TcpRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection: Option<TcpConnectionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overhead_factor: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SocketConnection {
    pub id: String,
    pub name: String,
    pub protocol: SocketProtocol,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vlan_id: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
    #[serde(default)]
    pub pdus: Vec<String>,
    pub provider: SocketEndpoint,
    #[serde(default)]
    pub consumers: Vec<SocketEndpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tcp: Option<TcpConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceProtocol {
    Someip,
    Dds,
}

impl ServiceProtocol {
    pub const VARIANTS: [&'static str; 2] = ["someip", "dds"];
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceEndpoint {
    pub node: String,
    pub ip: String,
    pub l4_port: L4Port,
    pub l4_protocol: SocketProtocol,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub major_version: Option<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SomeIpTransport {
    Udp,
    Tcp,
    Both,
}

impl SomeIpTransport {
    pub const VARIANTS: [&'static str; 3] = ["udp", "tcp", "both"];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SomeIpMethodKind {
    RequestResponse,
    FireAndForget,
}

impl SomeIpMethodKind {
    pub const VARIANTS: [&'static str; 2] = ["request_response", "fire_and_forget"];
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SomeIpSdConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multicast_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_s: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_delay_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cyclic_offer_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SomeIpMethod {
    pub id: u16,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SomeIpMethodKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_mbps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_mbps: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SomeIpEvent {
    pub id: u16,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_mbps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_mbps: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SomeIpField {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub getter_id: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setter_id: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifier_id: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_mbps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_mbps: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SomeIpEventgroup {
    pub id: u16,
    pub name: String,
    #[serde(default)]
    pub events: Vec<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multicast_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multicast_port: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SomeIpConfig {
    pub service_id: u16,
    pub instance_id: u16,
    pub major_version: u8,
    pub minor_version: u32,
    pub transport: SomeIpTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sd: Option<SomeIpSdConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub methods: Vec<SomeIpMethod>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<SomeIpEvent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<SomeIpField>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub eventgroups: Vec<SomeIpEventgroup>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DdsReliability {
    BestEffort,
    Reliable,
}

impl DdsReliability {
    pub const VARIANTS: [&'static str; 2] = ["best_effort", "reliable"];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DdsDurability {
    Volatile,
    TransientLocal,
    Transient,
    Persistent,
}

impl DdsDurability {
    pub const VARIANTS: [&'static str; 4] = [
        "volatile",
        "transient_local",
        "transient",
        "persistent",
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DdsHistory {
    KeepLast,
    KeepAll,
}

impl DdsHistory {
    pub const VARIANTS: [&'static str; 2] = ["keep_last", "keep_all"];
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DdsQos {
    pub reliability: DdsReliability,
    pub durability: DdsDurability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<DdsHistory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_budget_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DdsReaderQos {
    pub node: String,
    pub qos: DdsQos,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DdsTopic {
    pub name: String,
    pub type_name: String,
    pub qos: DdsQos,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub readers: Vec<DdsReaderQos>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_mbps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_mbps: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DdsConfig {
    pub domain_id: u32,
    #[serde(default)]
    pub topics: Vec<DdsTopic>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceBinding {
    pub id: String,
    pub name: String,
    pub interface: String,
    pub protocol: ServiceProtocol,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vlan_id: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
    pub provider: ServiceEndpoint,
    #[serde(default)]
    pub consumers: Vec<ServiceEndpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub someip: Option<SomeIpConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dds: Option<DdsConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CommunicationFile {
    #[serde(default)]
    pub pdus: Vec<Pdu>,
    #[serde(default)]
    pub frames: Vec<Frame>,
    #[serde(default)]
    pub schedule_tables: Vec<ScheduleTable>,
    #[serde(default)]
    pub socket_connections: Vec<SocketConnection>,
    #[serde(default)]
    pub service_bindings: Vec<ServiceBinding>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Interface {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tsn_stream: Option<TsnStream>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub data_elements: Vec<DataElement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_latency_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vlan_id: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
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
    Ecu,
    Switch,
    Sensor,
    Actuator,
    Pdu,
}

impl NodeKind {
    pub const VARIANTS: [&'static str; 5] = ["ecu", "switch", "sensor", "actuator", "pdu"];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ecu => "ecu",
            Self::Switch => "switch",
            Self::Sensor => "sensor",
            Self::Actuator => "actuator",
            Self::Pdu => "pdu",
        }
    }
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
pub struct Vlan {
    pub id: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subnet: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EthernetQueue {
    pub id: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vlan_id: Option<u16>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Gptp {
    pub domain: u8,
    pub grandmaster_node: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GptpRole {
    Master,
    Slave,
    Passive,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PortTsn {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qbv: Option<Qbv>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cbs: Vec<Cbs>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Qbv {
    pub cycle_us: u32,
    pub gates: Vec<Gate>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Gate {
    pub queue: u8,
    pub open_us: u32,
    pub close_us: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Cbs {
    pub queue: u8,
    pub idle_slope_pct: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TsnStream {
    pub stream_id: String,
    pub traffic_class: u8,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Ethernet {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gptp: Option<Gptp>,
    #[serde(default)]
    pub vlans: Vec<Vlan>,
    #[serde(default)]
    pub queues: Vec<EthernetQueue>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PortEthernet {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tsn: Option<PortTsn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gptp_role: Option<GptpRole>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vlan_network: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pvid: Option<u16>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tagged_vlans: Vec<u16>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub queues: Vec<EthernetQueue>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LinkEthernet {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_vlans: Option<Vec<u16>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub queues: Vec<EthernetQueue>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CanFd {
    pub arbitration_bitrate_kbps: f64,
    pub data_bitrate_kbps: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CommunicationPort {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_fd: Option<CanFd>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ethernet: Option<PortEthernet>,
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub technology: Option<String>,
    #[serde(default)]
    pub phy: Option<String>,
    #[serde(default)]
    pub max_bandwidth_mbps: Option<f64>,
    #[serde(default)]
    pub description: Option<String>,
}

impl CommunicationPort {
    pub fn capacity_mbps(&self) -> Option<f64> {
        self.max_bandwidth_mbps
            .or_else(|| self.can_fd.as_ref().map(|fd| fd.data_bitrate_kbps / 1000.0))
            .filter(|c| c.is_finite() && *c >= 0.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticRole {
    Tester,
    Gateway,
    Edge,
    Node,
}

impl DiagnosticRole {
    pub const VARIANTS: [&'static str; 4] = ["tester", "gateway", "edge", "node"];
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DoIpConfig {
    pub logical_address: u16,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub routing_activation: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CanTpConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub physical_request_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub functional_request_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_id: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UdsConfig {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub services: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sessions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub security_levels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReprogrammingConfig {
    pub image_mb: f64,
    pub max_time_min: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NodeDiagnostics {
    pub role: DiagnosticRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doip: Option<DoIpConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cantp: Option<CanTpConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uds: Option<UdsConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reprogramming: Option<ReprogrammingConfig>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub name: String,
    pub kind: NodeKind,
    #[serde(default)]
    pub parent_node: Option<String>,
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
    pub ports: Vec<CommunicationPort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<NodeDiagnostics>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NodesFile {
    #[serde(default)]
    pub nodes: Vec<Node>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkTopology {
    Bus,
    Switched,
    PointToPoint,
}

impl NetworkTopology {
    pub const VARIANTS: [&'static str; 3] = ["bus", "switched", "point_to_point"];

    pub fn infer_from_technology(technology: Option<&str>) -> Self {
        let Some(tech) = technology else {
            return Self::Bus;
        };
        let lower = tech.trim().to_ascii_lowercase();
        if lower.contains("ethernet") || lower.contains("eth") || lower.contains("someip") {
            Self::Switched
        } else if lower.contains("p2p")
            || lower.contains("point_to_point")
            || lower.contains("point-to-point")
            || lower.contains("lvds")
            || lower.contains("gmsl")
            || lower.contains("serdes")
        {
            Self::PointToPoint
        } else {
            Self::Bus
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Network {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ethernet: Option<Ethernet>,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub technology: Option<String>,
    #[serde(default)]
    pub topology: Option<NetworkTopology>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_fd: Option<CanFd>,
    #[serde(default)]
    pub max_bandwidth_mbps: Option<f64>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

pub fn is_ethernet(tech: &str) -> bool {
    let tech = tech.to_ascii_lowercase();
    tech.contains("ethernet") || tech == "eth"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BusProtocol {
    Can,
    CanFd,
    Lin,
}

impl BusProtocol {
    pub fn from_technology(tech: &str) -> Option<Self> {
        match tech.trim().to_ascii_lowercase().as_str() {
            "can" => Some(Self::Can),
            "can_fd" | "canfd" | "can-fd" => Some(Self::CanFd),
            "lin" => Some(Self::Lin),
            _ => None,
        }
    }
}

impl Network {
    pub fn is_ethernet(&self) -> bool {
        self.technology.as_deref().is_some_and(is_ethernet)
    }

    pub fn bus_protocol(&self) -> Option<BusProtocol> {
        if self.resolved_topology() != NetworkTopology::Bus {
            return None;
        }
        self.technology
            .as_deref()
            .and_then(BusProtocol::from_technology)
    }

    pub fn supports_can_frame(&self, fd: bool) -> bool {
        match self.bus_protocol() {
            Some(BusProtocol::CanFd) => true,
            Some(BusProtocol::Can) => !fd,
            _ => false,
        }
    }

    pub fn is_lin_bus(&self) -> bool {
        self.bus_protocol() == Some(BusProtocol::Lin)
    }

    pub fn capacity_mbps(&self) -> Option<f64> {
        self.max_bandwidth_mbps
            .or_else(|| self.can_fd.as_ref().map(|fd| fd.data_bitrate_kbps / 1000.0))
    }

    pub fn resolved_topology(&self) -> NetworkTopology {
        self.topology
            .unwrap_or_else(|| NetworkTopology::infer_from_technology(self.technology.as_deref()))
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Link {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ethernet: Option<LinkEthernet>,
    pub id: String,
    pub name: String,
    pub from_node: String,
    #[serde(default)]
    pub from_port: Option<String>,
    #[serde(default)]
    pub to_node: Option<String>,
    #[serde(default)]
    pub to_port: Option<String>,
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
pub struct Frer {
    pub replication_node: String,
    pub elimination_node: String,
    pub max_differential_delay_us: u32,
    pub sequence_recovery: SequenceRecovery,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SequenceRecovery {
    pub algorithm: RecoveryAlgorithm,
    pub history_length: u32,
    pub reset_timeout_ms: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryAlgorithm {
    Vector,
    Match,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InterfaceRoute {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frer: Option<Frer>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub redundant_paths: Vec<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_points: Vec<String>,
    pub id: String,
    pub interface: String,
    #[serde(default)]
    pub path: Vec<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
}

impl InterfaceRoute {
    pub(crate) fn has_frer_declarations(&self) -> bool {
        self.frer.is_some() || !self.redundant_paths.is_empty() || !self.shared_points.is_empty()
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DiagnosticRoute {
    pub id: String,
    pub tester: String,
    pub target: String,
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
    #[serde(default)]
    pub diagnostic_routes: Vec<DiagnosticRoute>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntityLayer {
    Governance,
    Logical,
    Communication,
    Physical,
    Allocation,
}

impl EntityLayer {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Governance => "Governance",
            Self::Logical => "Logical",
            Self::Communication => "Communication",
            Self::Physical => "Physical",
            Self::Allocation => "Allocation",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntityKind {
    Team,
    Domain,
    LogicalFunction,
    Interface,
    Pdu,
    Frame,
    ScheduleTable,
    SocketConnection,
    ServiceBinding,
    Node,
    Network,
    Link,
    PowerRail,
    PowerChannel,
    FunctionAllocation,
    InterfaceRoute,
    DiagnosticRoute,
}

impl EntityKind {
    pub const ALL: [Self; 17] = [
        Self::Team,
        Self::Domain,
        Self::LogicalFunction,
        Self::Interface,
        Self::Pdu,
        Self::Frame,
        Self::ScheduleTable,
        Self::SocketConnection,
        Self::ServiceBinding,
        Self::Node,
        Self::Network,
        Self::Link,
        Self::PowerRail,
        Self::PowerChannel,
        Self::FunctionAllocation,
        Self::InterfaceRoute,
        Self::DiagnosticRoute,
    ];

    pub fn layer(self) -> EntityLayer {
        match self {
            Self::Team | Self::Domain => EntityLayer::Governance,
            Self::LogicalFunction | Self::Interface => EntityLayer::Logical,
            Self::Pdu
            | Self::Frame
            | Self::ScheduleTable
            | Self::SocketConnection
            | Self::ServiceBinding => EntityLayer::Communication,
            Self::Node | Self::Network | Self::Link | Self::PowerRail | Self::PowerChannel => {
                EntityLayer::Physical
            }
            Self::FunctionAllocation | Self::InterfaceRoute | Self::DiagnosticRoute => {
                EntityLayer::Allocation
            }
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Team => "Team",
            Self::Domain => "Domain",
            Self::LogicalFunction => "LogicalFunction",
            Self::Interface => "Interface",
            Self::Pdu => "PDU",
            Self::Frame => "Frame",
            Self::ScheduleTable => "ScheduleTable",
            Self::SocketConnection => "SocketConnection",
            Self::ServiceBinding => "ServiceBinding",
            Self::Node => "Node",
            Self::Network => "Network",
            Self::Link => "Link",
            Self::PowerRail => "PowerRail",
            Self::PowerChannel => "PowerChannel",
            Self::FunctionAllocation => "FunctionAllocation",
            Self::InterfaceRoute => "InterfaceRoute",
            Self::DiagnosticRoute => "DiagnosticRoute",
        }
    }

    pub fn section_key(self) -> &'static str {
        match self {
            Self::Team => "teams",
            Self::Domain => "domains",
            Self::LogicalFunction => "functions",
            Self::Interface => "interfaces",
            Self::Pdu => "pdus",
            Self::Frame => "frames",
            Self::ScheduleTable => "schedule_tables",
            Self::SocketConnection => "socket_connections",
            Self::ServiceBinding => "service_bindings",
            Self::Node => "nodes",
            Self::Network => "networks",
            Self::Link => "links",
            Self::PowerRail => "power_rails",
            Self::PowerChannel => "power_channels",
            Self::FunctionAllocation => "function_allocations",
            Self::InterfaceRoute => "interface_routes",
            Self::DiagnosticRoute => "diagnostic_routes",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub struct SourceSpan {
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct EntityLocation {
    pub entity_id: String,
    pub kind: EntityKind,
    pub layer: EntityLayer,
    pub file: String,
    pub span: SourceSpan,
}

#[derive(Debug, Clone)]
pub struct Sourced<T> {
    pub item: T,
    pub file: String,
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone)]
pub struct LoadedProject {
    pub manifest: Manifest,
    pub teams: Vec<Sourced<Team>>,
    pub domains: Vec<Sourced<Domain>>,
    pub functions: Vec<Sourced<LogicalFunction>>,
    pub interfaces: Vec<Sourced<Interface>>,
    pub pdus: Vec<Sourced<Pdu>>,
    pub frames: Vec<Sourced<Frame>>,
    pub schedule_tables: Vec<Sourced<ScheduleTable>>,
    pub socket_connections: Vec<Sourced<SocketConnection>>,
    pub service_bindings: Vec<Sourced<ServiceBinding>>,
    pub nodes: Vec<Sourced<Node>>,
    pub networks: Vec<Sourced<Network>>,
    pub links: Vec<Sourced<Link>>,
    pub power_rails: Vec<Sourced<PowerRail>>,
    pub power_channels: Vec<Sourced<PowerChannel>>,
    pub function_allocations: Vec<Sourced<FunctionAllocation>>,
    pub interface_routes: Vec<Sourced<InterfaceRoute>>,
    pub diagnostic_routes: Vec<Sourced<DiagnosticRoute>>,
    pub layouts: BTreeMap<String, ViewLayout>,
    pub partition_spans: BTreeMap<String, SourceSpan>,
    pub node_partition_spans: Vec<Vec<Option<SourceSpan>>>,
}

#[derive(Clone, Copy)]
pub(crate) struct MappingTarget<'a> {
    pub signal: &'a Interface,
    pub element: Option<&'a DataElement>,
}

pub(crate) struct SignalIndex<'a> {
    targets: BTreeMap<&'a str, MappingTarget<'a>>,
    domains: BTreeMap<&'a str, &'a str>,
}

impl LoadedProject {
    pub(crate) fn unique_ethernet_network_for_vlan(&self, vid: u16) -> Option<&str> {
        let mut matches = self.networks.iter().map(|n| &n.item).filter(|net| {
            net.is_ethernet()
                && net
                    .ethernet
                    .as_ref()
                    .is_some_and(|eth| eth.vlans.iter().any(|v| v.id == vid))
        });
        let first = matches.next()?;
        matches.next().is_none().then_some(first.id.as_str())
    }

    pub(crate) fn signal_index(&self) -> SignalIndex<'_> {
        let mut targets = BTreeMap::new();
        for signal in self
            .interfaces
            .iter()
            .map(|s| &s.item)
            .filter(|s| s.kind == InterfaceKind::Signal)
        {
            if signal.data_elements.is_empty() {
                targets.insert(
                    signal.id.as_str(),
                    MappingTarget {
                        signal,
                        element: None,
                    },
                );
            }
            for element in &signal.data_elements {
                targets.insert(
                    element.id.as_str(),
                    MappingTarget {
                        signal,
                        element: Some(element),
                    },
                );
            }
        }
        let domains = self
            .functions
            .iter()
            .filter_map(|f| Some((f.item.id.as_str(), f.item.domain.as_deref()?)))
            .collect();
        SignalIndex { targets, domains }
    }
}

impl<'a> SignalIndex<'a> {
    pub(crate) fn resolve(&self, mapping: &SignalMapping) -> Option<MappingTarget<'a>> {
        match (&mapping.interface, &mapping.element) {
            (Some(id), None) => self
                .targets
                .get(id.as_str())
                .filter(|t| t.element.is_none())
                .copied(),
            (None, Some(id)) => self
                .targets
                .get(id.as_str())
                .filter(|t| t.element.is_some())
                .copied(),
            _ => None,
        }
    }

    pub(crate) fn pdu_interfaces<'b>(
        &'b self,
        pdu: &'b Pdu,
    ) -> impl Iterator<Item = &'a Interface> + 'b {
        pdu.mappings
            .iter()
            .filter_map(|mapping| self.resolve(mapping).map(|target| target.signal))
    }

    pub(crate) fn pdu_domain(&self, pdu: &'a Pdu) -> Option<&'a str> {
        if let Some(domain) = pdu.domain.as_deref() {
            return Some(domain);
        }
        let mut domains = pdu.mappings.iter().map(|mapping| {
            let producer = self.resolve(mapping)?.signal.producer_id()?;
            self.domains.get(producer).copied()
        });
        let first = domains.next()??;
        domains.all(|d| d == Some(first)).then_some(first)
    }
}

/// Only explicitly bound Ethernet ports supply a catalog. Display-only port
/// assignments and numeric VIDs cannot establish Network identity.
pub(crate) struct PortNetworks<'a>(BTreeMap<(&'a str, &'a str), &'a str>);

impl<'a> PortNetworks<'a> {
    pub(crate) fn effective(&self, link: &'a Link) -> Option<&'a str> {
        link.network
            .as_deref()
            .or_else(|| self.inherited(link).ok().flatten())
    }

    pub(crate) fn inherited(&self, link: &Link) -> Result<Option<&'a str>, String> {
        let Some(to_node) = link.to_node.as_deref() else {
            return Ok(None);
        };
        let from = link
            .from_port
            .as_deref()
            .and_then(|port| self.0.get(&(link.from_node.as_str(), port)))
            .copied();
        let to = link
            .to_port
            .as_deref()
            .and_then(|port| self.0.get(&(to_node, port)))
            .copied();
        match (from, to) {
            (Some(a), Some(b)) if a != b => Err(format!(
                "Network conflict: {}.{} uses '{a}' but {}.{} uses '{b}'. Choose the same Network on both ports.",
                link.from_node, link.from_port.as_deref().unwrap_or_default(),
                to_node, link.to_port.as_deref().unwrap_or_default()
            )),
            _ => Ok(from.or(to)),
        }
    }
}

impl LoadedProject {
    pub(crate) fn port_networks(&self) -> PortNetworks<'_> {
        let catalogs: BTreeSet<_> = self
            .networks
            .iter()
            .filter(|n| n.item.is_ethernet())
            .map(|n| n.item.id.as_str())
            .collect();
        let mut ports = BTreeMap::new();
        for node in &self.nodes {
            for port in &node.item.ports {
                if let Some(net) = port
                    .ethernet
                    .as_ref()
                    .and_then(|eth| eth.vlan_network.as_deref())
                {
                    if catalogs.contains(net) && port.technology.as_deref().is_some_and(is_ethernet)
                    {
                        ports.insert((node.item.id.as_str(), port.id.as_str()), net);
                    }
                }
            }
        }
        PortNetworks(ports)
    }

    pub(crate) fn partition_span(&self, node_idx: usize, part_idx: usize) -> Option<SourceSpan> {
        self.node_partition_spans
            .get(node_idx)
            .and_then(|parts| parts.get(part_idx))
            .copied()
            .flatten()
    }

    pub(crate) fn partition_start_line(&self, node_idx: usize, part_idx: usize) -> Option<usize> {
        self.partition_span(node_idx, part_idx)
            .or_else(|| self.nodes.get(node_idx).and_then(|n| n.span))
            .map(|sp| sp.start_line)
    }
    /// Look up an optional decoupled visual layout override for an entity in a given view.
    pub fn entity_layout(&self, view: &str, entity_id: &str) -> Option<&NodeLayout> {
        self.layouts.get(view)?.nodes.get(entity_id)
    }

    /// Look up the exact source file and 1-indexed line span of any parsed entity by ID.
    pub fn entity_location(&self, entity_id: &str) -> Option<EntityLocation> {
        self.entity_locations().remove(entity_id)
    }

    /// Return all parsed entity IDs across every layer in deterministic order.
    pub fn all_entity_ids(&self) -> BTreeSet<String> {
        let mut ids = BTreeSet::new();
        fn extend_ids<T>(
            items: &[Sourced<T>],
            id_of: impl Fn(&T) -> &str,
            out: &mut BTreeSet<String>,
        ) {
            for s in items {
                out.insert(id_of(&s.item).to_string());
            }
        }
        extend_ids(&self.teams, |v| &v.id, &mut ids);
        extend_ids(&self.domains, |v| &v.id, &mut ids);
        extend_ids(&self.functions, |v| &v.id, &mut ids);
        extend_ids(&self.interfaces, |v| &v.id, &mut ids);
        extend_ids(&self.pdus, |p| &p.id, &mut ids);
        extend_ids(&self.frames, |p| &p.id, &mut ids);
        extend_ids(&self.schedule_tables, |p| &p.id, &mut ids);
        extend_ids(&self.socket_connections, |p| &p.id, &mut ids);
        extend_ids(&self.service_bindings, |p| &p.id, &mut ids);
        for s in &self.interfaces {
            ids.extend(s.item.data_elements.iter().map(|e| e.id.clone()));
        }
        extend_ids(&self.nodes, |v| &v.id, &mut ids);
        for s in &self.nodes {
            for part in &s.item.partitions {
                ids.insert(part.id.clone());
            }
        }
        extend_ids(&self.networks, |v| &v.id, &mut ids);
        extend_ids(&self.links, |v| &v.id, &mut ids);
        extend_ids(&self.power_rails, |v| &v.id, &mut ids);
        extend_ids(&self.power_channels, |v| &v.id, &mut ids);
        extend_ids(&self.function_allocations, |v| &v.id, &mut ids);
        extend_ids(&self.interface_routes, |v| &v.id, &mut ids);
        extend_ids(&self.diagnostic_routes, |v| &v.id, &mut ids);
        ids
    }

    /// Return a deterministic map of every parsed entity ID to its exact source file and line span.
    pub fn entity_locations(&self) -> BTreeMap<String, EntityLocation> {
        let mut map = BTreeMap::new();
        fn collect<T>(
            items: &[Sourced<T>],
            kind: EntityKind,
            id_of: impl Fn(&T) -> &str,
            out: &mut BTreeMap<String, EntityLocation>,
        ) {
            for s in items {
                if let Some(span) = s.span {
                    let id = id_of(&s.item).to_string();
                    out.entry(id.clone()).or_insert(EntityLocation {
                        entity_id: id,
                        kind,
                        layer: kind.layer(),
                        file: s.file.clone(),
                        span,
                    });
                }
            }
        }

        collect(&self.teams, EntityKind::Team, |t| &t.id, &mut map);
        collect(&self.domains, EntityKind::Domain, |d| &d.id, &mut map);
        collect(
            &self.functions,
            EntityKind::LogicalFunction,
            |f| &f.id,
            &mut map,
        );
        collect(&self.interfaces, EntityKind::Interface, |i| &i.id, &mut map);
        collect(&self.pdus, EntityKind::Pdu, |p| &p.id, &mut map);
        collect(&self.frames, EntityKind::Frame, |p| &p.id, &mut map);
        collect(
            &self.schedule_tables,
            EntityKind::ScheduleTable,
            |p| &p.id,
            &mut map,
        );
        collect(
            &self.socket_connections,
            EntityKind::SocketConnection,
            |p| &p.id,
            &mut map,
        );
        collect(
            &self.service_bindings,
            EntityKind::ServiceBinding,
            |p| &p.id,
            &mut map,
        );
        collect(&self.nodes, EntityKind::Node, |n| &n.id, &mut map);
        collect(&self.networks, EntityKind::Network, |n| &n.id, &mut map);
        collect(&self.links, EntityKind::Link, |l| &l.id, &mut map);
        collect(
            &self.power_rails,
            EntityKind::PowerRail,
            |r| &r.id,
            &mut map,
        );
        collect(
            &self.power_channels,
            EntityKind::PowerChannel,
            |c| &c.id,
            &mut map,
        );
        collect(
            &self.function_allocations,
            EntityKind::FunctionAllocation,
            |a| &a.id,
            &mut map,
        );
        collect(
            &self.interface_routes,
            EntityKind::InterfaceRoute,
            |r| &r.id,
            &mut map,
        );
        collect(
            &self.diagnostic_routes,
            EntityKind::DiagnosticRoute,
            |r| &r.id,
            &mut map,
        );

        map
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_topology_infers_from_technology_and_respects_explicit_override() {
        assert_eq!(
            NetworkTopology::infer_from_technology(Some("automotive_ethernet_10g")),
            NetworkTopology::Switched
        );
        assert_eq!(
            NetworkTopology::infer_from_technology(Some("ethernet")),
            NetworkTopology::Switched
        );
        assert_eq!(
            NetworkTopology::infer_from_technology(Some("can_fd")),
            NetworkTopology::Bus
        );
        assert_eq!(
            NetworkTopology::infer_from_technology(Some("lin")),
            NetworkTopology::Bus
        );
        assert_eq!(
            NetworkTopology::infer_from_technology(Some("gmsl2_serdes")),
            NetworkTopology::PointToPoint
        );
        assert_eq!(
            NetworkTopology::infer_from_technology(None),
            NetworkTopology::Bus
        );

        let explicit = Network {
            can_fd: None,
            ethernet: None,
            id: "net-custom".to_string(),
            name: "Custom".to_string(),
            technology: Some("can_fd".to_string()),
            topology: Some(NetworkTopology::PointToPoint),
            max_bandwidth_mbps: Some(5.0),
            domain: None,
            owner: None,
            description: None,
        };
        assert_eq!(explicit.resolved_topology(), NetworkTopology::PointToPoint);
    }

    #[test]
    fn node_kind_switch_round_trips_in_serde() {
        let parsed: NodeKind = serde_yaml_ng::from_str("switch").expect("parse switch");
        assert_eq!(parsed, NodeKind::Switch);
        assert!(NodeKind::VARIANTS.contains(&"switch"));
    }

    #[test]
    fn integrated_switch_and_ports_deserialize_cleanly() {
        let yaml = r#"
nodes:
  - id: node-eth-switch
    name: Integrated Switch
    kind: switch
    parent_node: node-ccu
    ports:
      - id: p1
        name: P1
        technology: ethernet
        phy: 1000BASE-T1
        max_bandwidth_mbps: 1000.0
      - id: p2
        name: P2
        technology: ethernet
        phy: 100BASE-T1
        max_bandwidth_mbps: 100.0
"#;
        let parsed: NodesFile = serde_yaml_ng::from_str(yaml).expect("parse integrated switch");
        assert_eq!(parsed.nodes.len(), 1);
        let sw = &parsed.nodes[0];
        assert_eq!(sw.parent_node.as_deref(), Some("node-ccu"));
        assert_eq!(sw.ports.len(), 2);
        assert_eq!(sw.ports[0].phy.as_deref(), Some("1000BASE-T1"));
        assert_eq!(sw.ports[1].max_bandwidth_mbps, Some(100.0));
    }
}
