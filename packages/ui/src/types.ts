export type CheckStatus = "ok" | "warning" | "error";
export type Severity = "error" | "warning";

export interface ProjectMetadata {
  id: string;
  name: string;
  description?: string | null;
}

export interface EntityCounts {
  teams: number;
  domains: number;
  functions: number;
  interfaces: number;
  nodes: number;
  networks: number;
  links: number;
  power_rails: number;
  power_channels: number;
  function_allocations: number;
  interface_routes: number;
}

export interface CheckSummary {
  errors: number;
  warnings: number;
  entities: EntityCounts;
}

export interface Problem {
  code: string;
  severity: Severity;
  message: string;
  file?: string | null;
  line?: number | null;
  entity_id?: string | null;
}

export interface ComputeResources {
  cpu_cores?: number | null;
  ram_mb?: number | null;
  flash_mb?: number | null;
  npu_tops?: number | null;
}

export interface PowerDraw {
  power_w?: number | null;
  current_a?: number | null;
}

export interface PowerLimit {
  max_current_a?: number | null;
  max_power_w?: number | null;
}

export interface SourceSpan {
  start_line: number;
  end_line: number;
}

export interface Team {
  id: string;
  name: string;
  github_team?: string | null;
  email?: string | null;
  description?: string | null;
  source_file: string;
  source_span?: SourceSpan | null;
}

export interface Domain {
  id: string;
  name: string;
  default_owner?: string | null;
  description?: string | null;
  source_file: string;
  source_span?: SourceSpan | null;
}

export interface OwnedBundleFields {
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  source_file: string;
  source_span?: SourceSpan | null;
}

export interface LogicalFunction extends OwnedBundleFields {
  id: string;
  name: string;
  compute_demand?: ComputeResources | null;
  description?: string | null;
}

export interface DataElement {
  id: string;
  name: string;
  type: string;
  length_bits: number;
  unit?: string | null;
  factor?: number | null;
  offset?: number | null;
  min?: number | null;
  max?: number | null;
  enum?: Record<string, string> | null;
}

export interface SignalMapping {
  element?: string | null;
  interface?: string | null;
  start_bit: number;
  byte_order: "little_endian" | "big_endian";
}

interface BusEntity extends OwnedBundleFields {
  id: string;
  name: string;
  network: string;
}

export type Frame = BusEntity & { pdu: string; length_bytes: number } & (
  | { can_id: number; id_format: "standard" | "extended"; fd: boolean; brs: boolean;
      send_type: "cyclic" | "event" | "mixed"; cycle_ms?: number; transmitter: string }
  | { frame_id: number; publisher: string }
);

export interface ScheduleTable extends BusEntity {
  slots: Array<{ frame: string; delay_ms: number }>;
}

export type SocketProtocol = "udp" | "tcp";
export type L4Port = number | "dynamic";
export type TcpRole = "server" | "client";
export type TcpConnectionMode = "persistent" | "per_request";

export interface SocketEndpoint {
  node: string;
  ip: string;
  l4_port: L4Port;
}

export interface TcpConfig {
  role?: TcpRole | null;
  connection?: TcpConnectionMode | null;
  overhead_factor?: number | null;
}

export interface SocketConnection extends OwnedBundleFields {
  id: string;
  name: string;
  protocol: SocketProtocol;
  network?: string | null;
  vlan_id?: number | null;
  priority?: number | null;
  pdus: string[];
  provider: SocketEndpoint;
  consumers: SocketEndpoint[];
  tcp?: TcpConfig | null;
}

export type ServiceProtocol = "someip" | "dds";
export type SomeIpTransport = "udp" | "tcp" | "both";
export type SomeIpMethodKind = "request_response" | "fire_and_forget";
export type DdsReliability = "best_effort" | "reliable";
export type DdsDurability = "volatile" | "transient_local" | "transient" | "persistent";
export type DdsHistory = "keep_last" | "keep_all";

export interface ServiceEndpoint {
  node: string;
  ip: string;
  l4_port: L4Port;
  l4_protocol: SocketProtocol;
  major_version?: number | null;
}

export interface SomeIpSdConfig {
  multicast_ip?: string | null;
  port?: number | null;
  ttl_s?: number | null;
  initial_delay_ms?: number | null;
  cyclic_offer_ms?: number | null;
}

export interface SomeIpMethod {
  id: number;
  name: string;
  kind?: SomeIpMethodKind | null;
  avg_mbps?: number | null;
  peak_mbps?: number | null;
}

