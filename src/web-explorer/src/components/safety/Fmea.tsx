import { useEffect, useRef, useState } from 'react';
import type { FmeaActionRow, FmeaClosureItem, FmeaClosurePayload } from '../../types/safety14';
import {
  Badge, Choice, Field, IdLink, Kpi, KpiRow, Messages, Note, Records, SelectFilter, StatusBadge, TextInput,
} from './shared';
import { Command, EvidencePicker, useReport, useSafety } from './workflow';

const reviewStatuses = ['unreviewed', 'open', 'pending_verification', 'closed', 'reopened'];
const ratingFields = ['severity', 'occurrence', 'detection'] as const;

function RatingEditor({ row }: { row: FmeaClosureItem }) {
  const initial = {
    severity: row.severity, occurrence: row.occurrence, detection: row.detection,
    rating_rationale: row.rating_rationale, residual_risk: row.residual_risk, review_status: row.review_status,
  };
  const [values, setValues] = useState(initial);
  const changes = Object.fromEntries(
    Object.entries(values).filter(([field, value]) => initial[field as keyof typeof initial] !== value),
  );
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {ratingFields.map(field => (
          <Choice key={field} label={field} value={String(values[field] ?? '')}
            blank="Unrated" options={Array.from({ length: 10 }, (_, i) => String(i + 1))}
            onChange={v => setValues({ ...values, [field]: v ? Number(v) : null })} />
        ))}
        <Choice label="Review status" options={reviewStatuses} value={values.review_status}
          onChange={v => setValues({ ...values, review_status: v as FmeaClosureItem['review_status'] })} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <TextInput label="Rating rationale" value={values.rating_rationale}
          onChange={v => setValues({ ...values, rating_rationale: v })} />
        <TextInput label="Residual risk" value={values.residual_risk}
          onChange={v => setValues({ ...values, residual_risk: v })} />
        <Command label="Update review" method="fmea.setRatings" disabled={!Object.keys(changes).length}
          params={{ failure_mode_id: row.failure_mode_id, ...changes }} />
      </div>
    </div>
  );
}

function ActionEditor({ id, action }: { id: string; action?: FmeaActionRow }) {
  const [description, setDescription] = useState(action?.description ?? '');
  const [owner, setOwner] = useState(action?.owner ?? '');
  const [due, setDue] = useState(action?.due_date ?? '');
  const [expires, setExpires] = useState(action?.evidence_expires_at ?? '');
  const [status, setStatus] = useState(action?.status ?? 'open');
  const [refs, setRefs] = useState(action?.evidence_refs ?? []);
  const values = { description, owner, due_date: due || null, status, evidence_refs: refs, evidence_expires_at: expires || null };
  return (
    <details aria-label={action ? 'Edit ' + action.id : 'Add action'} className="space-y-2">
      <summary className="cursor-pointer font-semibold text-cyan-700 dark:text-cyan-300">{action ? 'Edit action' : 'Add action'}</summary>
      <div className="flex flex-wrap items-center gap-3">
        <TextInput label="Action description" value={description} onChange={setDescription} />
        <TextInput label="Owner" value={owner} onChange={setOwner} />
        <Choice label="Action status" value={status} options={['open', 'in_progress', 'closed']} onChange={setStatus} />
        <TextInput label="Due date" placeholder="YYYY-MM-DD" value={due} onChange={setDue} />
        <TextInput label="Evidence expires" placeholder="YYYY-MM-DD" value={expires} onChange={setExpires} />
      </div>
      <EvidencePicker value={refs} change={setRefs} />
      {action ? <Command label="Update action" method="fmea.updateAction" disabled={!description.trim()}
        params={{ failure_mode_id: id, action_id: action.id, changes: values }} />
        : <Command preview label="Preview action" method="fmea.addAction" disabled={!description.trim()}
          params={{ failure_mode_id: id, action: values }} />}
    </details>
  );
}

