import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Fields } from '../../studio/Fields';
import { newRow, type Data, type Draft, type State } from '../../studio/model';
import type { SafetyEvidencePayload } from '../../types/safety14';
import {
  actionClass, Badge, Field, inputClass, Messages, Note, StatusBadge,
} from './shared';

export interface SafetyStudio {
  project: State;
  request: (method: string, params?: Data) => Promise<any>;
  variant: string;
  readOnly: boolean;
  onApplied: (state: State, message: string) => void;
}

export const SafetyContext = createContext<{
  studio?: SafetyStudio;
  jump: (id: string) => void;
  evidence?: SafetyEvidencePayload;
}>({ jump: () => {} });

export function useSafety() {
  const context = useContext(SafetyContext);
  const { studio } = context;
  return { ...context, editable: !!studio && !studio.readOnly };
}

function Dialog({ title, children, close }: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal?.();
    return () => node.close?.();
  }, []);
  return (
    <dialog aria-label={title} ref={ref} onCancel={e => { e.preventDefault(); close(); }}
      className="m-auto max-h-[85vh] w-[640px] max-w-[90vw] space-y-3 overflow-y-auto rounded-lg border border-slate-700 bg-slate-900 p-5 text-xs text-slate-100 shadow-xl backdrop:bg-black/60">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base font-semibold">{title}</h3>
        <button type="button" className={actionClass} onClick={close}>Cancel</button>
      </div>
      {children}
    </dialog>
  );
}

function Preview({ plan }: { plan: Data }) {
  const { diff, changes, errors, warnings, args: _args, ...details } = plan;
  return (
    <>
      <Badge tone={changes.length ? 'info' : 'muted'}>{changes.length} object changes</Badge>
      {plan.file && <Field label="Destination">{plan.file}</Field>}
      {plan.drafts_found != null && <Field label="HARA drafts">{plan.drafts_found} · {plan.codes.join(', ')}</Field>}
      {plan.report && <>
        <Field label="Codes matched">{plan.report.ratio} · {plan.report.imported_codes.length} new</Field>
        {!!plan.report.missing_codes.length && <Note>Missing codes · {plan.report.missing_codes.join(', ')}</Note>}
      </>}
      {plan.metrics && <Field label="FMEDA after import">
        <StatusBadge value={plan.metrics.overall.status} /> · {plan.metrics.gap_count} gaps
      </Field>}
      {plan.verdict && <Field label="FTTI">
        <StatusBadge value={plan.verdict.verdict} /> {plan.verdict.reason}
      </Field>}
      {plan.invalidated?.map((row: Data) => <Note key={row.id}>Invalidates {row.id} · {row.reason}</Note>)}
      <Messages errors={errors} warnings={warnings} />
      <details>
        <summary className="cursor-pointer">Review plan</summary>
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap">{JSON.stringify(details, null, 2)}</pre>
      </details>
      {diff && <pre className="max-h-64 overflow-auto rounded bg-slate-950 p-3">{diff}</pre>}
    </>
  );
}