export interface SomeIpEvent {
  id: number;
  name: string;
  avg_mbps?: number | null;
  peak_mbps?: number | null;
}

export interface SomeIpField {
  name: string;
  getter_id?: number | null;
  setter_id?: number | null;
  notifier_id?: number | null;
  avg_mbps?: number | null;
  peak_mbps?: number | null;
}

export interface SomeIpEventgroup {
  id: number;
  name: string;
  events: number[];
  multicast_ip?: string | null;
  multicast_port?: number | null;
}

export interface SomeIpConfig {
  service_id: number;
  instance_id: number;
  major_version: number;
  minor_version: number;
  transport: SomeIpTransport;
  sd?: SomeIpSdConfig | null;
  methods?: SomeIpMethod[];
  events?: SomeIpEvent[];
  fields?: SomeIpField[];
  eventgroups?: SomeIpEventgroup[];
}

export interface DdsQos {
  reliability: DdsReliability;
  durability: DdsDurability;
  history?: DdsHistory | null;
  depth?: number | null;
  deadline_ms?: number | null;
  latency_budget_ms?: number | null;
}

export interface DdsReaderQos {
  node: string;
  qos: DdsQos;
}

export interface DdsTopic {
  name: string;
  type_name: string;
  qos: DdsQos;
  readers?: DdsReaderQos[];
  avg_mbps?: number | null;
  peak_mbps?: number | null;
}

export interface DdsConfig {
  domain_id: number;
  topics: DdsTopic[];
}

export interface ServiceBinding extends OwnedBundleFields {
  id: string;
  name: string;
  interface: string;
  protocol: ServiceProtocol;
  network?: string | null;
  vlan_id?: number | null;
  priority?: number | null;
  provider: ServiceEndpoint;
  consumers: ServiceEndpoint[];
  someip?: SomeIpConfig | null;
  dds?: DdsConfig | null;
}

export interface Pdu extends OwnedBundleFields {
  id: string;
  name: string;
  length_kind: "fixed" | "variable";
  length_bytes?: number | null;
  max_length_bytes?: number | null;
  e2e?: { reserved_bits: number } | null;
  secoc?: { reserved_bits: number } | null;
  mappings: SignalMapping[];
}

export interface InterfaceEntity extends OwnedBundleFields {
  data_elements?: DataElement[];
  max_latency_ms?: number;
  tsn_stream?: { stream_id: string; traffic_class: number };
  vlan_id?: number;
  priority?: number;
  id: string;
  name: string;
  kind: "signal" | "service";
  producer?: string | null;
  consumers: string[];
  payload_bytes?: number | null;
  rate_hz?: number | null;
  overhead_factor?: number | null;
  bandwidth_mbps?: number | null;
  avg_mbps?: number | null;
  peak_mbps?: number | null;
  description?: string | null;
}

export interface ComputePartition {
  id: string;
  name: string;
  compute_capacity?: ComputeResources | null;
  description?: string | null;
}

export type NodeKind =
  | "ecu"
  | "switch"
  | "sensor"
  | "actuator"
  | "pdu";

export interface CanFd {
  arbitration_bitrate_kbps: number;
  data_bitrate_kbps: number;
}
export interface Ethernet {
  gptp?: { domain: number; grandmaster_node: string };
  vlans: { id: number; name?: string; subnet?: string | null }[];
  queues: { id: number; name?: string; vlan_id?: number | null }[];
}
export interface PortEthernet {
  gptp_role?: "master" | "slave" | "passive";
  tsn?: {
    qbv?: { cycle_us: number; gates: { queue: number; open_us: number; close_us: number }[] };
    cbs?: { queue: number; idle_slope_pct: number }[];
  };
  vlan_network?: string;
  pvid?: number;
  tagged_vlans?: number[];
  queues?: Ethernet["queues"];
}

export interface CommunicationPort {
  can_fd?: CanFd;
  ethernet?: PortEthernet;
  id: string;
  name?: string | null;
  technology?: string | null;
  phy?: string | null;
  max_bandwidth_mbps?: number | null;
  description?: string | null;
}

export type DiagnosticRole = "tester" | "gateway" | "edge" | "node";

export interface DoIpConfig {
  logical_address: number;
  routing_activation?: string[];
}

export interface CanTpConfig {
  physical_request_id?: number | null;
  functional_request_id?: number | null;
  response_id?: number | null;
}

