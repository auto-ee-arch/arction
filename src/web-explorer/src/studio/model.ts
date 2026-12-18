import { isSchema14, isSchema15 } from '../lib/schemaVersion';
import type { GraphPayload, HealthSummaryInfo } from '../types/graph';
import type { CoverageEntry } from './ArchitectureOverview';
import type { TraceIndex } from './Design';
import type { NetworkResult } from './NetworkAnalysis';
import type { ArchitectureResourceReport } from './ResourceReports';

// Values are governed by the Python model's JSON Schema at run time.
export type Data = Record<string, any>;
export type Row = { id: string; kind: string; file: string; data: Data };
export type QuickFixSpec = {
  fix_id: string;
  label: string;
  summary: string;
  safe?: boolean;
};
export type DependencyLink = { role: string; id: string };
export type Issue = {
  issue_key?: string;
  field?: string;
  hint?: string;
  code: string;
  message: string;
  severity: string;
  id?: string;
  variant?: string;
  drc?: boolean;
  allocations?: string[];
  file?: string;
  line?: number;
  actual_value?: string | number;
  threshold?: string | number;
  dependency_chain?: DependencyLink[];
  quick_fixes?: QuickFixSpec[];
};
export type ValidationStatus = 'fresh' | 'pending' | 'cancelled' | 'stale';
export type State = {
  recovery?: 'available' | 'conflict' | null;
  root: string;
  rows: Row[];
  files: string[];
  version: number;
  analyzed_revision?: number;
  validation_status?: ValidationStatus;
  read_only?: boolean;
  read_only_reason?: string | null;
  future_schema_version?: string | null;
  dirty: string[];
  undo: boolean;
  redo: boolean;
  issues: Issue[];
  coverage?: CoverageEntry[];
  network_analysis?: Record<string, Record<string, NetworkResult>>;
  release_blockers?: Issue[];
  resources?: Record<string, ArchitectureResourceReport>;
  trace_index?: Record<string, TraceIndex>;
  health_summary?: Record<string, HealthSummaryInfo>;
  layers: Record<string, string>;
  schemas: Record<string, Data>;
  active: Record<string, string[]>;
};
export type Snapshot = { graph: GraphPayload; preview: Record<string, Data> };
export type Draft = Row & {
  create?: boolean;
  relation?: boolean;
  position?: { x: number; y: number };
};
export type Reference = { id: string; file: string; path: string };
declare global {
  interface Window {
    studio: {
      request(method: string, params: Data): Promise<any>;
      dirty(value: boolean): void;
      onClose(handler: () => void): () => void;
      onExternalChange?(handler: () => void): () => void;
      onEvent?(handler: (payload: { event: string; params: Data }) => void): () => void;
      openPopout?(): Promise<{ open: boolean }>;
      syncPopout?(payload: Data): void;
      onPopoutState?(handler: (payload: Data) => void): () => void;
      commitFromPopout?(payload: Data): void;
      onPopoutCommit?(handler: (payload: Data) => void): () => void;
      exit(): void;
    };
  }
}