/** One reviewed command, bound to the exact parameters and revision previewed by Studio. */
export function Command({
  label, method, params = {}, preview = false, disabled, done,
}: {
  label: string;
  method: string;
  params?: Data;
  preview?: boolean;
  disabled?: boolean;
  done?: () => void;
}) {
  const { studio, editable } = useSafety();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<Data>();
  if (!studio || !editable) return null;
  const { variant, request, project, onApplied } = studio;
  async function submit(review: boolean) {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const args = { variant, ...params };
      if (review) {
        const result = await (method === 'safety.applyAsilPropagation'
          ? request(method, { ...args, preview: true })
          : request(method + 'Preview', args));
        setPlan({ ...result, args, version: project.version });
      } else {
        const result = await request(method, {
          ...(plan?.args ?? args),
          ...(method === 'safety.migrateHaraDrafts' ? { confirmed: true } : {}),
        });
        setPlan(undefined);
        const state = method === 'project.batch' ? result : result.state;
        onApplied({ ...project, ...state }, result.applied === false ? 'No changes' : label + ' · done');
        done?.();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" className={actionClass} disabled={disabled || busy} onClick={() => void submit(preview)}>
        {busy ? 'Working…' : label}
      </button>
      {plan ? (
        <Dialog title={label} close={() => { if (!busy) { setPlan(undefined); setError(''); } }}>
          <Preview plan={plan} />
          {error && <Messages errors={[error]} />}
          <button type="button" className={actionClass}
            disabled={busy || plan.version !== project.version || plan.can_apply === false || !plan.changes.length}
            onClick={() => void submit(false)}>
            Apply changes
          </button>
        </Dialog>
      ) : error && <Messages errors={[error]} />}
    </>
  );
}


const recordNames: Record<string, string> = {
  item_definitions: 'Item definition', operational_scenarios: 'Operational scenario',
  hazards: 'Hazard', hazardous_events: 'Hazardous event', safety_goals: 'Safety goal',
  fsrs: 'Functional safety requirement', tsrs: 'Technical safety requirement',
  verification_evidences: 'Verification evidence', asil_assignments: 'ASIL assignment',
  asil_decompositions: 'ASIL decomposition', safety_mechanisms: 'Safety mechanism',
  common_cause_groups: 'Common cause group', dfa_reviews: 'DFA review',
  fmeda_entries: 'FMEDA entry', fault_scenarios: 'Fault scenario',
};

/** Reuse the Studio schema editor. Lifecycle fields are changed only through their domain RPCs. */
export function Author({ kinds, id, label }: { kinds: string[]; id?: string; label?: string }) {
  const { studio, editable } = useSafety();
  const [kind, setKind] = useState(kinds[0]!);
  const [draft, setDraft] = useState<Draft>();
  if (!editable || !studio) return null;
  const { project } = studio;
  if (!project.layers[kind]) return null;
  const current = id && project.rows.find(row => row.id === id);
  const title = (id ? 'Edit ' : 'New ') + recordNames[kind];
  const sourceEdit = id && ['operational_scenarios', 'hazards'].includes(kind);
  return (
    <>
      {kinds.length > 1 && <select aria-label="Record type" className={inputClass}
        value={kind} onChange={e => setKind(e.target.value)}>
        {kinds.map(k => <option value={k} key={k}>{recordNames[k]}</option>)}
      </select>}
      <button type="button" className={actionClass} disabled={!!id && !current}
        onClick={() => setDraft(current || newRow(project, kind))}>{label ?? title}</button>
      {draft && (
        <Dialog title={title} close={() => setDraft(undefined)}>
          <div className="safety-fields">
            {draft.create && !draft.data.id && <Note tone="info">Review the ID and destination under Advanced before creating this record.</Note>}
            <Fields project={project} draft={draft} change={setDraft} />
          </div>
          {sourceEdit ? (
            <Command label="Preview source change" preview method="safety.editHaraSource"
              params={{ id, data: draft.data }} done={() => setDraft(undefined)} />
          ) : (
            <Command label={id ? 'Update record' : 'Create record'} method="project.batch"
              params={{ rows: [draft] }} done={() => setDraft(undefined)} />
          )}
        </Dialog>
      )}
    </>
  );
}

export function ImportText({ label, value, change, accept }: {
  label: string;
  value: string;
  change: (text: string) => void;
  accept: string;
}) {
  const [error, setError] = useState('');
  return (
    <div className="space-y-2">
      <input type="file" accept={accept} aria-label={'Choose ' + label} onChange={async e => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          change(await file.text());
          setError('');
        } catch (err) {
          setError(String(err));
        }
      }} />
      <textarea className={inputClass + ' w-full font-mono'} aria-label={label} rows={4}
        placeholder={'Paste ' + label} value={value} onChange={e => change(e.target.value)} />
      {error && <Messages errors={[error]} />}
    </div>
  );
}

export function EvidencePicker({ value, change }: { value: string[]; change: (ids: string[]) => void }) {
  const { evidence } = useSafety();
  return (
    <fieldset className="max-h-40 overflow-auto rounded border border-slate-500/40 p-2">
      <legend>Linked evidence</legend>
      {evidence?.evidences.map(row => (
        <label key={row.id} className="flex items-center gap-2 py-1">
          <input type="checkbox" checked={value.includes(row.id)}
            onChange={e => change(e.target.checked ? [...value, row.id] : value.filter(id => id !== row.id))} />
          {row.id} · {row.title} <StatusBadge value={row.effective_validity} />
        </label>
      ))}
      {!evidence?.evidences.length && <Note tone="info">Create verification evidence to link it here.</Note>}
    </fieldset>
  );
}

/** Invalidate prior reports immediately when their inputs change, even during a slow request. */
export function useReport<T>(method: string, params: Data = {}) {
  const { studio } = useSafety();
  const [result, setResult] = useState<{ key: string; data?: T; error?: string; busy?: boolean }>();
  const key = JSON.stringify([studio?.project.version, studio?.variant, params]);
  const current = result?.key === key ? result : undefined;
  const revision = useRef(0);
  async function run() {
    if (!studio) return;
    const token = ++revision.current;
    setResult({ key, busy: true });
    try {
      const data = await studio.request(method, { variant: studio.variant, ...params });
      if (token === revision.current) setResult({ key, data });
    } catch (e) {
      if (token === revision.current) setResult({ key, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ...current, run, clear: () => { revision.current++; setResult(undefined); } };
}

export function ReportButton({ report, children, disabled }: {
  report: { run: () => Promise<void>; busy?: boolean; error?: string };
  children: ReactNode;
  disabled?: boolean;
}) {
  const { studio } = useSafety();
  if (!studio) return null;
  return (
    <>
      <button type="button" className={actionClass} disabled={disabled || report.busy} onClick={() => void report.run()}>
        {report.busy ? 'Analyzing…' : children}
      </button>
      {report.error && <Messages errors={[report.error]} />}
    </>
  );
}
