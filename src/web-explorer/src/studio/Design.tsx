import { useMemo, useState } from 'react';
import { ArrowRight, CornerDownRight, Plus } from 'lucide-react';
import {
  ancestors,
  assistants,
  caption,
  records,
  requirementTree,
  type Assistant,
} from './authoring';
import { label, type Row, type View, type State, type Data } from './model';
import './overview.css';
import { BreakpointList, CoverageSplit } from '../components/TraceBreakpoints';
import type { ArchitectureReview } from './architectureReview';
import { RequirementActions, type RequirementAuthor } from './RequirementActions';
import type { Launch } from './Wizard';
import { Diagnostics, inScope, type NavigateIssue } from './diagnostics';

type Props = {
  rows: Row[];
  view: View;
  selected: string;
  scope: string;
  enter: (id: string) => void;
  launch?: (wizard: Launch) => void;
  pick: (id: string) => void;
  traceIndex?: TraceIndex;
  reviewData?: ArchitectureReview;
  requirementFilter?: string;
  onFilter?: (filter: string) => void;
  author?: RequirementAuthor;
};

export function DesignBar({ rows, view, scope, selected, launch, enter }: Props) {
  const item = rows.find((r) => r.id === selected && !r.id.startsWith('@draft:'));
  const fn = item?.kind === 'functions' ? item.id : scope;
  const req = item?.kind === 'requirements' ? item.id : '';
  const stage = view as Assistant;
  if (!(stage in assistants)) return null;
  const action = (key: Assistant, title = String(assistants[key]), seed?: Data) =>
    launch && (
      <button onClick={() => launch({ stage: key, seed })}>
        <Plus size={14} />
        {title}
      </button>
    );
  return (
    <div className="designBar destination inline">
      {view === 'Functions' && (
        <div className="crumbs">
          <button onClick={() => enter('')}>All functions</button>
          {ancestors(rows, scope).map((r) => (
            <button key={r.id} onClick={() => enter(r.id)}>
              {' '}
              / {caption(r)}
            </button>
          ))}
        </div>
      )}
      {action(stage, undefined, view === 'Functions' ? { parent: scope, requirement: req } : {})}
      {view === 'Requirements' && req && (
        <>
          {action('Requirements', 'Add child', { parent: req })}
          {action('Functions', 'Create or link function', { requirement: req })}
        </>
      )}
      {view === 'Functions' && (
        <>
          {fn && action('Functions', 'Add subfunction', { parent: fn })}
          {action('Implementation', undefined, {
            fn,
            names: fn ? caption(rows.find((r) => r.id === fn)!) : '',
          })}
        </>
      )}
      {view === 'Variants' && action('Feature')}
    </div>
  );
}

export type TraceRef = {id: string; kind: string; file: string | null; line: number | null};
export type TraceRelations = Record<
  'parents' | 'children' | 'direct' | 'derived' | 'deployment' | 'communication',
  TraceRef[]
>;
export type TraceIndex = Record<string, TraceRelations>;
type RequirementReferenceKind = 'direct' | 'children' | 'safety';
type RequirementReferences = Record<RequirementReferenceKind, Row[]>;

function requirementReferences(rows: Row[]) {
  const index = new Map<string, RequirementReferences>();
  function add(id: unknown, kind: RequirementReferenceKind, row: Row) {
    if (typeof id !== 'string' || id === row.id) return;
    if (!index.has(id)) index.set(id, {direct: [], children: [], safety: []});
    index.get(id)![kind].push(row);
  }
  for (const row of rows) {
    if (Array.isArray(row.data.req_refs)) {
      for (const id of new Set(row.data.req_refs)) add(id, 'direct', row);
    }
    if (row.kind === 'requirements') {
      add(row.data.parent_ref, 'children', row);
    }
    add(row.data.safety_goal_ref, 'safety', row);
  }
  return index;
}

const traceTitles: Record<keyof TraceRelations | 'safety', string> = {
  parents: 'Parent requirements',
  children: 'Child requirements',
  direct: 'Direct references',
  derived: 'Derived relationships',
  deployment: 'Deployment impact',
  communication: 'Communication impact',
  safety: 'Safety goal references',
};

const traceKeys = Object.keys(traceTitles) as Array<keyof typeof traceTitles>;

