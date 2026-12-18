import { useEffect, useRef, useState } from 'react';
import { caption, names, records } from './authoring';
import type { Data, Row, State } from './model';
import type {
  BatchChildrenReport, DriftReport, RequirementUpdateReport,
} from '../types/architecture14';
import './requirements.css';

export type RequirementAuthor = {
  project: State;
  request: (method: string, params?: Data) => Promise<any>;
  onApplied: (state: State, message: string, focusId?: string) => void;
  guarded: (action: () => void) => void;
};

const actions = {
  batchCreateChildren: 'Batch add children',
  update: 'Review requirement changes',
  markDriftSuspects: 'Review external changes',
  clearSuspect: 'Mark reviewed',
};

type Action = keyof typeof actions;
type Plan = BatchChildrenReport | RequirementUpdateReport | DriftReport;

export function RequirementActions({ author, row, drift }: {
  author: RequirementAuthor; row?: Row; drift: number;
}) {
  const [action, setAction] = useState<Action>();
  function open(mode: Action) {
    return <button type="button" onClick={() => author.guarded(() => setAction(mode))}>
      {actions[mode]}{mode === 'markDriftSuspects' && ' (' + drift + ')'}
    </button>;
  }
  return (
    <div className="requirementActions">
      {row && open('batchCreateChildren')}
      {row && open('update')}
      {row?.data.suspect_review && open('clearSuspect')}
      {drift > 0 && open('markDriftSuspects')}
      {action && <RequirementDialog author={author} action={action} row={row}
        close={() => setAction(undefined)} />}
    </div>
  );
}

function RequirementDialog({ author, action, row, close }: {
  author: RequirementAuthor; action: Action; row?: Row; close: () => void;
}) {
  const { project, request, onApplied } = author;
  const [text, setText] = useState('');
  const [pairing, setPairing] = useState<Record<string, string>>({});
  const [data, setData] = useState<Data>(row?.data ?? {});
  const [criteria, setCriteria] = useState<string>(data.acceptance_criteria?.join('\n') ?? '');
  const [preview, setPreview] = useState<{ key: string; report: Plan }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const functions = records(project.rows, 'functions');
  const children = names(text).map((title, i) => {
    const pair = pairing[i + ':' + title];
    return { title, function_refs: pair ? [pair] : [] };
  });
  const params = action === 'batchCreateChildren' ? { parent_id: row?.id, children }
    : action === 'update' ? { id: row?.id, data: { ...data, acceptance_criteria: names(criteria) } }
    : action === 'clearSuspect' ? { ids: [row?.id] } : {};
  const key = JSON.stringify([project.version, params]);
  const plan = preview?.key === key ? preview.report : undefined;
  const previewStart = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (plan || error) previewStart.current?.scrollIntoView?.({ block: 'nearest' });
  }, [plan, error]);
  const clear = action === 'clearSuspect';

  async function submit(apply: boolean) {
    setError('');
    setBusy(true);
    try {
      const result = await request('requirements.' + action + (apply ? '' : 'Preview'), params);
      if (apply) {
        onApplied(result.state, actions[action] + ' · ' + (result.affected_ids?.length ?? 0) + ' objects', row?.id);
        close();
      } else setPreview({ key, report: result });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="shade">
      <div role="dialog" aria-modal="true" aria-label={actions[action]} className="modal assistant requirementDialog">
        <h2>{actions[action]}</h2>
        <section>
          {row && action !== 'markDriftSuspects' && <p>{caption(row)} · {row.id}</p>}
          {action === 'batchCreateChildren' && <>
            <label>Child titles · one per line
              <textarea rows={6} value={text} onChange={e => setText(e.target.value)} />
            </label>
            {children.map(({ title, function_refs }, i) => {
              const id = i + ':' + title;
              return <label key={id}>{i+1}. {title}
                <select aria-label={'Function for child ' + (i+1)} value={function_refs[0] ?? ''}
                  onChange={e => setPairing({ ...pairing, [id]: e.target.value })}>
                  <option value="">Link later</option>
                  {functions.map(fn => <option key={fn.id} value={fn.id}>{caption(fn)} · {fn.id}</option>)}
                </select>
              </label>;
            })}
          </>}
          {action === 'update' && <>
            <label>Title<input value={data.title ?? ''} onChange={e => setData({ ...data, title: e.target.value })} /></label>
            <label>Description<textarea value={data.description ?? ''} onChange={e => setData({ ...data, description: e.target.value })} /></label>
            <label>Version<input value={data.version ?? '1.0'} onChange={e => setData({ ...data, version: e.target.value })} /></label>
            <label>Parent requirement<select value={data.parent_ref ?? ''}
              onChange={e => setData({ ...data, parent_ref: e.target.value || null })}>
              <option value="">No parent</option>
              {records(project.rows, 'requirements').map(r => <option key={r.id} value={r.id}>{caption(r)} · {r.id}</option>)}
            </select></label>
            <label>ASIL<select value={data.asil ?? 'QM'} onChange={e => setData({ ...data, asil: e.target.value })}>
              {['QM','ASIL_A','ASIL_B','ASIL_C','ASIL_D'].map(level => <option key={level}>{level}</option>)}
            </select></label>
            <label>Acceptance criteria · one per line<textarea rows={3} value={criteria}
              onChange={e => setCriteria(e.target.value)} /></label>
          </>}
          {action === 'markDriftSuspects' && <p>Refresh changed content hashes and mark descendants for review.</p>}
          {clear && <p>{row?.data.suspect_reason} Confirm the upstream changes have been reviewed.</p>}
          <div ref={previewStart} />
          {error && <div role="alert">{error}</div>}
          {plan?.errors.map(e => <div role="alert" key={e}>{e}</div>)}
          {plan?.warnings.map(e => <div key={e}>{e}</div>)}
          {plan && 'suspects' in plan && <p>{plan.suspects.length} downstream reviews</p>}
          {plan && 'children' in plan && plan.children.map(child =>
            <div key={child.id}>{child.id} → {child.function_refs.join(', ') || 'Unlinked'}</div>)}
          {plan?.diff && <pre>{plan.diff}</pre>}
        </section>
        <footer className="inline">
          <button type="button" disabled={busy} onClick={close}>Cancel</button><span />
          {!clear && <button type="button" disabled={busy} onClick={() => void submit(false)}>Preview</button>}
          <button type="button" className="primary" disabled={busy || (!clear && (!plan?.valid || !plan.changes?.length))}
            onClick={() => void submit(true)}>{clear ? 'Confirm review' : 'Apply changes'}</button>
        </footer>
      </div>
    </div>
  );
}
