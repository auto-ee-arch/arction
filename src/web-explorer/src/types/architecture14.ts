// Schema 1.4 / Arction 0.7 architecture views (ADR 0042: ARC01, ARC02, ARC03).
// Mirrors src/arction/analysis/related_objects.py::export_architecture_payload (graph.json
// `architecture_views`) and the RPC handlers in src/arction/editor/architecture_ops.py.

// ---------------------------------------------------------------------------------------
// ARC01: requirement governance and direct vs end-to-end traceability
// ---------------------------------------------------------------------------------------

export type TraceHop =
  | 'direct_link'
  | 'implementation'
  | 'deployment'
  | 'binding'
  | 'child_requirement';

export interface CoverageRatio {
  covered: number;
  total: number;
  percent: number | null;
  /** Requirement IDs without coverage (capped in graph.json). */
  missing: string[];
}

/** One explicitly missing hop on a requirement's end-to-end realization path. */
export interface TraceGap {
  requirement_id: string;
  hop: TraceHop;
  entity_id: string;
  entity_kind: string;
  message: string;
  path: string[];
}

export interface SuspectItem {
  id: string;
  title: string;
  parent_ref: string | null;
  reason: string | null;
}

export interface SuspectCandidate {
  id: string;
  title: string;
  stored_hash: string;
  current_hash: string;
  downstream: string[];
  message: string;
}

export interface OrphanItem {
  id: string;
  title: string;
  parent_ref: string | null;
  asil: string;
}

export type HashState = 'current' | 'drifted' | 'unbaselined';

/** Per-requirement governance row in graph.json (keyed by requirement ID). */
export interface RequirementGovernanceEntry {
  version: string;
  acceptance_criteria: number;
  hash_state: HashState;
  suspect_review: boolean;
  orphan: boolean;
}

/** Per-requirement governance row returned by analysis.requirementGovernance. */
export interface RequirementGovernanceRow extends RequirementGovernanceEntry {
  id: string;
  content_hash: string | null;
}

export interface RequirementGovernancePayload {
  schema_supported: boolean;
  total: number;
  counts: { suspects: number; suspect_candidates: number; orphans: number };
  suspects: SuspectItem[];
  suspect_candidates: SuspectCandidate[];
  orphans: OrphanItem[];
  requirements: Record<string, RequirementGovernanceEntry>;
}

export interface RequirementTraceStatus {
  direct_link: boolean;
  end_to_end: boolean;
  gap_count: number;
}

export interface ArchitectureTraceabilityPayload {
  direct_link_coverage: CoverageRatio;
  end_to_end_trace_coverage: CoverageRatio;
  gaps: TraceGap[];
  gap_count: number;
  gaps_truncated: boolean;
  requirements: Record<string, RequirementTraceStatus>;
}

// ---------------------------------------------------------------------------------------
// ARC03: related objects
// ---------------------------------------------------------------------------------------

export const RELATED_CATEGORIES = [
  'direct',
  'indirect',
  'shared',
  'cross_variant',
  'missing_relations',
] as const;
export type RelatedCategory = (typeof RELATED_CATEGORIES)[number];

export interface CappedIds {
  ids: string[];
  count: number;
  truncated: boolean;
}

export interface MissingRelationCompact {
  relation: string;
  id: string;
  message: string;
}

/** Compact related-object entry of one function or chain in graph.json. */
export interface RelatedObjectsCompact {
  direct: CappedIds;
  indirect: CappedIds;
  shared: CappedIds;
  cross_variant?: CappedIds & { variants: Record<string, string[]> };
  missing: { items: MissingRelationCompact[]; count: number; truncated: boolean };
}

export interface RelatedObjectsIndex {
  functions: Record<string, RelatedObjectsCompact>;
  chains: Record<string, RelatedObjectsCompact>;
  list_cap: number;
  /** Scope of cross-variant comparisons in this export. */
  cross_variant: string;
}

export interface ArchitectureViewsPayload {
  schema: string;
  requirement_governance: RequirementGovernancePayload;
  traceability: ArchitectureTraceabilityPayload;
  related_objects: RelatedObjectsIndex;
}

/** One related object returned by analysis.relatedObjects. */
export interface RelatedObjectItem {
  id: string;
  kind: string;
  name: string;
  relation: string;
  path: string[];
  /** direct / indirect: also referenced by >= 2 functions. */
  shared?: boolean;
  /** shared */
  shared_by?: string[];
  shared_count?: number;
  other_functions?: number;
  /** cross_variant */
  variants?: string[];
  /** missing_relations */
  message?: string;
}

