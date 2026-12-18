import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { GitCompare, ListChecks, Plus, RefreshCw } from 'lucide-react';
import {
  CONSTRAINT_STATUS_LABEL,
  VARIANT_STATUS_LABEL,
  VariantsPanel,
  constraintRule,
  formatFeatureValue,
  payloadFromValidateAll,
  specText,
  treeOrder,
  trimCategoryLabel,
} from '../components/VariantsPanel';
import { isSchema14 } from '../lib/schemaVersion';
import type {
  CompareResult,
  ConstraintKind,
  ConstraintPlan,
  ConstraintResult,
  ConstraintView,
  DerivedVariantPlan,
  EntityDelta,
  FeatureValue,
  ResolvedFeature,
  ValidateAllResult,
  VariantFinding,
  VariantSpec,
  VariantStatus,
  VariantsPayload,
} from '../types/variants14';
import type { Data, Issue, State } from './model';
import '../components/variants.css';

type Pane = 'overview' | 'constraints' | 'validate' | 'compare' | 'derive' | 'catalog';

export interface VariantsViewProps {
  project: State;
  /** Variant whose graph Studio previews (`project.getGraph`). */
  previewVariant: string;
  request: (method: string, params?: Data) => Promise<any>;
  /** True in variant preview mode or for read-only projects. */
  readOnly: boolean;
  onApplied: (state: State, message: string, focusId?: string) => void;
  onIssue: (issue: Issue) => void;
  onSelect: (id: string) => void;
  /** Generic feature/variant catalog editing (kept reachable as a sub-tab). */
  catalog: ReactNode;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function Messages({ errors, warnings }: { errors?: string[]; warnings?: string[] }) {
  return (
    <>
      {errors && errors.length > 0 && (
        <ul className="vvErrors" role="alert">
          {errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {warnings && warnings.length > 0 && (
        <ul className="vvWarnings">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
    </>
  );
}

function ConstraintResultsTable({ results }: { results: ConstraintResult[] }) {
  if (!results.length) return null;
  return (
    <table className="vvTable" aria-label="Constraint results per variant">
      <thead>
        <tr>
          <th>Variant</th>
          <th>Result</th>
          <th>Values</th>
          <th>Explanation</th>
        </tr>
      </thead>
      <tbody>
        {results.map((r) => (
          <tr key={`${r.constraint}-${r.variant}`}>
            <td>
              <code>{r.variant}</code>
            </td>
            <td>
              <span className={`vpBadge ${r.status}`}>{CONSTRAINT_STATUS_LABEL[r.status]}</span>
            </td>
            <td>
              {Object.entries(r.values)
                .map(([k, v]) => `${k}=${formatFeatureValue(v)}`)
                .join(', ')}
            </td>
            <td>{r.message}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------------------
// Feature constraints editor
// ---------------------------------------------------------------------------

interface ConstraintForm {
  id: string;
  kind: ConstraintKind;
  when: string;
  target: string;
  reason: string;
}

const EMPTY_CONSTRAINT: ConstraintForm = {
  id: 'fcon:',
  kind: 'requires',
  when: '',
  target: '',
  reason: '',
};

const KIND_HELP: Record<ConstraintKind, string> = {
  requires: 'Whenever “When” holds, “Target” must hold.',
  implies: 'Whenever “When” holds, “Target” must hold (logical implication).',
  excludes: '“When” and “Target” must never hold together.',
  custom_expr: '“When” must hold for every variant.',
};

function ConstraintsPane({
  payload,
  canWrite,
  request,
  onApplied,
  onSelect,
  writeHint,
}: {
  payload: VariantsPayload | null;
  canWrite: boolean;
  request: VariantsViewProps['request'];
  onApplied: VariantsViewProps['onApplied'];
  onSelect: (id: string) => void;
  writeHint: string;
}) {
  const [form, setForm] = useState<ConstraintForm | null>(null);
  const [original, setOriginal] = useState<ConstraintView | null>(null);
  const [plan, setPlan] = useState<ConstraintPlan | null>(null);
  const [planKey, setPlanKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Keep list-form specs (`["a", "b"]`) as lists unless the user edits them.
  const toSpec = (text: string, prev: VariantSpec | undefined): VariantSpec =>
    Array.isArray(prev) && text === specText(prev) ? prev : text.trim();
  const params = (f: ConstraintForm): Data => ({
    constraint: {
      id: f.id.trim(),
      kind: f.kind,
      when: toSpec(f.when, original?.when),
      ...(f.kind === 'custom_expr' ? {} : { target: toSpec(f.target, original?.target) }),
      reason: f.reason.trim(),
    },
  });
  const key = form ? JSON.stringify(params(form)) : '';

  const open = (c: ConstraintView | null) => {
    setOriginal(c);
    setForm(
      c
        ? {
            id: c.id,
            kind: c.kind,
            when: specText(c.when),
            target: specText(c.target),
            reason: c.reason,
          }
        : { ...EMPTY_CONSTRAINT },
    );
    setPlan(null);
    setError('');
  };
  const update = (patch: Partial<ConstraintForm>) => setForm((f) => (f ? { ...f, ...patch } : f));

  async function preview() {
    if (!form) return;
    setBusy(true);
    setError('');
    try {
      const res: ConstraintPlan = await request('variants.upsertConstraintPreview', params(form));
      setPlan(res);
      setPlanKey(key);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function apply() {
    if (!form) return;
    setBusy(true);
    setError('');
    try {
      const res: ConstraintPlan = await request('variants.upsertConstraint', params(form));
      if (res?.state) {
        onApplied(
          res.state as State,
          `Constraint ${form.id.trim()} ${res.mode === 'update' ? 'updated' : 'created'}`,
        );
      }
      setForm(null);
      setPlan(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const features = payload?.features ?? [];
  const constraints = payload?.constraints ?? [];
  const fresh = plan !== null && planKey === key;

  return (
    <div className="vvPane">
      <div className="vvRow">
        <h2>Feature constraints</h2>
        <span className="vvGrow" style={{ flex: 1 }} />
        <button
          type="button"
          className="vvBtn"
          disabled={!canWrite || busy}
          title={canWrite ? undefined : writeHint}
          onClick={() => open(null)}
        >
          <Plus size={14} /> New constraint
        </button>
      </div>
      <p className="vvHelp">
        Declare which feature combinations are legal. Every variant is checked (DRC-VAR-001);
        violations block release.
      </p>
      {constraints.length === 0 ? (
        <p className="vpEmpty">No feature constraints are declared.</p>
      ) : (
        <ul className="vvConstraintList">
          {constraints.map((c) => {
            const failed = c.results.filter(
              (r) => r.status === 'violated' || r.status === 'invalid',
            ).length;
            return (
              <li key={c.id}>
                <span className={`vpBadge ${c.status}`}>
                  {c.status === 'satisfied' ? 'Pass' : c.status === 'invalid' ? 'Invalid' : `Fail · ${failed}`}
                </span>
                <code>{c.id}</code>
                <code className="vpRule">{constraintRule(c)}</code>
                <span className="vvGrow vvHelp">{c.reason}</span>
                <button
                  type="button"
                  className="vvBtn"
                  disabled={!canWrite || busy}
                  title={canWrite ? undefined : writeHint}
                  onClick={() => open(c)}
                >
                  Edit
                </button>
                <button type="button" className="vvBtn" onClick={() => onSelect(c.id)}>
                  Inspect
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {form && (
        <section aria-label="Constraint editor" className="vvPane" style={{ padding: 0 }}>
          <h3>{original ? `Edit ${original.id}` : 'New constraint'}</h3>
          <div className="vvGrid">
            <label htmlFor="vv-con-id">ID</label>
            <input
              id="vv-con-id"
              value={form.id}
              disabled={!!original}
              onChange={(e) => update({ id: e.target.value })}
              placeholder="fcon:hud_requires_adas"
            />
            <label htmlFor="vv-con-kind">Kind</label>
            <select
              id="vv-con-kind"
              value={form.kind}
              onChange={(e) => update({ kind: e.target.value as ConstraintKind })}
            >
              <option value="requires">requires</option>
              <option value="excludes">excludes</option>
              <option value="implies">implies</option>
              <option value="custom_expr">custom expression</option>
            </select>
            <span />
            <span className="vvHelp">{KIND_HELP[form.kind]}</span>
            <label htmlFor="vv-con-when">{form.kind === 'custom_expr' ? 'Expression' : 'When'}</label>
            <input
              id="vv-con-when"
              value={form.when}
              onChange={(e) => update({ when: e.target.value })}
              placeholder="hud && region == &quot;EU&quot;"
            />
            {form.kind !== 'custom_expr' && (
              <>
                <label htmlFor="vv-con-target">Target</label>
                <input
                  id="vv-con-target"
                  value={form.target}
                  onChange={(e) => update({ target: e.target.value })}
                  placeholder="adas"
                />
              </>
            )}
            <label htmlFor="vv-con-reason">Reason</label>
            <textarea
              id="vv-con-reason"
              value={form.reason}
              onChange={(e) => update({ reason: e.target.value })}
              placeholder="Engineering rationale shown when a variant violates this rule"
            />
            <span />
            <span className="vvHelp">
              Features:{' '}
              {features.length
                ? features
                    .map((f) =>
                      f.type === 'enum' ? `${f.id} ∈ {${(f.values ?? []).join(', ')}}` : f.id,
                    )
                    .join(' · ')
                : 'none declared'}
              . Operators: &amp;&amp; || ! == != in [...]
            </span>
          </div>
          {error && (
            <ul className="vvErrors" role="alert">
              <li>{error}</li>
            </ul>
          )}
          {plan && <Messages errors={plan.errors} warnings={plan.warnings} />}
          {fresh && plan.valid && (
            <p className="vvHelp">
              Preview: {plan.mode === 'update' ? 'updates' : 'creates'} <code>{String(plan.constraint.id)}</code> in{' '}
              <code>{plan.file}</code> · {plan.violations} variant
              {plan.violations === 1 ? '' : 's'} would violate it.
            </p>
          )}
          {plan && <ConstraintResultsTable results={plan.results} />}
          <div className="vvRow">
            <button type="button" className="vvBtn" disabled={busy} onClick={() => void preview()}>
              Preview
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !canWrite || !fresh || !plan?.valid}
              title={!fresh ? 'Preview the current values first' : undefined}
              onClick={() => void apply()}
            >
              Apply
            </button>
            <button type="button" className="vvBtn" disabled={busy} onClick={() => setForm(null)}>
              Cancel
            </button>
            {plan && !fresh && <span className="vvHelp">Values changed since preview.</span>}
          </div>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Derived variant
// ---------------------------------------------------------------------------

function DerivePane({
  payload,
  initialParent,
  canWrite,
  request,
  onApplied,
  onDone,
  writeHint,
}: {
  payload: VariantsPayload | null;
  initialParent: string;
  canWrite: boolean;
  request: VariantsViewProps['request'];
  onApplied: VariantsViewProps['onApplied'];
  onDone: () => void;
  writeHint: string;
}) {
  const variants = payload?.variants ?? [];
  const [parent, setParent] = useState(initialParent || variants[0]?.id || '');
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [overrides, setOverrides] = useState<Record<string, FeatureValue>>({});
  const [plan, setPlan] = useState<DerivedVariantPlan | null>(null);
  const [planKey, setPlanKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!parent && variants.length) setParent(variants[0]!.id);
  }, [variants, parent]);

  const params: Data = {
    id: id.trim(),
    name: name.trim() || id.trim(),
    extends: parent,
    overrides,
    ...(description.trim() ? { description: description.trim() } : {}),
  };
  const key = JSON.stringify(params);
  const fresh = plan !== null && planKey === key;

  async function preview() {
    setBusy(true);
    setError('');
    try {
      const res: DerivedVariantPlan = await request('variants.createDerivedPreview', params);
      setPlan(res);
      setPlanKey(key);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    setBusy(true);
    setError('');
    try {
      const res: DerivedVariantPlan = await request('variants.createDerived', params);
      if (res?.state) onApplied(res.state as State, `Variant ${params.id} created`);
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const setOverride = (fid: string, raw: string) =>
    setOverrides((prev) => {
      const next = { ...prev };
      if (raw === '') delete next[fid];
      else next[fid] = payload?.features.find(f => f.id === fid)?.type === 'bool' ? raw === 'true' : raw;
      return next;
    });

  return (
    <div className="vvPane">
      <h2>New derived variant</h2>
      <p className="vvHelp">
        The new variant inherits every feature value from its parent. Override only what differs.
      </p>
      <div className="vvGrid">
        <label htmlFor="vv-der-parent">Extends</label>
        <select id="vv-der-parent" value={parent} onChange={(e) => setParent(e.target.value)}>
          {treeOrder(payload ?? { tree: { roots: [], unresolved: [] }, variants }).map((vid) => (
            <option key={vid} value={vid}>
              {variants.find((v) => v.id === vid)?.name ?? vid} ({vid})
            </option>
          ))}
        </select>
        <label htmlFor="vv-der-id">ID</label>
        <input id="vv-der-id" value={id} onChange={(e) => setId(e.target.value)} placeholder="low_trim" />
        <label htmlFor="vv-der-name">Name</label>
        <input id="vv-der-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Low trim" />
        <label htmlFor="vv-der-desc">Description</label>
        <input id="vv-der-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <h3>Feature overrides</h3>
      {(payload?.features ?? []).length === 0 ? (
        <p className="vpEmpty">No features are declared.</p>
      ) : (
        <div className="vvOverrides">
          {(payload?.features ?? []).map((f) => {
            const inherited = payload?.matrix.cells[f.id]?.[parent]?.value ?? f.default;
            const options = f.type === 'enum' ? (f.values ?? []) : ['true', 'false'];
            const current = f.id in overrides ? formatFeatureValue(overrides[f.id]) : '';
            return (
              <div key={f.id} style={{ display: 'contents' }}>
                <label htmlFor={`vv-ovr-${f.id}`}>
                  <code>{f.id}</code>
                </label>
                <select
                  id={`vv-ovr-${f.id}`}
                  value={current}
                  onChange={(e) => setOverride(f.id, e.target.value)}
                >
                  <option value="">Inherit ({formatFeatureValue(inherited)})</option>
                  {options.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
                <span className="vvHelp">{f.description}</span>
              </div>
            );
          })}
        </div>
      )}
      {error && (
        <ul className="vvErrors" role="alert">
          <li>{error}</li>
        </ul>
      )}
      {plan && <Messages errors={plan.errors} warnings={plan.warnings} />}
      {plan && plan.resolved_features.length > 0 && (
        <table className="vvTable" aria-label="Resolved features preview">
          <thead>
            <tr>
              <th>Feature</th>
              <th>Value</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {plan.resolved_features.map((rf: ResolvedFeature) => (
              <tr key={rf.id}>
                <td>
                  <code>{rf.id}</code>
                </td>
                <td>{formatFeatureValue(rf.value)}</td>
                <td>
                  {rf.source}
                  {rf.from ? ` from ${rf.from}` : ''}
                  {rf.source === 'overridden' && rf.inherited_value !== undefined
                    ? ` (was ${formatFeatureValue(rf.inherited_value)})`
                    : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {plan && <ConstraintResultsTable results={plan.constraint_results} />}
      {fresh && plan.valid && (
        <p className="vvHelp">
          Preview: creates <code>{params.id}</code> in <code>{plan.file}</code>.
        </p>
      )}
      <div className="vvRow">
        <button type="button" className="vvBtn" disabled={busy} onClick={() => void preview()}>
          Preview
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !canWrite || !fresh || !plan?.valid}
          title={!canWrite ? writeHint : !fresh ? 'Preview the current values first' : undefined}
          onClick={() => void create()}
        >
          Create variant
        </button>
        <button type="button" className="vvBtn" disabled={busy} onClick={onDone}>
          Cancel
        </button>
        {plan && !fresh && <span className="vvHelp">Values changed since preview.</span>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Batch validation
// ---------------------------------------------------------------------------

function ValidatePane({
  result,
  stale,
  busy,
  error,
  onRun,
  onIssue,
}: {
  result: ValidateAllResult | null;
  stale: boolean;
  busy: boolean;
  error: string;
  onRun: () => void;
  onIssue: (finding: VariantFinding, variant: string) => void;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  return (
    <div className="vvPane">
      <div className="vvRow">
        <h2>Validate all variants</h2>
        {result && (
          <span className={`vpBadge ${stale ? 'stale' : result.status}`}>
            {stale ? 'Outdated' : VARIANT_STATUS_LABEL[result.status]}
          </span>
        )}
        <span style={{ flex: 1 }} />
        <button type="button" className="primary" disabled={busy} onClick={onRun}>
          <ListChecks size={14} /> {busy ? 'Validating…' : 'Validate all'}
        </button>
      </div>
      <p className="vvHelp">
        Slices every variant and checks it independently: feature constraints, trim consistency
        and design rules.
      </p>
      {error && (
        <ul className="vvErrors" role="alert">
          <li>{error}</li>
        </ul>
      )}
      {stale && result && <p className="vvHelp">The design changed since this run. Validate again.</p>}
      {result && result.global_errors.length > 0 && (
        <ul className="vvErrors" role="alert">
          {result.global_errors.map((f, i) => (
            <li key={i}>
              {f.code}: {f.message}
            </li>
          ))}
        </ul>
      )}
      {result && (
        <table className="vvTable" aria-label="Variant validation results">
          <thead>
            <tr>
              <th>Variant</th>
              <th>Status</th>
              <th>Errors</th>
              <th>Warnings</th>
              <th>Constraint violations</th>
              <th>Trim issues</th>
            </tr>
          </thead>
          <tbody>
            {result.variants.map((v) => {
              const expanded = !!open[v.id];
              const toggle = () => setOpen((o) => ({ ...o, [v.id]: !o[v.id] }));
              return [
                <tr
                  key={v.id}
                  className="vvExpandable"
                  onClick={toggle}
                  aria-expanded={expanded}
                  data-testid={`validate-row-${v.id}`}
                >
                  <td>
                    {expanded ? '▾' : '▸'} <strong>{v.name}</strong> <code>{v.id}</code>
                    {v.extends && <small> extends {v.extends}</small>}
                  </td>
                  <td>
                    <span className={`vpBadge ${v.status}`}>{VARIANT_STATUS_LABEL[v.status]}</span>
                  </td>
                  <td>{v.errors}</td>
                  <td>{v.warnings}</td>
                  <td className={v.constraint_violations ? 'bad' : ''}>{v.constraint_violations}</td>
                  <td>{v.trim_issues.length}</td>
                </tr>,
                expanded && (
                  <tr key={`${v.id}-detail`}>
                    <td colSpan={6}>
                      {v.blocked && <p className="bad">Blocked: {v.blocked}</p>}
                      {v.inheritance_error && <p className="bad">{v.inheritance_error}</p>}
                      {v.key_findings.length === 0 && !v.blocked ? (
                        <p className="vvHelp">No findings.</p>
                      ) : (
                        <ul className="vvFindings">
                          {v.key_findings.map((f, i) => (
                            <li key={i}>
                              <span className={`vpBadge ${f.severity === 'ERROR' ? 'error' : 'warning'}`}>
                                {f.code}
                              </span>
                              <button
                                type="button"
                                className="vpLink"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onIssue(f, v.id);
                                }}
                              >
                                {f.id || f.file || 'Show'}
                              </button>
                              <span>{f.message}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {v.trim_issues.length > 0 && (
                        <p className="vvHelp">
                          Trim issues:{' '}
                          {v.trim_issues
                            .map((t) => `${trimCategoryLabel(t.category)} ${t.id}`)
                            .join(' · ')}
                        </p>
                      )}
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function DeltaList({
  title,
  ids,
  onSelect,
}: {
  title: string;
  ids: string[];
  onSelect: (id: string) => void;
}) {
  if (!ids.length) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul>
        {ids.map((id) => (
          <li key={id}>
            <button type="button" className="vpLink" onClick={() => onSelect(id)}>
              {id}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function ComparePane({
  payload,
  request,
  onSelect,
}: {
  payload: VariantsPayload | null;
  request: VariantsViewProps['request'];
  onSelect: (id: string) => void;
}) {
  const ids = payload ? treeOrder(payload) : [];
  const [base, setBase] = useState(ids[0] ?? '');
  const [target, setTarget] = useState(ids[1] ?? ids[0] ?? '');
  useEffect(() => {
    if (!base && ids.length) {
      setBase(ids[0]!);
      setTarget(ids[1] ?? ids[0]!);
    }
  }, [ids, base]);
  const [result, setResult] = useState<CompareResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const names = new Map((payload?.variants ?? []).map((v) => [v.id, v.name]));

  async function run() {
    setBusy(true);
    setError('');
    try {
      setResult(await request('variants.compare', { base, target }));
    } catch (err) {
      setError(errorText(err));
      setResult(null);
    } finally {
      setBusy(false);
    }
  }

  const kinds: [string, EntityDelta][] = result
    ? Object.entries(result.entities).sort(([a], [b]) => a.localeCompare(b))
    : [];
  const only = (side: 'removed' | 'added') => kinds.flatMap(([, d]) => d[side]);
  const modified = kinds.flatMap(([kind, d]) =>
    d.modified.map((m) => ({ ...m, kind })),
  );
  const status = (vid: string): VariantStatus | undefined => result?.validation?.[vid]?.status;
  const column = (vid: string, side: 'removed' | 'added') => (
    <div className="vvCompareCol" aria-label={`${side === 'removed' ? 'Base' : 'Target'} ${vid}`}>
      <h4>
        {side === 'removed' ? 'Base' : 'Target'}: {names.get(vid) ?? vid}
        {status(vid) && (
          <span className={`vpBadge ${status(vid)}`}>{VARIANT_STATUS_LABEL[status(vid)!]}</span>
        )}
      </h4>
      <p className="vvHelp">
        {side === 'removed' ? result!.chains.base_count : result!.chains.target_count} chains
        {result!.validation?.[vid] &&
          ` · ${result!.validation[vid].errors} errors · ${result!.validation[vid].constraint_violations} constraint violations`}
      </p>
      <DeltaList
        title={`Only in ${names.get(vid) ?? vid} (${only(side).length})`}
        ids={only(side)}
        onSelect={onSelect}
      />
      <DeltaList
        title="Chains only here"
        ids={side === 'removed' ? result!.chains.removed : result!.chains.added}
        onSelect={onSelect}
      />
    </div>
  );

  return (
    <div className="vvPane">
      <h2>Compare variants</h2>
      <div className="vvRow">
        <label htmlFor="vv-cmp-base">Base</label>
        <select id="vv-cmp-base" disabled={busy} value={base} onChange={(e) => { setBase(e.target.value); setResult(null); }}>
          {ids.map((vid) => (
            <option key={vid} value={vid}>
              {names.get(vid) ?? vid}
            </option>
          ))}
        </select>
        <label htmlFor="vv-cmp-target">Target</label>
        <select id="vv-cmp-target" disabled={busy} value={target} onChange={(e) => { setTarget(e.target.value); setResult(null); }}>
          {ids.map((vid) => (
            <option key={vid} value={vid}>
              {names.get(vid) ?? vid}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="primary"
          disabled={busy || !base || !target || base === target}
          onClick={() => void run()}
        >
          <GitCompare size={14} /> Compare
        </button>
        {base === target && <span className="vvHelp">Select two different variants.</span>}
      </div>
      {error && (
        <ul className="vvErrors" role="alert">
          <li>{error}</li>
        </ul>
      )}
      {result && (
        <>
          <p className="vvHelp">
            {result.features.length} feature difference{result.features.length === 1 ? '' : 's'} ·{' '}
            {result.summary.removed} only in base · {result.summary.added} only in target ·{' '}
            {result.summary.modified} modified
          </p>
          {result.features.length > 0 && (
            <table className="vvTable" aria-label="Feature differences">
              <thead>
                <tr>
                  <th>Feature</th>
                  <th>{names.get(result.base) ?? result.base}</th>
                  <th>{names.get(result.target) ?? result.target}</th>
                </tr>
              </thead>
              <tbody>
                {result.features.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <code>{f.id}</code>
                    </td>
                    <td>
                      {formatFeatureValue(f.base)} <small>{f.base_source}</small>
                    </td>
                    <td>
                      {formatFeatureValue(f.target)} <small>{f.target_source}</small>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="vvCompare">
            {column(result.base, 'removed')}
            {column(result.target, 'added')}
          </div>
          {modified.length > 0 && (
            <table className="vvTable" aria-label="Modified entities">
              <thead>
                <tr>
                  <th>Modified entity</th>
                  <th>Collection</th>
                  <th>Changed fields</th>
                </tr>
              </thead>
              <tbody>
                {modified.map((m) => (
                  <tr key={`${m.kind}-${m.id}`}>
                    <td>
                      <button type="button" className="vpLink" onClick={() => onSelect(m.id)}>
                        {m.id}
                      </button>
                    </td>
                    <td>{m.kind}</td>
                    <td>{m.fields.join(', ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {result.chains.modified.length > 0 && (
            <p className="vvHelp">
              Chains with different steps:{' '}
              {result.chains.modified
                .map((c) => `${c.id} (${c.base_steps} → ${c.target_steps})`)
                .join(' · ')}
            </p>
          )}
          {result.features.length === 0 && kinds.length === 0 && result.chains.modified.length === 0 && (
            <p className="vpEmpty">The two variants resolve to identical designs.</p>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function VariantsView({
  project,
  previewVariant,
  request,
  readOnly,
  onApplied,
  onIssue,
  onSelect,
  catalog,
}: VariantsViewProps) {
  const [pane, setPane] = useState<Pane>('overview');
  const [payload, setPayload] = useState<VariantsPayload | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selectedVariant, setSelectedVariant] = useState<string | null>(null);
  const [validation, setValidation] = useState<{ version: number; result: ValidateAllResult } | null>(
    null,
  );
  const [validating, setValidating] = useState(false);
  const [validateError, setValidateError] = useState('');

  const schemaVersion = String(project.rows[0]?.data.schema_version ?? '');
  const schema14 = isSchema14(schemaVersion);
  const canWrite = schema14 && !readOnly && !project.read_only;
  const writeHint = !schema14
    ? 'Requires Schema 1.4. Use Upgrade to 1.4 in the header.'
    : project.read_only
      ? 'The project is read-only.'
      : 'Leave variant preview to edit.';

  // Load the shared payload from the preview graph; fall back to validateAll when the
  // graph cannot be built (e.g., a draft with load errors).
  useEffect(() => {
    let live = true;
    const version = project.version;
    setPayload(null);
    if (project.validation_status === 'pending') return;
    const fallback = () =>
      request('variants.validateAll').then((res: ValidateAllResult) => {
        if (!live) return;
        setPayload(payloadFromValidateAll(res));
        setValidation({ version, result: res });
        setLoadError('');
      });
    const load = project.active[previewVariant]
      ? request('project.getGraph', { variant: previewVariant }).then((res) => {
          const data = res?.graph?.variants as VariantsPayload | undefined;
          if (!live) return;
          if (data) {
            setPayload(data);
            setLoadError('');
          } else return fallback();
        })
      : fallback();
    load.catch((err: unknown) =>
      fallback().catch(() => {
        if (live) setLoadError(errorText(err));
      }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.root, project.version, project.validation_status, previewVariant]);

  async function validateAll() {
    setValidating(true);
    setValidateError('');
    const version = project.version;
    try {
      const res: ValidateAllResult = await request('variants.validateAll');
      setValidation({ version, result: res });
    } catch (err) {
      setValidateError(errorText(err));
    } finally {
      setValidating(false);
    }
  }

  const currentValidation =
    validation && validation.version === project.version ? validation.result : null;
  const statuses = useMemo(
    () =>
      currentValidation
        ? Object.fromEntries(currentValidation.variants.map((v) => [v.id, v.status]))
        : undefined,
    [currentValidation],
  );
  const selectEntity = (id: string) => {
    const row =
      project.rows.find((r) => r.id === id) ?? project.rows.find((r) => r.data?.id === id);
    onSelect(row?.id ?? id);
  };
  const openFinding = (f: VariantFinding, variant: string) =>
    onIssue({
      code: f.code,
      severity: f.severity,
      message: f.message,
      variant,
      ...(f.id ? { id: f.id } : {}),
      ...(f.file ? { file: f.file } : {}),
      ...(typeof f.line === 'number' ? { line: f.line } : {}),
      ...(f.field ? { field: f.field } : {}),
    });

  const tabs: [Pane, string][] = [
    ['overview', 'Overview'],
    ['constraints', 'Constraints'],
    ['validate', 'Validate all'],
    ['compare', 'Compare'],
    ['catalog', 'Catalog'],
  ];

  return (
    <div className="variantsView">
      <div className="vvTabs" role="tablist" aria-label="Variants">
        {tabs.map(([id, text]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={pane === id}
            className={pane === id ? 'active' : ''}
            onClick={() => setPane(id)}
          >
            {text}
          </button>
        ))}
        <span className="vvSpacer" />
        <button
          type="button"
          disabled={!canWrite}
          title={canWrite ? 'Create a variant that extends an existing one' : writeHint}
          className={pane === 'derive' ? 'active' : ''}
          onClick={() => setPane('derive')}
        >
          <Plus size={14} /> Derived variant
        </button>
      </div>
      {!schema14 && (
        <div className="vvNotice" role="note">
          Schema {schemaVersion || 'unknown'}: variant inheritance and feature constraints are
          read-only. Upgrade to 1.4 to author them.
        </div>
      )}
      {loadError && (
        <div className="vvNotice" role="alert">
          {loadError}
        </div>
      )}
      <div className="vvBody">
        {pane === 'overview' && (
          <VariantsPanel
            payload={payload}
            selectedVariant={selectedVariant}
            onSelectVariant={setSelectedVariant}
            onSelectEntity={selectEntity}
            statuses={statuses}
            emptyHint={loadError ? 'Variant data could not be loaded.' : 'Loading variants…'}
            toolbar={
              <div className="vvRow">
                <button
                  type="button"
                  className="vvBtn"
                  onClick={() => {
                    setPane('validate');
                    void validateAll();
                  }}
                  disabled={validating}
                >
                  <RefreshCw size={14} /> Validate all
                </button>
              </div>
            }
          />
        )}
        {pane === 'constraints' && (
          <ConstraintsPane
            key={project.version}
            payload={payload}
            canWrite={canWrite}
            request={request}
            onApplied={onApplied}
            onSelect={selectEntity}
            writeHint={writeHint}
          />
        )}
        {pane === 'derive' && (
          <DerivePane key={project.version}
            payload={payload}
            initialParent={selectedVariant ?? ''}
            canWrite={canWrite}
            request={request}
            onApplied={onApplied}
            onDone={() => setPane('overview')}
            writeHint={writeHint}
          />
        )}
        {pane === 'validate' && (
          <ValidatePane
            result={validation?.result ?? null}
            stale={!!validation && validation.version !== project.version}
            busy={validating}
            error={validateError}
            onRun={() => void validateAll()}
            onIssue={openFinding}
          />
        )}
        {pane === 'compare' && <ComparePane key={project.version} payload={payload} request={request} onSelect={selectEntity} />}
        {pane === 'catalog' && catalog}
      </div>
    </div>
  );
}

export default VariantsView;