export interface UdsConfig {
  services?: string[];
  sessions?: string[];
  security_levels?: string[];
}

export interface ReprogrammingConfig {
  image_mb: number;
  max_time_min: number;
}

export interface NodeDiagnostics {
  role: DiagnosticRole;
  doip?: DoIpConfig | null;
  cantp?: CanTpConfig | null;
  uds?: UdsConfig | null;
  reprogramming?: ReprogrammingConfig | null;
}

export interface NodeEntity extends OwnedBundleFields {
  id: string;
  name: string;
  kind: NodeKind;
  parent_node?: string | null;
  voltage_v?: number | null;
  power_draw: Record<string, PowerDraw>;
  compute_capacity?: ComputeResources | null;
  partitions: ComputePartition[];
  ports?: CommunicationPort[];
  diagnostics?: NodeDiagnostics | null;
  description?: string | null;
}

export type NetworkTopology = "bus" | "switched" | "point_to_point";

export interface NetworkEntity extends OwnedBundleFields {
  can_fd?: CanFd;
  ethernet?: Ethernet;
  id: string;
  name: string;
  technology?: string | null;
  topology?: NetworkTopology | null;
  max_bandwidth_mbps?: number | null;
  description?: string | null;
}

export function isEthernetNetwork(network: NetworkEntity): boolean {
  return !!network.ethernet || /ethernet|^eth$/i.test(network.technology?.trim() ?? "");
}

export function resolveNetworkTopology(
  network: Pick<NetworkEntity, "topology" | "technology">,
): NetworkTopology {
  if (network.topology) {
    return network.topology;
  }
  const tech = network.technology?.trim().toLowerCase() ?? "";
  if (tech.includes("ethernet") || tech.includes("eth") || tech.includes("someip")) {
    return "switched";
  }
  if (
    tech.includes("p2p") ||
    tech.includes("point_to_point") ||
    tech.includes("point-to-point") ||
    tech.includes("lvds") ||
    tech.includes("gmsl") ||
    tech.includes("serdes")
  ) {
    return "point_to_point";
  }
  return "bus";
}

export interface LinkEthernet {
  allowed_vlans?: number[];
  queues?: Ethernet["queues"];
}

export interface LinkEntity extends OwnedBundleFields {
  ethernet?: LinkEthernet;
  id: string;
  name: string;
  from_node: string;
  from_port?: string | null;
  to_node?: string | null;
  to_port?: string | null;
  network?: string | null;
  max_bandwidth_mbps?: number | null;
  description?: string | null;
}

export interface PowerRailEntity extends OwnedBundleFields {
  id: string;
  name: string;
  voltage_v: number;
  max_current_a?: number | null;
  max_power_w?: number | null;
  mode_limits: Record<string, PowerLimit>;
  description?: string | null;
}

export interface PowerChannelEntity extends OwnedBundleFields {
  id: string;
  name: string;
  source: string;
  targets: string[];
  voltage_v?: number | null;
  max_current_a?: number | null;
  max_power_w?: number | null;
  mode_limits: Record<string, PowerLimit>;
  efficiency?: number | null;
  share_ratio?: number | null;
  description?: string | null;
}

export interface FunctionAllocation extends OwnedBundleFields {
  id: string;
  function: string;
  node: string;
  partition?: string | null;
}

export interface Frer {
  replication_node: string;
  elimination_node: string;
  max_differential_delay_us: number;
  sequence_recovery: {
    algorithm: "vector" | "match";
    history_length: number;
    reset_timeout_ms: number;
  };
}

export interface InterfaceRoute extends OwnedBundleFields {
  frer?: Frer;
  redundant_paths?: string[][];
  shared_points?: string[];
  id: string;
  interface: string;
  path: string[];
}

export interface DiagnosticRoute extends OwnedBundleFields {
  id: string;
  tester: string;
  target: string;
  path: string[];
}

export type DiagnosticRouteKind = "inferred" | "explicit" | "unrouted";

export interface ResolvedDiagnosticRoute {
  tester: string;
  target: string;
  kind: DiagnosticRouteKind;
  route_id?: string | null;
  traversed_nodes: string[];
  traversed_networks: string[];
  traversed_links: string[];
  translation_nodes?: string[];
}

export type DiagnosticCanIdKind = "physical_request" | "functional_request" | "response";