function Review({ row }: { row: FmeaClosureItem }) {
  const { jump, editable } = useSafety();
  return (
    <>
      <Field label="Failure mode">{row.failure_mode_id}</Field>
      <Field label="Affected chains">
        {row.affected_chains.map(c => <span className="block" key={c.chain_id}>
          <IdLink id={c.chain_id} onJump={jump} /> · {c.chain_name} · {c.asil} · {c.impact}
        </span>)}
      </Field>
      {!row.in_catalog && <Note>This review refers to a failure mode outside the current catalog.</Note>}
      {row.reopen_reasons.map((r, i) => <Note key={i} tone="bad">{r.message}</Note>)}
      {editable ? <RatingEditor row={row} /> : <>
        <Field label="Rating rationale">{row.rating_rationale || '—'}</Field>
        <Field label="Residual risk">{row.residual_risk || '—'}</Field>
      </>}
      {row.actions.map(action => (
        <div key={action.id} className="space-y-1 rounded border border-slate-400/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            {action.id} <StatusBadge value={action.status} /> {action.legacy && <Badge>Legacy</Badge>}
          </div>
          <p>{action.description}</p>
          <Field label="Owner">{action.owner || 'Unassigned'}</Field>
          <Field label="Due date">{action.due_date ?? '—'}</Field>
          <Field label="Evidence">{action.evidence_refs.join(', ') || '—'}</Field>
          <Field label="Expires">{action.evidence_expires_at ?? '—'}</Field>
          {!!action.expired_evidence.length && <Note>Expired evidence · {action.expired_evidence.join(', ')}</Note>}
          {editable && <ActionEditor id={row.failure_mode_id} action={action} />}
        </div>
      ))}
      {editable && <ActionEditor id={row.failure_mode_id} />}
      {!!row.history.length && <details>
        <summary className="cursor-pointer">Review history ({row.history.length})</summary>
        {row.history.map((entry, i) => <p key={i} className="py-1">
          {entry.at} · {entry.actor} · {entry.action} · {entry.field} {String(entry.from_value ?? '—')} → {String(entry.to_value ?? '—')} · {entry.reason}
        </p>)}
      </details>}
    </>
  );
}

export function Fmea({ payload }: { payload: FmeaClosurePayload }) {
  const { studio } = useSafety();
  const [status, setStatus] = useState('ALL');
  const [chain, setChain] = useState('ALL');
  const full = useReport<FmeaClosurePayload>('fmea.closure');
  // Studio expands the compact authored-only export to include unreviewed failure modes.
  const fetchFull = useRef(full.run);
  fetchFull.current = full.run;
  const needsFull = !!studio && (payload.items_scope === 'authored' || payload.items_truncated);
  useEffect(() => {
    if (needsFull) void fetchFull.current();
  }, [needsFull, studio?.project.version, studio?.variant]);

  const data = full.data ?? payload;
  const chains = [...new Set(data.items.flatMap(r => r.affected_chains.map(c => c.chain_id)))].sort();
  const rows = data.items.filter(r =>
    (status === 'ALL' || status === r.effective_status) &&
    (chain === 'ALL' || r.affected_chains.some(c => c.chain_id === chain)));
  return (
    <>
      <KpiRow label="Failure mode review summary">
        <Kpi label="Failure modes" value={data.item_count ?? data.items.length} />
        <Kpi label="Unrated with chain impact" value={data.unrated_count} />
        <Kpi label="Actions" value={data.action_count} />
        <Kpi label="Closed" value={data.status_counts.closed ?? 0} />
        <Kpi label="Reopened" value={data.reopened_count} tone={data.reopened_count ? 'bad' : undefined} />
      </KpiRow>
      {full.busy && <Note tone="info">Loading the complete review backlog…</Note>}
      {full.error && <Messages errors={[full.error]} />}
      {!full.busy && data.items_scope === 'authored' && <Note tone="info">
        This snapshot lists recorded reviews and actions. Counts include unreviewed failure modes.
      </Note>}
      {data.items_truncated && <Note>Some review items are omitted from this snapshot.</Note>}
      <Records title="Failure mode reviews" rows={rows} identify={r => r.failure_mode_id}
        actions={<>
          <Command preview label="Reconcile expiry" method="fmea.reconcileExpiry" />
          <SelectFilter label="Review filter" value={status} onChange={setStatus} options={reviewStatuses} allLabel="All reviews" />
          <SelectFilter label="Affected chain" value={chain} onChange={setChain} options={chains} allLabel="All chains" />
        </>}
        search={r => [r.element_id, r.failure_mode, ...r.actions.flatMap(a => [a.id, a.description, a.owner]),
          ...r.affected_chains.map(c => c.chain_name)].join(' ')}
        head={['Element', 'Failure', 'Chains', 'S / O / D', 'RPN', 'Actions', 'Review']}
        cells={r => [r.element_id, r.failure_mode, r.affected_chains.length,
          ratingFields.map(f => r[f] ?? '—').join(' / '), r.rpn ?? 'Unrated', r.actions.length,
          <StatusBadge value={r.effective_status} />]}
        detail={r => <Review row={r} />} />
    </>
  );
}
