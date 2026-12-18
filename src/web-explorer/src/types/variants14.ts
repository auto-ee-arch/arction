// Schema 1.4 variant model views (ADR 0043).
// graph.json `variants` mirrors analysis/variant_consistency.py::export_variants_payload;
// the RPC result types mirror editor/variant_ops.py.

export type FeatureValue = boolean | string;
/** Variant expression: a string expression or a shorthand list of variant/feature names. */
export type VariantSpec = string | string[];

/** Where a resolved feature value comes from. */
export type FeatureSource = 'default' | 'explicit' | 'inherited' | 'overridden';
export type ConstraintKind = 'requires' | 'excludes' | 'implies' | 'custom_expr';
export type ConstraintStatus = 'satisfied' | 'violated' | 'not_applicable' | 'invalid';
export type ConstraintOverallStatus = 'satisfied' | 'violated' | 'invalid';
export type VariantStatus = 'passed' | 'warning' | 'error' | 'blocked';
export type TrimCategory =
  | 'orphaned_receiver'
  | 'dangling_deployment'
  | 'broken_interface'
  | 'broken_chain'
  | 'unimplemented_function';

export interface FeatureDef {
  id: string;
  type: 'bool' | 'enum';
  default: FeatureValue;
  values?: string[];
  description?: string;
}

export interface VariantDef {
  id: string;
  name: string;
  description?: string;
  extends: string | null;
  /** The variant itself first, then its ancestors up to the root. */
  lineage: string[];
  inheritance_error?: string;
}

export interface InheritanceNode {
  id: string;
  name: string;
  extends: string | null;
  depth: number;
  children: InheritanceNode[];
}

export interface InheritanceTree {
  roots: InheritanceNode[];
  /** Variants in cycles or with unknown parents. */
  unresolved: string[];
}

export interface MatrixCell {
  value: FeatureValue;
  source: FeatureSource;
  /** Ancestor that supplied an inherited value. */
  from?: string;
  /** Value replaced by an override. */
  inherited_value?: FeatureValue;
}

export interface ResolvedFeature extends MatrixCell {
  id: string;
}

export interface FeatureMatrix {
  feature_ids: string[];
  variant_ids: string[];
  cells: Record<string, Record<string, MatrixCell>>;
}

export interface ConstraintDef {
  id: string;
  kind: ConstraintKind;
  when: VariantSpec;
  target?: VariantSpec;
  reason: string;
}

export interface ConstraintVariantResult {
  variant: string;
  status: ConstraintStatus;
  values: Record<string, FeatureValue>;
  message: string;
}

/** Full per-variant constraint result (RPC payloads). */
export interface ConstraintResult extends ConstraintVariantResult {
  constraint: string;
  kind: ConstraintKind;
  reason: string;
}

export interface ConstraintView extends ConstraintDef {
  status: ConstraintOverallStatus;
  results: ConstraintVariantResult[];
}

export interface TrimIssue {
  variant: string;
  category: TrimCategory;
  id: string;
  kind: string;
  severity: 'ERROR' | 'WARNING';
  message: string;
  missing: string[];
  field?: string;
  file?: string;
  line?: number | null;
}

export interface VariantsSummary {
  variants: number;
  features: number;
  constraints: number;
  violations: number;
  trim_errors: number;
}

/** graph.json `variants` (schema `arction.variants/1`). */
export interface VariantsPayload {
  schema: string;
  active_variant: string | null;
  features: FeatureDef[];
  variants: VariantDef[];
  tree: InheritanceTree;
  matrix: FeatureMatrix;
  constraints: ConstraintView[];
  consistency: Record<string, TrimIssue[]>;
  summary: VariantsSummary;
}

// ---------------------------------------------------------------------------
// RPC results (editor/variant_ops.py)
// ---------------------------------------------------------------------------

export interface VariantFinding {
  code: string;
  severity: string;
  message: string;
  id?: string | null;
  file?: string;
  line?: number | null;
  field?: string | null;
  variant?: string;
}

export interface ValidateAllVariant {
  id: string;
  name: string;
  extends: string | null;
  lineage: string[];
  features: ResolvedFeature[];
  constraints: ConstraintResult[];
  constraint_violations: number;
  trim_issues: TrimIssue[];
  errors: number;
  warnings: number;
  status: VariantStatus;
  key_findings: VariantFinding[];
  blocked?: string;
  inheritance_error?: string;
}

/** `variants.validateAll` result. */
export interface ValidateAllResult {
  status: VariantStatus;
  variant_count: number;
  features: FeatureDef[];
  constraints: ConstraintDef[];
  tree: InheritanceTree;
  variants: ValidateAllVariant[];
  global_errors: VariantFinding[];
}

export interface EntityDelta {
  added: string[];
  removed: string[];
  modified: { id: string; fields: string[] }[];
}

export interface FeatureDifference {
  id: string;
  base: FeatureValue | null;
  target: FeatureValue | null;
  base_source: FeatureSource | null;
  target_source: FeatureSource | null;
}

export interface VariantValidationStatus {
  status: VariantStatus;
  errors: number;
  warnings: number;
  constraint_violations: number;
}

/** `variants.compare` result. */
export interface CompareResult {
  base: string;
  target: string;
  features: FeatureDifference[];
  entities: Record<string, EntityDelta>;
  summary: { added: number; removed: number; modified: number };
  chains: {
    added: string[];
    removed: string[];
    modified: { id: string; base_steps: number; target_steps: number }[];
    base_count: number;
    target_count: number;
  };
  deployments: Record<string, EntityDelta>;
  validation?: Record<string, VariantValidationStatus>;
}

/** `variants.createDerivedPreview` / `variants.createDerived` result. */
export interface DerivedVariantPlan {
  valid: boolean;
  errors: string[];
  warnings: string[];
  file: string;
  variant: Record<string, unknown>;
  resolved_features: ResolvedFeature[];
  constraint_results: ConstraintResult[];
  row: Record<string, unknown>;
  state?: unknown;
}

/** `variants.upsertConstraintPreview` / `variants.upsertConstraint` result. */
export interface ConstraintPlan {
  valid: boolean;
  errors: string[];
  warnings: string[];
  mode: 'create' | 'update';
  file: string;
  constraint: Record<string, unknown>;
  results: ConstraintResult[];
  violations: number;
  row: Record<string, unknown>;
  state?: unknown;
}
