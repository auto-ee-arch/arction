import { useMemo, useState, type ReactNode } from 'react';
import type {
  ConstraintDef,
  ConstraintStatus,
  ConstraintView,
  FeatureValue,
  InheritanceNode,
  MatrixCell,
  TrimIssue,
  ValidateAllResult,
  VariantSpec,
  VariantStatus,
  VariantsPayload,
} from '../types/variants14';
import './variants.css';

// ---------------------------------------------------------------------------
// Shared formatting helpers (also used by the Studio Variants view)
// ---------------------------------------------------------------------------

export function formatFeatureValue(value: FeatureValue | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return value;
}

export function specText(spec: VariantSpec | null | undefined): string {
  if (spec === null || spec === undefined) return '';
  return Array.isArray(spec) ? `[${spec.map((s) => JSON.stringify(s)).join(', ')}]` : spec;
}

const KIND_LABEL: Record<string, string> = {
  requires: 'requires',
  excludes: 'excludes',
  implies: 'implies',
  custom_expr: 'must hold',
};

/** One-line engineering reading of a constraint, e.g. `hud requires adas`. */
export function constraintRule(c: Pick<ConstraintDef, 'kind' | 'when' | 'target'>): string {
  if (c.kind === 'custom_expr') return `${specText(c.when)} must hold`;
  return `${specText(c.when)} ${KIND_LABEL[c.kind] ?? c.kind} ${specText(c.target)}`;
}

export const CONSTRAINT_STATUS_LABEL: Record<ConstraintStatus, string> = {
  satisfied: 'Pass',
  violated: 'Fail',
  not_applicable: 'N/A',
  invalid: 'Invalid',
};

export const VARIANT_STATUS_LABEL: Record<VariantStatus, string> = {
  passed: 'Passed',
  warning: 'Warnings',
  error: 'Errors',
  blocked: 'Blocked',
};

const TRIM_LABEL: Record<string, string> = {
  orphaned_receiver: 'Orphaned receiver',
  dangling_deployment: 'Dangling deployment',
  broken_interface: 'Broken interface',
  broken_chain: 'Broken chain',
  unimplemented_function: 'Unimplemented function',
};

export function trimCategoryLabel(category: string): string {
  return TRIM_LABEL[category] ?? category.replaceAll('_', ' ');
}

/** Depth-first variant order following the inheritance tree, then unresolved variants. */
export function treeOrder(payload: Pick<VariantsPayload, 'tree' | 'variants'>): string[] {
  const out: string[] = [];
  const walk = (n: InheritanceNode) => {
    out.push(n.id);
    n.children.forEach(walk);
  };
  payload.tree.roots.forEach(walk);
  for (const v of payload.variants) if (!out.includes(v.id)) out.push(v.id);
  return out;
}

/**
 * Build the shared panel payload from a `variants.validateAll` result. Studio uses this when
 * the active graph cannot be built (drafts with errors); the result carries the same data.
 */
export function payloadFromValidateAll(result: ValidateAllResult): VariantsPayload {
  const cells: Record<string, Record<string, MatrixCell>> = {};
  for (const f of result.features) cells[f.id] = {};
  const consistency: Record<string, TrimIssue[]> = {};
  for (const v of result.variants) {
    consistency[v.id] = v.trim_issues;
    for (const rf of v.features) {
      const { id, ...cell } = rf;
      (cells[id] ??= {})[v.id] = cell;
    }
  }
  const constraints: ConstraintView[] = result.constraints.map((c) => {
    const results = result.variants.flatMap((v) =>
      v.constraints
        .filter((r) => r.constraint === c.id)
        .map((r) => ({ variant: r.variant, status: r.status, values: r.values, message: r.message })),
    );
    const status = results.some((r) => r.status === 'invalid')
      ? 'invalid'
      : results.some((r) => r.status === 'violated')
        ? 'violated'
        : 'satisfied';
    return { ...c, status, results };
  });
  return {
    schema: 'arction.variants/1',
    active_variant: null,
    features: result.features,
    variants: result.variants.map((v) => ({
      id: v.id,
      name: v.name,
      extends: v.extends,
      lineage: v.lineage,
      ...(v.inheritance_error ? { inheritance_error: v.inheritance_error } : {}),
    })),
    tree: result.tree,
    matrix: {
      feature_ids: Object.keys(cells).sort(),
      variant_ids: result.variants.map((v) => v.id).sort(),
      cells,
    },
    constraints,
    consistency,
    summary: {
      variants: result.variants.length,
      features: result.features.length,
      constraints: constraints.length,
      violations: result.variants.reduce((n, v) => n + v.constraint_violations, 0),
      trim_errors: result.variants.reduce(
        (n, v) => n + v.trim_issues.filter((t) => t.severity === 'ERROR').length,
        0,
      ),
    },
  };
}