export interface DerivedDiagnosticCanRow {
  node_id: string;
  network_id: string;
  kind: DiagnosticCanIdKind;
  can_id: number;
}

export interface BundleModel {
  teams: Team[];
  domains: Domain[];
  functions: LogicalFunction[];
  interfaces: InterfaceEntity[];
  pdus?: Pdu[];
  frames?: Frame[];
  schedule_tables?: ScheduleTable[];
  socket_connections?: SocketConnection[];
  service_bindings?: ServiceBinding[];
  nodes: NodeEntity[];
  networks: NetworkEntity[];
  links: LinkEntity[];
  power_rails: PowerRailEntity[];
  power_channels: PowerChannelEntity[];
  function_allocations: FunctionAllocation[];
  interface_routes: InterfaceRoute[];
  diagnostic_routes?: DiagnosticRoute[];
}

export interface ResolvedInterfaceRoute {
  tsn_paths?: { route_id?: string | null; member_index: number; links: string[] }[];
  vlan_id?: number;
  interface_id: string;
  avg_mbps: number;
  peak_mbps: number;
  kind: "intra_node" | "inferred" | "explicit" | "unrouted";
  traversed_networks: string[];
  traversed_links: string[];
}

export interface BandwidthUtilization {
  id: string;
  avg_mbps: number;
  peak_mbps: number;
  max_bandwidth_mbps: number | null;
  avg_utilization_pct: number | null;
  peak_utilization_pct: number | null;
  status: CheckStatus;
  interfaces: string[];
}

export interface NetworkBudgetReport {
  warning_pct: number;
  error_pct: number;
  networks: Record<string, BandwidthUtilization>;
  links: Record<string, BandwidthUtilization>;
  routes: Record<string, ResolvedInterfaceRoute>;
}

export interface PowerModeThresholds {
  warning_pct: number;
  error_pct: number;
}

export interface PowerModeUtilization {
  power_w: number;
  input_power_w?: number | null;
  current_a: number | null;
  max_power_w: number | null;
  max_current_a: number | null;
  power_utilization_pct: number | null;
  current_utilization_pct: number | null;
  utilization_pct: number | null;
  status: CheckStatus;
}

export interface PowerRailUtilization {
  id: string;
  voltage_v: number;
  modes: Record<string, PowerModeUtilization>;
  status: CheckStatus;
  channels: string[];
}

export interface PowerChannelUtilization {
  id: string;
  source: string;
  targets: string[];
  voltage_v: number | null;
  efficiency: number;
  share_ratio: number | null;
  modes: Record<string, PowerModeUtilization>;
  status: CheckStatus;
}

export interface PowerBudgetReport {
  power_modes: string[];
  warning_pct: number;
  error_pct: number;
  mode_thresholds: Record<string, PowerModeThresholds>;
  rails: Record<string, PowerRailUtilization>;
  channels: Record<string, PowerChannelUtilization>;
}

export interface ComputeDimensionUtilization {
  demand: number;
  capacity: number | null;
  utilization_pct: number | null;
  status: CheckStatus;
}

export interface ComputePartitionUtilization {
  id: string;
  dimensions: Record<string, ComputeDimensionUtilization>;
  max_utilization_pct: number | null;
  status: CheckStatus;
  functions: string[];
}

export interface ComputeNodeUtilization {
  id: string;
  dimensions: Record<string, ComputeDimensionUtilization>;
  max_utilization_pct: number | null;
  status: CheckStatus;
  functions: string[];
  partitions: Record<string, ComputePartitionUtilization>;
}

export interface ComputeBudgetReport {
  warning_pct: number;
  error_pct: number;
  nodes: Record<string, ComputeNodeUtilization>;
}

export type ReprogrammingBottleneckKind = "network" | "link";

export interface ReprogrammingNodeBudget {
  node_id: string;
  tester_id?: string | null;
  route_id?: string | null;
  image_mb: number;
  max_time_min: number;
  efficiency: number;
  bottleneck_kind?: ReprogrammingBottleneckKind | null;
  bottleneck_id?: string | null;
  bottleneck_mbps?: number | null;
  estimated_time_min?: number | null;
  margin_min?: number | null;
  utilization_pct?: number | null;
  status: CheckStatus;
}

export const DEFAULT_REPROGRAMMING_BUDGET = {
  efficiency: 0.5,
  warning_pct: 80,
  error_pct: 100,
} as const;