function ReferenceDetails({links, pick, rowsById, compiled}: {
  links: Partial<TraceRelations> & {safety?: TraceRef[]};
  pick: Props['pick'];
  rowsById: Map<string, Row>;
  compiled: boolean;
}) {
  return (
    <section className="requirementReferences" aria-label="Requirement relationships">
      <h3>Requirement relationships</h3>
      {!compiled && <p>Draft references only. Resolve validation errors to see derived impact.</p>}
      {traceKeys.map((key) => {
        const targets = links[key];
        if (!targets?.length) return null;
        return (
          <div key={key}>
            <h4>{traceTitles[key]} ({targets.length})</h4>
            <ul>
              {targets.map((target) => {
                const row = rowsById.get(target.id);
                const source = target.file && (
                  target.line === null ? target.file : String(target.file) + ':' + target.line
                );
                return (
                  <li key={target.id}>
                    <button type="button" disabled={!row} onClick={() => pick(target.id)}>
                      <span>
                        {row ? caption(row) : target.id}
                        <small>
                          {row ? label(row.kind) : target.kind} · {target.id}
                          {source && <> · {source}</>}
                        </small>
                      </span>
                      <ArrowRight size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </section>
  );
}

export function Catalog({ view, rows, selected, pick, traceIndex, reviewData, author, requirementFilter, onFilter }: Props) {
  const [local, setLocal] = useState('all');
  const filter = requirementFilter ?? local;
  const setFilter = onFilter ?? setLocal;
  const governance = reviewData?.governance;
  const trace = reviewData?.trace;
  const status = useMemo(() => new Map(governance?.requirements.map(r => [r.id, r])), [governance]);
  const paths = useMemo(() => new Map(trace?.requirements.map(r => [r.requirement_id, r])), [trace]);
  const requirements = view === 'Requirements';
  const fallback = useMemo(
    () => requirements && !traceIndex ? requirementReferences(rows) : undefined,
    [rows, requirements, traceIndex],
  );
  const rowsById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const asRef = (row: Row): TraceRef => ({
    id: row.id, kind: row.kind, file: row.file, line: null,
  });
  const tree = requirements
    ? requirementTree(rows).filter(({ row }) => {
        const gov = status.get(row.id);
        if (filter === 'orphan') return gov?.orphan;
        if (filter === 'suspect') return gov?.suspect_review ?? row.data.suspect_review;
        if (filter === 'gaps') return paths.get(row.id)?.end_to_end === false;
        return true;
      })
    : [...records(rows, 'variants'), ...records(rows, 'features')].map((row) => ({
        row,
        depth: 0,
      }));
  return (
    <div className="catalog">
      <h2>{requirements ? 'Requirement hierarchy' : 'Vehicle configurations'}</h2>
      <p>
        {requirements
          ? 'Start with the vehicle goal. Select a requirement to add a child or link a function.'
          : 'Select a variant to edit its features. Use Variant preview to inspect the compiled design.'}
      </p>
      {requirements && <>
        {reviewData?.error && <p role="alert">{reviewData.error}</p>}
        <div className="requirementFilters">
          <select aria-label="Filter requirements" value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="all">All requirements</option>
            <option value="orphan">Orphans ({governance?.orphans.length ?? '…'})</option>
            <option value="suspect">Suspect ({governance?.suspects.length ?? '…'})</option>
            <option value="gaps">End-to-end breakpoints ({trace?.end_to_end_trace_coverage.missing.length ?? '…'})</option>
          </select>
          <CoverageSplit direct={trace?.direct_link_coverage} endToEnd={trace?.end_to_end_trace_coverage} />
        </div>
        {author && author.project.rows[0]?.data.schema_version === '1.4' &&
          <RequirementActions key={selected} author={author}
            row={tree.find(item => item.row.id === selected)?.row}
            drift={governance?.suspect_candidates.length ?? 0} />}
      </>}
      {requirements && filter !== 'all' && !tree.length && <p>No matching requirements.</p>}
      {!tree.length && (!requirements || filter === 'all') && (
        <div className="onboard">
          <CornerDownRight size={24} />
          {requirements ? 'Add your first requirement above.' : 'Create a variant above.'}
        </div>
      )}
      {tree.map(({ row, depth }) => {
        const gov = status.get(row.id);
        const suspect = gov?.suspect_review ?? row.data.suspect_review;
        const path = paths.get(row.id);
        const resolved = traceIndex?.[row.id];
        const fromDraft = fallback?.get(row.id);
        const parent = typeof row.data.parent_ref === 'string'
          ? rowsById.get(row.data.parent_ref)
          : undefined;
        const links = resolved ?? (!traceIndex && (fromDraft || parent) ? {
          parents: parent ? [asRef(parent)] : [],
          children: fromDraft?.children.map(asRef) ?? [],
          direct: fromDraft?.direct.map(asRef) ?? [],
          safety: fromDraft?.safety.map(asRef) ?? [],
        } : undefined);
        const isSelected = selected === row.id;
        return (
          <div key={row.id}>
            <button
              className={'catalogRow ' + (isSelected ? 'active' : '')}
              style={{ paddingLeft: 12 + Math.min(depth, 12) * 16 }}
              title={row.id}
              onClick={() => pick(row.id)}
            >
              {depth > 0 && <CornerDownRight size={14} />}
              <span className="clip">
                <small>
                  {requirements
                    ? String(row.data.kind || 'Requirement')
                    : row.kind === 'features'
                      ? 'Feature'
                      : 'Variant'}
                </small>
                <strong>
                  {row.kind === 'features' ? String(row.data.description || row.id) : caption(row)}
                </strong>
              </span>
              {requirements && suspect && <small className="reviewFlag" title={row.data.suspect_reason}>Suspect</small>}
              {gov?.orphan && <small className="reviewFlag">Orphan</small>}
              {path && !path.end_to_end && <small className="reviewFlag">{path.gaps.length} gaps</small>}
              {requirements && <small>
                {traceIndex && !resolved ? 'Not in variant' : <>
                  {links?.direct.length ?? 0} direct
                  {!!links?.children.length && <> · {links.children.length} child</>}
                </>}
              </small>}
              <ArrowRight size={14} />
            </button>
            {isSelected && requirements && <div className="traceDetails">
              {suspect && <p className="reviewFlag">{row.data.suspect_reason}</p>}
              {gov?.hash_state === 'drifted' && <p className="reviewFlag">Content changed outside a governed edit.</p>}
              {path && <BreakpointList gaps={path.gaps} onNavigate={pick} canNavigate={id => rowsById.has(id)} />}
            </div>}
            {isSelected && links && <ReferenceDetails
              links={links} pick={pick} compiled={!!resolved} rowsById={rowsById}
            />}
          </div>
        );
      })}
    </div>
  );
}

export function Release({
  project, close, publish, onIssue, onExportPrSummary,
}: {
  project: Pick<State, 'active' | 'issues' | 'release_blockers'>;
  close: () => void;
  publish: (variants: string[]) => void;
  onIssue: NavigateIssue;
  onExportPrSummary?: () => Promise<{ markdown: string }>;
}) {
  // A variant with graph errors has diagnostics but may lack a compiled preview.
  const keys = [...new Set([
    ...Object.keys(project.active),
    ...project.issues.flatMap(issue => issue.variant ? [issue.variant] : []),
  ])];
  const [chosen, choose] = useState(keys);
  const [prSummaryMd, setPrSummaryMd] = useState('');
  const [prBusy, setPrBusy] = useState(false);
  const findings = inScope(project.issues, chosen);
  const errors = findings.filter(issue => issue.severity === 'ERROR');
  const warnings = findings.filter(issue => issue.severity === 'WARNING');
  const blockers = inScope(project.release_blockers ?? [], chosen);
  const plugins = findings.some(issue => issue.code === 'PLUGIN');
  const navigate: NavigateIssue = issue => {
    close();
    onIssue(issue);
  };
  return (
    <div className="shade">
      <div role="dialog" aria-modal="true" aria-label="Release architecture" className="modal assistant releaseDialog">
        <h2>Release architecture</h2>
        <section>
          <p>Choose the variants to recheck and save in a new release folder.</p>
          <div className="releaseChoices">
            {keys.map(key => (
              <label className="inline" key={key}>
                <input
                  type="checkbox"
                  checked={chosen.includes(key)}
                  onChange={e =>
                    choose(e.target.checked ? [...chosen, key] : chosen.filter(k => k !== key))
                  }
                />
                {key || 'Full architecture'}
              </label>
            ))}
          </div>
          {plugins && <p className="warning">
            External rules are configured. Release this project with the trusted CLI.
          </p>}
          <p role="status">
            {!chosen.length && !errors.length ? 'Select at least one variant.' :
              [countLabel(errors.length, 'error'), countLabel(warnings.length, 'warning'),
                countLabel(blockers.length, 'release blocker')].join(' · ')}
          </p>
          <Diagnostics items={blockers} blockers onIssue={navigate} />
          <Diagnostics items={findings} onIssue={navigate} />
          {prSummaryMd && (
            <details open data-testid="pr-summary-preview">
              <summary>GitHub PR Review Summary (Markdown)</summary>
              <pre style={{ maxHeight: 220, overflow: 'auto', fontSize: 11 }}>{prSummaryMd}</pre>
            </details>
          )}
        </section>
        <footer className="inline">
          <button onClick={close}>Cancel</button>
          {onExportPrSummary && (
            <button
              type="button"
              disabled={prBusy}
              onClick={() => {
                setPrBusy(true);
                void onExportPrSummary()
                  .then((res) => {
                    const md = res?.markdown ?? '';
                    setPrSummaryMd(md);
                    if (md && typeof URL.createObjectURL === 'function') {
                      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = 'arction-pr-summary.md';
                      a.click();
                      URL.revokeObjectURL(url);
                    }
                  })
                  .finally(() => setPrBusy(false));
              }}
            >
              {prBusy ? 'Exporting PR Summary…' : 'Export GitHub PR Summary'}
            </button>
          )}
          <span />
          <button
            className="primary"
            disabled={plugins || !!errors.length || !!blockers.length || !chosen.length}
            onClick={() => publish(chosen)}
          >
            Choose folder and release
          </button>
        </footer>
      </div>
    </div>
  );
}

function countLabel(count: number, label: string) {
  return `${count} ${label}${count === 1 ? '' : 's'}`;
}