/** Per-variant problem counts derived from the payload alone. */
export function variantProblems(payload: VariantsPayload) {
  const out: Record<string, { violations: number; trimErrors: number; trimWarnings: number }> = {};
  for (const v of payload.variants) out[v.id] = { violations: 0, trimErrors: 0, trimWarnings: 0 };
  for (const c of payload.constraints) {
    for (const r of c.results) {
      if ((r.status === 'violated' || r.status === 'invalid') && out[r.variant]) {
        out[r.variant]!.violations += 1;
      }
    }
  }
  for (const [vid, issues] of Object.entries(payload.consistency)) {
    if (!out[vid]) continue;
    for (const t of issues) {
      if (t.severity === 'ERROR') out[vid].trimErrors += 1;
      else out[vid].trimWarnings += 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

type Section = 'matrix' | 'constraints' | 'consistency';

export interface VariantsPanelProps {
  payload: VariantsPayload | null | undefined;
  /** Highlighted variant (column, tree node and trim issue filter). */
  selectedVariant?: string | null;
  onSelectVariant?: (variantId: string | null) => void;
  /** Navigate to an entity (constraint, trimmed receiver, ...). */
  onSelectEntity?: (entityId: string) => void;
  /** Optional per-variant verification status from `variants.validateAll`. */
  statuses?: Record<string, VariantStatus>;
  /** Extra content rendered under the heading (e.g., Studio actions). */
  toolbar?: ReactNode;
  emptyHint?: string;
}

function Value({ value }: { value: FeatureValue }) {
  const text = formatFeatureValue(value);
  return (
    <span className={`vpValue ${typeof value === 'boolean' ? (value ? 'on' : 'off') : 'enum'}`}>
      {text}
    </span>
  );
}

function cellTitle(fid: string, vid: string, cell: MatrixCell): string {
  const v = formatFeatureValue(cell.value);
  switch (cell.source) {
    case 'inherited':
      return `${fid} = ${v} in ${vid}, inherited from ${cell.from ?? 'parent'}`;
    case 'overridden':
      return `${fid} = ${v} in ${vid}, overrides inherited ${formatFeatureValue(cell.inherited_value)}`;
    case 'explicit':
      return `${fid} = ${v}, set by ${vid}`;
    default:
      return `${fid} = ${v} (feature default)`;
  }
}

const SOURCE_TAG: Record<string, string> = {
  overridden: 'override',
  inherited: 'inherited',
  default: 'default',
  explicit: 'set',
};

export function VariantsPanel({
  payload,
  selectedVariant,
  onSelectVariant,
  onSelectEntity,
  statuses,
  toolbar,
  emptyHint,
}: VariantsPanelProps) {
  const [section, setSection] = useState<Section>('matrix');
  const order = useMemo(() => (payload ? treeOrder(payload) : []), [payload]);
  const problems = useMemo(() => (payload ? variantProblems(payload) : {}), [payload]);
  const names = useMemo(
    () => new Map((payload?.variants ?? []).map((v) => [v.id, v.name])),
    [payload],
  );

  if (!payload) {
    return (
      <div className="variantsPanel">
        {toolbar}
        <p className="vpEmpty">
          {emptyHint ??
            'Variant data is not available in this snapshot. Re-export it with Arction 0.7 or later.'}
        </p>
      </div>
    );
  }

  const selected = selectedVariant && names.has(selectedVariant) ? selectedVariant : null;
  const select = (vid: string) => onSelectVariant?.(selected === vid ? null : vid);
  const entityButton = (id: string) =>
    onSelectEntity ? (
      <button type="button" className="vpLink" onClick={() => onSelectEntity(id)}>
        {id}
      </button>
    ) : (
      <code>{id}</code>
    );

  const statusDot = (vid: string) => {
    const status = statuses?.[vid];
    const p = problems[vid];
    const derived: VariantStatus =
      p && (p.violations || p.trimErrors) ? 'error' : p?.trimWarnings ? 'warning' : 'passed';
    const s = status ?? derived;
    const detail = p
      ? `${p.violations} constraint violation${p.violations === 1 ? '' : 's'}, ${p.trimErrors} trim error${p.trimErrors === 1 ? '' : 's'}`
      : '';
    return (
      <span
        className={`vpDot ${s}`}
        title={`${VARIANT_STATUS_LABEL[s]}${detail ? ` · ${detail}` : ''}`}
        aria-label={VARIANT_STATUS_LABEL[s]}
      />
    );
  };

  const renderNode = (n: InheritanceNode): ReactNode => (
    <li key={n.id}>
      <button
        type="button"
        className={`vpNode ${selected === n.id ? 'active' : ''}`}
        onClick={() => select(n.id)}
        aria-pressed={selected === n.id}
      >
        {statusDot(n.id)}
        <span className="vpNodeName">{n.name}</span>
        <code>{n.id}</code>
      </button>
      {n.children.length > 0 && <ul>{n.children.map(renderNode)}</ul>}
    </li>
  );

  const trimEntries = order
    .filter((vid) => !selected || vid === selected)
    .map((vid) => [vid, payload.consistency[vid] ?? []] as const);
  const trimTotal = trimEntries.reduce((n, [, items]) => n + items.length, 0);

  return (
    <div className="variantsPanel">
      <div className="vpHead">
        <div>
          <h2>Vehicle variants</h2>
          <p className="vpSummary">
            {payload.summary.variants} variant{payload.summary.variants === 1 ? '' : 's'} ·{' '}
            {payload.summary.features} feature{payload.summary.features === 1 ? '' : 's'} ·{' '}
            {payload.summary.constraints} constraint{payload.summary.constraints === 1 ? '' : 's'} ·{' '}
            <span className={payload.summary.violations ? 'bad' : 'good'}>
              {payload.summary.violations} violation{payload.summary.violations === 1 ? '' : 's'}
            </span>{' '}
            ·{' '}
            <span className={payload.summary.trim_errors ? 'bad' : 'good'}>
              {payload.summary.trim_errors} trim error{payload.summary.trim_errors === 1 ? '' : 's'}
            </span>
          </p>
        </div>
        {toolbar}
      </div>

      {payload.variants.length === 0 ? (
        <p className="vpEmpty">No vehicle variants are declared. The whole model is one variant.</p>
      ) : (
        <div className="vpBody">
          <aside className="vpTree" aria-label="Variant inheritance">
            <h3>Inheritance</h3>
            <ul>{payload.tree.roots.map(renderNode)}</ul>
            {payload.tree.unresolved.length > 0 && (
              <div className="vpUnresolved">
                <h4>Unresolved</h4>
                <ul>
                  {payload.tree.unresolved.map((vid) => {
                    const v = payload.variants.find((x) => x.id === vid);
                    return (
                      <li key={vid}>
                        <button type="button" className="vpNode" onClick={() => select(vid)}>
                          <span className="vpDot error" />
                          <code>{vid}</code>
                        </button>
                        {v?.inheritance_error && (
                          <small className="bad">{v.inheritance_error}</small>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </aside>

          <section className="vpMain">
            <div className="vpTabs" role="tablist" aria-label="Variant analysis">
              {(
                [
                  ['matrix', 'Feature matrix'],
                  ['constraints', `Constraints (${payload.constraints.length})`],
                  ['consistency', `Trim consistency (${trimTotal})`],
                ] as const
              ).map(([id, text]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={section === id}
                  className={section === id ? 'active' : ''}
                  onClick={() => setSection(id)}
                >
                  {text}
                </button>
              ))}
            </div>

            {section === 'matrix' && (
              <div className="vpScroll">
                {payload.matrix.feature_ids.length === 0 ? (
                  <p className="vpEmpty">No features are declared.</p>
                ) : (
                  <table className="vpMatrix" aria-label="Resolved feature matrix">
                    <thead>
                      <tr>
                        <th scope="col">Feature</th>
                        {order.map((vid) => (
                          <th
                            key={vid}
                            scope="col"
                            className={selected === vid ? 'sel' : ''}
                            title={payload.variants.find((v) => v.id === vid)?.lineage.join(' → ')}
                          >
                            <button type="button" className="vpColBtn" onClick={() => select(vid)}>
                              {names.get(vid) ?? vid}
                            </button>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {payload.matrix.feature_ids.map((fid) => {
                        const def = payload.features.find((f) => f.id === fid);
                        return (
                          <tr key={fid}>
                            <th scope="row" title={def?.description}>
                              <code>{fid}</code>
                              {def && (
                                <small>
                                  {def.type === 'enum' ? (def.values ?? []).join(' | ') : 'bool'}
                                </small>
                              )}
                            </th>
                            {order.map((vid) => {
                              const cell = payload.matrix.cells[fid]?.[vid];
                              if (!cell) {
                                return (
                                  <td key={vid} className={selected === vid ? 'sel' : ''}>
                                    —
                                  </td>
                                );
                              }
                              return (
                                <td
                                  key={vid}
                                  data-source={cell.source}
                                  data-testid={`cell-${fid}-${vid}`}
                                  className={`vpCell ${cell.source} ${selected === vid ? 'sel' : ''}`}
                                  title={cellTitle(fid, vid, cell)}
                                >
                                  <Value value={cell.value} />
                                  <span className="vpTag">{SOURCE_TAG[cell.source]}</span>
                                  {cell.source === 'overridden' && cell.inherited_value !== undefined && (
                                    <span className="vpWas">was {formatFeatureValue(cell.inherited_value)}</span>
                                  )}
                                  {cell.source === 'inherited' && cell.from && (
                                    <span className="vpWas">from {cell.from}</span>
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
                <p className="vpLegend">
                  <span className="vpCell overridden">override</span> set by this variant over its
                  parent · <span className="vpCell inherited">inherited</span> from an ancestor ·{' '}
                  <span className="vpCell default">default</span> feature default ·{' '}
                  <span className="vpCell explicit">set</span> set by a root variant
                </p>
              </div>
            )}

            {section === 'constraints' && (
              <div className="vpScroll">
                {payload.constraints.length === 0 ? (
                  <p className="vpEmpty">No feature constraints are declared.</p>
                ) : (
                  <ul className="vpConstraints">
                    {payload.constraints.map((c) => {
                      const failed = c.results.filter(
                        (r) => r.status === 'violated' || r.status === 'invalid',
                      );
                      return (
                        <li key={c.id} className={`vpConstraint ${c.status}`}>
                          <div className="vpConstraintHead">
                            <span className={`vpBadge ${c.status}`}>
                              {c.status === 'satisfied'
                                ? 'Pass'
                                : c.status === 'violated'
                                  ? `Fail · ${failed.length}`
                                  : 'Invalid'}
                            </span>
                            {entityButton(c.id)}
                            <span className="vpKind">{c.kind}</span>
                            <code className="vpRule">{constraintRule(c)}</code>
                          </div>
                          <p className="vpReason">{c.reason}</p>
                          <div className="vpChips">
                            {order.map((vid) => {
                              const r = c.results.find((x) => x.variant === vid);
                              if (!r) return null;
                              return (
                                <span
                                  key={vid}
                                  className={`vpChip ${r.status} ${selected === vid ? 'sel' : ''}`}
                                  title={
                                    Object.entries(r.values)
                                      .map(([k, v]) => `${k}=${formatFeatureValue(v)}`)
                                      .join(', ') || undefined
                                  }
                                >
                                  {names.get(vid) ?? vid}: {CONSTRAINT_STATUS_LABEL[r.status]}
                                </span>
                              );
                            })}
                          </div>
                          {failed.length > 0 && (
                            <ul className="vpFailures">
                              {failed.map((r) => (
                                <li key={r.variant} role="alert">
                                  <strong>{names.get(r.variant) ?? r.variant}</strong>{' '}
                                  {Object.entries(r.values)
                                    .map(([k, v]) => `${k}=${formatFeatureValue(v)}`)
                                    .join(', ')}
                                  {r.message && <small>{r.message}</small>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            {section === 'consistency' && (
              <div className="vpScroll">
                {selected && (
                  <p className="vpFilter">
                    Showing {names.get(selected) ?? selected} only.{' '}
                    <button type="button" className="vpLink" onClick={() => onSelectVariant?.(null)}>
                      Show all
                    </button>
                  </p>
                )}
                {trimEntries.map(([vid, items]) => (
                  <div key={vid} className="vpTrimGroup">
                    <h4>
                      {statusDot(vid)} {names.get(vid) ?? vid}{' '}
                      <small>
                        {items.length === 0
                          ? 'No orphaned receivers or dangling deployments'
                          : `${items.length} issue${items.length === 1 ? '' : 's'}`}
                      </small>
                    </h4>
                    {items.length > 0 && (
                      <ul>
                        {items.map((t, i) => (
                          <li key={`${t.id}-${i}`} className={t.severity === 'ERROR' ? 'err' : 'warn'}>
                            <span className={`vpBadge ${t.severity === 'ERROR' ? 'violated' : 'warning'}`}>
                              {trimCategoryLabel(t.category)}
                            </span>
                            {entityButton(t.id)}
                            <span>{t.message}</span>
                            {t.missing.length > 0 && (
                              <small>
                                Trimmed: {t.missing.join(', ')}
                              </small>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
