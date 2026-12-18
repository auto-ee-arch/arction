import { useState } from 'react';
import type { AsilImpactAnalysis, AsilOverview } from '../../types/safety14';
import {
  ASILS, AsilBadge, Badge, Choice, Field, IdLink, IdList, Messages, Note, Records, Section,
  StatusBadge, inputClass,
} from './shared';
import { Author, Command, ReportButton, useReport, useSafety } from './workflow';

function ImpactPlan({ data }: { data: AsilImpactAnalysis }) {
  const { editable, jump } = useSafety();
  const [accepted, setAccepted] = useState<string[]>([]);
  const target = data.target;
  return (
    <>
      <Messages warnings={data.warnings} />
      {data.capability_gaps.map((gap, i) => <Note key={i} tone="bad">
        {gap.message} · {gap.path.join(' → ')}
      </Note>)}
      {data.decompositions.map(dec => dec.messages.map(message =>
        <Note key={dec.id + message}>{dec.id} · {message}</Note>,
      ))}
      <Records title={`Proposed changes · ${target.id}`} rows={data.changes} identify={r => r.change_id}
        head={['Change', 'Field', 'Current', 'Proposed', 'Reason']}
        empty="No changes proposed. Review the impacted objects and capability gaps."
        actions={<Command label={`Preview selected (${accepted.length})`} method="safety.applyAsilPropagation"
          params={{ target_id: target.id, proposed_asil: target.proposed_asil, accepted_changes: accepted }}
          preview disabled={!accepted.length} />}
        cells={r => [
          <label className="flex items-center gap-2">
            {editable && <input type="checkbox" checked={accepted.includes(r.change_id)} onChange={e =>
              setAccepted(e.target.checked ? [...accepted, r.change_id] : accepted.filter(id => id !== r.change_id))} />}
            {r.entity_id}
          </label>, r.field, <AsilBadge value={r.from} />, <AsilBadge value={r.to} />, r.reason,
        ]} />
      <Records title="Downstream impact" rows={data.impacted} identify={r => r.entity_id}
        search={r => [...r.reasons, ...r.notes, ...r.paths.flat()].join(' ')}
        head={['Object', 'Action', 'Current', 'Required', 'Reason and paths']}
        cells={r => [
          <IdLink id={r.entity_id} onJump={jump} />,
          <><StatusBadge value={r.action} /> {r.manual_lock && <Badge tone="warn">Manual lock</Badge>}</>,
          <AsilBadge value={r.current_asil} />, <AsilBadge value={r.required_asil} />,
          <>
            {r.reasons.join(' · ')}
            {r.paths.map((path, i) => <p key={i} className="text-slate-500 dark:text-slate-400">{path.join(' → ')}</p>)}
            {r.notes.map((note, i) => <p key={i}>{note}</p>)}
            {!!r.shared_with.length && <p>Shared with {r.shared_with.join(', ')}</p>}
          </>,
        ]} />
    </>
  );
}

function ImpactAnalysis() {
  const { studio } = useSafety();
  const [target, setTarget] = useState('');
  const [asil, setAsil] = useState('ASIL_D');
  const analysis = useReport<AsilImpactAnalysis>('safety.analyzeAsilPropagation', {
    target_id: target, proposed_asil: asil,
  });
  const targets = studio?.project.rows.filter(r =>
    ['safety_goals', 'requirements', 'functional_chains'].includes(r.kind),
  );
  return (
    <>
      <Section title="Analyze a proposed ASIL">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2">
            Target
            <input list="asil-targets" className={inputClass + ' w-64'} value={target}
              placeholder="Goal, requirement or chain ID" onChange={e => setTarget(e.target.value)} />
            <datalist id="asil-targets">
              {targets?.map(r => <option value={r.id} key={r.id} label={r.data.title || r.data.name} />)}
            </datalist>
          </label>
          <Choice label="Proposed ASIL" options={ASILS} value={asil} onChange={setAsil} />
          <ReportButton disabled={!target.trim()} report={analysis}>Analyze impact</ReportButton>
        </div>
      </Section>
      {analysis.data && <ImpactPlan data={analysis.data} />}
    </>
  );
}

export function Propagation({ data }: { data: AsilOverview }) {
  const { jump, studio } = useSafety();
  return (
    <>
      {studio && <ImpactAnalysis />}
      <Records title="Capability and independence gaps" rows={data.gaps} identify={r => r.entity_id + r.code + r.message}
        head={['Object', 'Severity', 'Finding', 'Required', 'Available']}
        empty="No assignment or decomposition gaps reported in this scope."
        cells={r => [r.entity_id, <StatusBadge value={r.severity} />, <>{r.message} {r.hint}</>,
          <AsilBadge value={r.required} />, <AsilBadge value={r.available} />]} />
      <Records title="ASIL assignments" rows={data.assignments} identify={r => r.id} search={r => r.entity_ref}
        actions={<Author kinds={['asil_assignments']} />}
        head={['Assignment', 'Object', 'Required', 'Responsibility', 'Target', 'Verified', 'Lock']}
        cells={r => [r.id, <IdLink id={r.entity_ref} onJump={jump} />, <AsilBadge value={r.required_asil} />,
          <AsilBadge value={r.allocated_responsibility} />, <AsilBadge value={r.target_capability} />,
          <AsilBadge value={r.verified_capability} />, r.manual_lock ? <Badge tone="warn">Locked</Badge> : '—']}
        detail={r => <>
          <Field label="Decomposition">{r.decomposition_ref ?? '—'}</Field>
          <Field label="Waiver">{r.waiver_ref ?? '—'}</Field>
          <Field label="Approval"><StatusBadge value={r.approval_status} /></Field>
          <Author kinds={['asil_assignments']} id={r.id} />
        </>} />
      <Records title="ASIL decompositions" rows={data.decompositions} identify={r => r.id}
        actions={<Author kinds={['asil_decompositions']} />}
        head={['Decomposition', 'Parent', 'ASIL', 'Scheme', 'Independence', 'Evidence']}
        cells={r => [r.id, r.parent_ref, <AsilBadge value={r.original_asil} />, r.decomposition_scheme,
          <StatusBadge value={r.independence_status} />, <StatusBadge value={r.evidence_validity ?? 'missing'} />]}
        detail={r => <>
          {r.scheme_error && <Note tone="bad">{r.scheme_error}</Note>}
          <Field label="Elements"><IdList ids={r.element_refs} onJump={jump} /></Field>
          <Field label="Evidence">{r.independence_evidence_ref ?? '—'}</Field>
          <Field label="Waiver">{r.waiver_ref ?? '—'}</Field>
          <Author kinds={['asil_decompositions']} id={r.id} />
        </>} />
    </>
  );
}