export interface ReprogrammingBudgetReport {
  efficiency: number;
  warning_pct: number;
  error_pct: number;
  nodes: Record<string, ReprogrammingNodeBudget>;
}

export interface BudgetReport {
  network: NetworkBudgetReport;
  power: PowerBudgetReport;
  compute: ComputeBudgetReport;
  reprogramming?: ReprogrammingBudgetReport;
}

export type EntityLayer = "governance" | "logical" | "communication" | "physical" | "allocation";

export type EntityKind =
  | "team"
  | "domain"
  | "logical_function"
  | "interface"
  | "pdu"
  | "frame"
  | "schedule_table"
  | "socket_connection"
  | "service_binding"
  | "node"
  | "network"
  | "link"
  | "power_rail"
  | "power_channel"
  | "function_allocation"
  | "interface_route"
  | "diagnostic_route";

export const ENTITY_LAYER_LABELS: Record<EntityLayer, string> = {
  governance: "Governance",
  logical: "Logical",
  communication: "Communication",
  physical: "Physical",
  allocation: "Allocation",
};

export const ENTITY_KIND_LABELS: Record<EntityKind, string> = {
  team: "Team",
  domain: "Domain",
  logical_function: "LogicalFunction",
  interface: "Interface",
  pdu: "PDU",
  frame: "Frame",
  schedule_table: "ScheduleTable",
  socket_connection: "SocketConnection",
  service_binding: "ServiceBinding",
  node: "Node",
  network: "Network",
  link: "Link",
  power_rail: "PowerRail",
  power_channel: "PowerChannel",
  function_allocation: "FunctionAllocation",
  interface_route: "InterfaceRoute",
  diagnostic_route: "DiagnosticRoute",
};

export interface TraceabilityEntry {
  entity_id: string;
  kind: EntityKind;
  layer: EntityLayer;
  upstream: string[];
  downstream: string[];
  related: string[];
}

export interface NodeLayout {
  x: number;
  y: number;
  width?: number;
  height?: number;
}

export interface ViewLayout {
  view: string;
  nodes: Record<string, NodeLayout>;
}

export interface UnpackedInterface {
  interface_id: string;
  name: string;
  reasons: string[];
}

export interface MatrixExportAssets {
  buses?: string[];
  csv: string;
  xlsx: string;
  html: string;
}

export type ChangeKind = "added" | "modified" | "removed";

export type BudgetStateChange =
  | "unchanged"
  | "introduced_warning"
  | "introduced_error"
  | "resolved_warning"
  | "resolved_error"
  | "downgraded_to_warning";

export interface DiffSummary {
  added: number;
  modified: number;
  removed: number;
  budget_changes: number;
  introduced_warnings: number;
  introduced_errors: number;
  resolved_warnings: number;
  resolved_errors: number;
  direct_teams: number;
  impacted_teams: number;
}

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface EntityDiff {
  layer: EntityLayer;
  kind: EntityKind;
  id: string;
  name?: string | null;
  change: ChangeKind;
  base_file?: string | null;
  head_file?: string | null;
  base_owner?: string | null;
  head_owner?: string | null;
  field_changes?: FieldChange[];
}

export interface NetworkBudgetDelta {
  kind: "network" | "link";
  id: string;
  before_avg_mbps: number | null;
  after_avg_mbps: number | null;
  delta_avg_mbps: number;
  before_peak_mbps: number | null;
  after_peak_mbps: number | null;
  delta_peak_mbps: number;
  before_max_bandwidth_mbps: number | null;
  after_max_bandwidth_mbps: number | null;
  before_avg_utilization_pct: number | null;
  after_avg_utilization_pct: number | null;
  delta_avg_utilization_pct: number | null;
  before_peak_utilization_pct: number | null;
  after_peak_utilization_pct: number | null;
  delta_peak_utilization_pct: number | null;
  before_status: CheckStatus | null;
  after_status: CheckStatus | null;
  state_change: BudgetStateChange;
  added_interfaces?: string[];
  removed_interfaces?: string[];
}

export interface PowerBudgetDelta {
  kind: "power_rail" | "power_channel";
  id: string;
  mode: string;
  before_power_w: number | null;
  after_power_w: number | null;
  delta_power_w: number;
  before_current_a: number | null;
  after_current_a: number | null;
  delta_current_a: number | null;
  before_max_power_w: number | null;
  after_max_power_w: number | null;
  before_max_current_a: number | null;
  after_max_current_a: number | null;
  before_utilization_pct: number | null;
  after_utilization_pct: number | null;
  delta_utilization_pct: number | null;
  before_status: CheckStatus | null;
  after_status: CheckStatus | null;
  state_change: BudgetStateChange;
}