export const views = [
  'Overview',
  'Matrices',
  'Requirements',
  'Functions',
  'Interfaces',
  'Topology',
  'Deployment',
  'Variants',
  'Traceability',
  'Network',
  'Network Analysis',
  'Comm & QoS',
  'Diagnostics',
  'Cybersecurity',
  'Alternatives',
  'Power',
  'Hardware I/O',
  'Pinout',
  'Harness',
  'States',
  'Matrix',
  'Timing',
  'Safety',
] as const;
export type View = (typeof views)[number];
export const palettes: Partial<Record<View, string[]>> = {
  Requirements: ['requirements'],
  Interfaces: ['logical_components', 'functional_chains', 'signals', 'services'],
  Variants: ['variants', 'features'],
  Topology: ['ecus', 'networks'],
  Deployment: ['logical_components', 'ecus', 'software_allocations'],
  Functions: ['functions', 'logical_components'],
  Network: [
    'signals',
    'frames',
    'services',
    'networks',
    'communication_bindings',
    'signal_routings',
  ],
  Power: ['power_domains', 'ecus'],
  'Hardware I/O': ['io_allocations', 'ecus', 'logical_components'],
  Pinout: ['ecus', 'logical_components', 'networks', 'pinout_mappings'],
  Harness: ['harnesses', 'ecus', 'power_domains'],
  States: ['state_machines'],
};
export function label(name: string) {
  return name
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(
      /\b(Id|Ecu|Ecus|Asil|Can|Drc|Crc|Fmea|Dlc|Ip|Vlan|Did|Dtc|Dids|Dtcs|Alm|E2e|Phy|Vlans)\b/g,
      (s) => s.toUpperCase(),
    );
}
export const singular: Record<string, string> = {
  functions: 'Function',
  requirements: 'Requirement',
  variants: 'Variant',
  features: 'Feature',
  ecus: 'ECU',
  networks: 'Bus',
  ethernet_links: 'Ethernet link',
  logical_components: 'Component',
  functional_chains: 'Chain',
  power_domains: 'Power domain',
  communication_bindings: 'Binding',
  software_allocations: 'Allocation',
  state_machines: 'State machine',
  signal_routings: 'Gateway route',
  pinout_mappings: 'Pin mapping',
  io_allocations: 'I/O allocation',
  signals: 'Signal',
  frames: 'Frame',
  pdus: 'PDU',
  nm_clusters: 'NM cluster',
  services: 'Service',
  service_endpoints: 'Service endpoint',
  service_instances: 'Service instance',
  ethernet_flows: 'Ethernet flow',
  diagnostic_services: 'UDS service',
  diagnostic_paths: 'Diagnostic path',
  security_zones: 'Security zone',
  trust_boundaries: 'Trust boundary',
  access_rules: 'Access rule',
  cyber_assets: 'Cyber asset',
  security_data_flows: 'Security flow',
  threat_scenarios: 'Threat scenario',
  cybersecurity_goals: 'Cybersecurity goal',
  security_controls: 'Security control',
  idps_pipelines: 'IDPS pipeline',
  harnesses: 'Harness',
};
export function schemaFor(project: State, kind: string) {
  const root = project.schemas[project.layers[kind] ?? 'project']!;
  const schema = kind === 'project' ? root : root.properties[kind].items;
  const schemaVer = project.rows[0]?.data.schema_version;
  const since14: Record<string, string[]> = {
    requirements: ['version', 'acceptance_criteria', 'suspect_review', 'suspect_reason', 'content_hash'],
    variants: ['extends'],
    fmea_ratings: ['rating_rationale', 'residual_risk', 'review_status', 'actions', 'history'],
  };
  const since15: Record<string, string[]> = {
    frames: ['pdu_refs'],
    networks: ['allowed_vlan_routers', 'tsn_schedule_defined', 'failover_recovery_ms'],
  };
  const omit = [
    ...(!isSchema14(schemaVer) ? (since14[kind] ?? []) : []),
    ...(!isSchema15(schemaVer) ? (since15[kind] ?? []) : []),
  ];
  if (!omit.length) return { root, schema };
  const resolved = resolve(root, schema);
  const properties = Object.fromEntries(
    Object.entries(resolved.properties ?? {}).filter(([field]) => !omit.includes(field)),
  );
  return { root, schema: { ...resolved, properties } };
}
export function resolve(root: Data, schema: Data, value?: any): Data {
  if (schema.$ref) return root.$defs[schema.$ref.split('/').pop()];
  const choices = (schema.oneOf ?? schema.anyOf)?.filter((s: Data) => s.type !== 'null');
  if (!choices) return schema;
  const branch = choices.find(
    (s: Data) =>
      (s.type === 'array' && Array.isArray(value)) ||
      s.type === typeof value ||
      (value?.kind && resolve(root, s).properties?.kind?.const === value.kind),
  );
  return resolve(root, branch ?? choices[0], value);
}
export function initial(root: Data, schema: Data): any {
  const s = resolve(root, schema);
  if (s.const != null || s.default != null || s.enum) return s.const ?? s.default ?? s.enum[0];
  if (s.type === 'object')
    return Object.fromEntries(
      (s.required ?? []).map((k: string) => [k, initial(root, s.properties[k])]),
    );
  if (s.type === 'array')
    return Array.from({ length: s.minItems ?? 0 }, () => initial(root, s.items));
  if (s.type === 'boolean') return false;
  if (s.type === 'integer' || s.type === 'number')
    return s.minimum ?? (s.exclusiveMinimum ?? 0) + 1;
  return '';
}
export function newRow(project: State, kind: string, data: Data = {}): Draft {
  const { root, schema } = schemaFor(project, kind);
  const file =
    project.rows.find((r) => r.kind === kind)?.file ?? project.layers[kind] + '/' + kind + '.yaml';
  return { file, kind, id: '', create: true, data: { ...initial(root, schema), ...data } };
}
