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

export interface Diagnostic {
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

export interface Team {
  id: string;
  name: string;
  github_team?: string | null;
  email?: string | null;
  description?: string | null;
  source_file: string;
}

export interface Domain {
  id: string;
  name: string;
  default_owner?: string | null;
  description?: string | null;
  source_file: string;
}

export interface LogicalFunction {
  id: string;
  name: string;
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  compute_demand?: ComputeResources | null;
  description?: string | null;
  source_file: string;
}

export interface InterfaceEntity {
  id: string;
  name: string;
  kind: "signal" | "service";
  producer?: string | null;
  consumers: string[];
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  payload_bytes?: number | null;
  rate_hz?: number | null;
  overhead_factor?: number | null;
  bandwidth_mbps?: number | null;
  avg_mbps?: number | null;
  peak_mbps?: number | null;
  description?: string | null;
  source_file: string;
}

export interface ComputePartition {
  id: string;
  name: string;
  compute_capacity?: ComputeResources | null;
  description?: string | null;
}

export type NodeKind =
  | "central_compute"
  | "zone_controller"
  | "ecu"
  | "gateway"
  | "sensor"
  | "actuator"
  | "pdu";

export interface NodeEntity {
  id: string;
  name: string;
  kind: NodeKind;
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  voltage_v?: number | null;
  power_draw: Record<string, PowerDraw>;
  compute_capacity?: ComputeResources | null;
  partitions: ComputePartition[];
  description?: string | null;
  source_file: string;
}

export interface NetworkEntity {
  id: string;
  name: string;
  technology?: string | null;
  max_bandwidth_mbps?: number | null;
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  description?: string | null;
  source_file: string;
}

export interface LinkEntity {
  id: string;
  name: string;
  from_node: string;
  to_node?: string | null;
  network?: string | null;
  max_bandwidth_mbps?: number | null;
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  description?: string | null;
  source_file: string;
}

export interface PowerRailEntity {
  id: string;
  name: string;
  voltage_v: number;
  max_current_a?: number | null;
  max_power_w?: number | null;
  mode_limits: Record<string, PowerLimit>;
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  description?: string | null;
  source_file: string;
}

export interface PowerChannelEntity {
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
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  description?: string | null;
  source_file: string;
}

export interface FunctionAllocation {
  id: string;
  function: string;
  node: string;
  partition?: string | null;
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  source_file: string;
}

export interface InterfaceRoute {
  id: string;
  interface: string;
  path: string[];
  domain?: string | null;
  owner?: string | null;
  resolved_owner?: string | null;
  source_file: string;
}

export interface BundleModel {
  teams: Team[];
  domains: Domain[];
  functions: LogicalFunction[];
  interfaces: InterfaceEntity[];
  nodes: NodeEntity[];
  networks: NetworkEntity[];
  links: LinkEntity[];
  power_rails: PowerRailEntity[];
  power_channels: PowerChannelEntity[];
  function_allocations: FunctionAllocation[];
  interface_routes: InterfaceRoute[];
}

export interface ResolvedInterfaceRoute {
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

export interface BudgetReport {
  network: NetworkBudgetReport;
  power: PowerBudgetReport;
  compute: ComputeBudgetReport;
}

export interface TraceabilityEntry {
  entity_id: string;
  kind: string;
  layer: string;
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

export interface PagesModelBundle {
  bundle_version: number;
  schema_version: number;
  project: ProjectMetadata;
  status: CheckStatus;
  summary: CheckSummary;
  power_modes: string[];
  resolved_owners: Record<string, string>;
  model: BundleModel;
  budgets: BudgetReport;
  diagnostics: Diagnostic[];
  traceability: Record<string, TraceabilityEntry>;
  layouts: Record<string, ViewLayout>;
}