export interface ComputeBudgetDelta {
  kind: "node" | "compute_partition";
  node_id: string;
  partition_id?: string | null;
  dimension: string;
  before_demand: number | null;
  after_demand: number | null;
  delta_demand: number;
  before_capacity: number | null;
  after_capacity: number | null;
  before_utilization_pct: number | null;
  after_utilization_pct: number | null;
  delta_utilization_pct: number | null;
  before_status: CheckStatus | null;
  after_status: CheckStatus | null;
  state_change: BudgetStateChange;
}

export interface ReprogrammingBudgetDelta {
  node_id: string;
  before_image_mb: number | null;
  after_image_mb: number | null;
  before_max_time_min: number | null;
  after_max_time_min: number | null;
  before_efficiency: number | null;
  after_efficiency: number | null;
  before_bottleneck_id?: string | null;
  after_bottleneck_id?: string | null;
  before_bottleneck_mbps: number | null;
  after_bottleneck_mbps: number | null;
  before_estimated_time_min: number | null;
  after_estimated_time_min: number | null;
  delta_estimated_time_min: number | null;
  before_utilization_pct: number | null;
  after_utilization_pct: number | null;
  delta_utilization_pct: number | null;
  before_status: CheckStatus | null;
  after_status: CheckStatus | null;
  state_change: BudgetStateChange;
}

export interface BudgetDeltas {
  network: NetworkBudgetDelta[];
  power: PowerBudgetDelta[];
  compute: ComputeBudgetDelta[];
  reprogramming?: ReprogrammingBudgetDelta[];
}

export interface TeamRef {
  team_id: string;
  team_name: string;
  github_team?: string | null;
}

export interface DirectEntityChange {
  layer: EntityLayer;
  kind: EntityKind;
  id: string;
  name?: string | null;
  change: ChangeKind;
}

export interface DirectOwnerChange extends TeamRef {
  changes: DirectEntityChange[];
}

export type ImpactCategory =
  | "logical_interface"
  | "communication"
  | "network_budget"
  | "power_topology"
  | "compute_node"
  | "allocation";

export interface ImpactReason {
  category: ImpactCategory;
  affected_entity_id: string;
  via_entity_id: string;
  reason: string;
}

export interface ImpactedTeam extends TeamRef {
  reasons: ImpactReason[];
}

export interface DiffReport {
  base: string;
  head: string;
  base_status: CheckStatus;
  head_status: CheckStatus;
  summary: DiffSummary;
  entities: EntityDiff[];
  budgets: BudgetDeltas;
  direct_changes: DirectOwnerChange[];
  impacted_teams: ImpactedTeam[];
}

export interface ComparisonPairSummary {
  id: string;
  base_ref: string;
  base_commit?: string | null;
  head_ref: string;
  head_commit?: string | null;
  label: string;
  diff_path: string;
  base_schema_version: number;
  head_schema_version: number;
  base_status: CheckStatus;
  head_status: CheckStatus;
  summary: DiffSummary;
}

export interface ComparisonManifest {
  manifest_version: number;
  index_path: string;
  pairs: ComparisonPairSummary[];
}

export interface PagesModelBundle {
  inherited_link_ids?: string[];
  data_element_spans?: Record<string, SourceSpan>;
  partition_spans?: Record<string, SourceSpan>;
  source_files?: Record<string, string>;
  unpacked_interfaces?: UnpackedInterface[];
  resolved_diagnostic_routes?: ResolvedDiagnosticRoute[];
  derived_diagnostic_can_rows?: DerivedDiagnosticCanRow[];
  matrix_exports?: MatrixExportAssets;
  comparisons?: ComparisonManifest | null;
  bundle_version: number;
  schema_version: number;
  project: ProjectMetadata;
  status: CheckStatus;
  summary: CheckSummary;
  power_modes: string[];
  resolved_owners: Record<string, string>;
  model: BundleModel;
  budgets: BudgetReport;
  problems: Problem[];
  traceability: Record<string, TraceabilityEntry>;
  layouts: Record<string, ViewLayout>;
}

export function supportsV2Packing(schemaVersion?: number): boolean {
  return (schemaVersion ?? 1) >= 2;
}