export interface RelatedObjectsResult {
  entity_id: string;
  variant: string | null;
  active: boolean;
  kind: string;
  name: string;
  direct: RelatedObjectItem[];
  indirect: RelatedObjectItem[];
  shared: RelatedObjectItem[];
  cross_variant: RelatedObjectItem[];
  missing_relations: RelatedObjectItem[];
  summary: Record<RelatedCategory, number>;
  graph_errors?: number;
}

// ---------------------------------------------------------------------------------------
// RPC payloads (Studio)
// ---------------------------------------------------------------------------------------

/** analysis.requirementGovernance */
export interface RequirementGovernanceReport {
  schema_supported: boolean;
  total: number;
  suspects: SuspectItem[];
  suspect_candidates: SuspectCandidate[];
  orphans: OrphanItem[];
  requirements: RequirementGovernanceRow[];
  graph_errors?: number;
}

export interface RequirementEndToEnd {
  requirement_id: string;
  direct_link: boolean;
  direct_links: string[];
  children: string[];
  end_to_end: boolean;
  gaps: TraceGap[];
}

/** analysis.traceCoverage */
export interface EndToEndTraceReport {
  direct_link_coverage: CoverageRatio;
  end_to_end_trace_coverage: CoverageRatio;
  requirements: RequirementEndToEnd[];
  gaps: TraceGap[];
  variant?: string | null;
  graph_errors?: number;
}

export interface PreviewChange {
  action: 'create' | 'update';
  id: string;
  kind: string;
  file: string;
  before?: Record<string, unknown>;
  after: Record<string, unknown>;
}

interface PlanReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  affected_ids?: string[];
  changes?: PreviewChange[];
  diff?: string;
  applied?: boolean;
  /** Present on apply: the new Studio project state. */
  state?: unknown;
}

export interface ChildRequirementInput {
  title: string;
  id?: string;
  description?: string;
  asil?: string;
  status?: string;
  acceptance_criteria?: string[];
  function_refs?: string[];
}

/** requirements.batchCreateChildren[Preview] */
export interface BatchChildrenReport extends PlanReport {
  parent_id: string | null;
  children: {
    id: string;
    title: string;
    generated_id: boolean;
    function_refs: string[];
    asil: string;
  }[];
  function_updates: { id: string; added_req_refs: string[] }[];
}

export interface SuspectMark {
  id: string;
  reason: string;
  already_suspect: boolean;
  changed: boolean;
}

/** requirements.update[Preview] */
export interface RequirementUpdateReport extends PlanReport {
  id: string | null;
  changed_fields: string[];
  content_hash: { before: string | null; after: string } | null;
  suspects: SuspectMark[];
}

/** requirements.clearSuspect */
export interface ClearSuspectReport extends PlanReport {
  cleared: string[];
}

/** requirements.markDriftSuspects[Preview] */
export interface DriftReport extends PlanReport {
  drifted: string[];
  suspects: SuspectMark[];
}

export type PortAction = 'create' | 'reuse' | null;

export interface PortEnd {
  component: string;
  port: string | null;
  direction: 'in' | 'out';
  port_ref?: string;
  action: PortAction;
}

export interface InterfaceSpec {
  kind: 'signal' | 'service';
  name: string;
  id?: string;
  datatype?: string;
  bit_length?: number;
}

export interface ConnectPortsParams {
  from_component: string;
  to_component: string;
  from_port?: string;
  to_port?: string;
  interface?: string | InterfaceSpec;
  chain?: { id?: string; name?: string; e2e_latency_budget_ms?: number };
  variant?: string;
}

/** functional.connectPortsPreview / functional.connectPortsApply */
export interface ConnectPortsReport extends PlanReport {
  from: PortEnd | null;
  to: PortEnd | null;
  interface: {
    id: string;
    kind: 'signal' | 'service';
    name: string;
    action: 'create' | 'reuse';
    matched_by: 'id' | 'name' | 'new' | 'port';
  } | null;
  chain: {
    id: string;
    name: string | null;
    action: 'create' | 'extend' | 'reuse';
    step_action: 'create' | 'reuse';
    step: { from: string; to: string; interface: string };
  } | null;
}
