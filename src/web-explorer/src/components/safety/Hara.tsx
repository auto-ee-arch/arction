import { useState } from 'react';
import type {
  HazardousEventRow, SafetyEvidencePayload, SafetyGoalRow, SuggestedAsil,
} from '../../types/safety14';
import {
  ASILS, AsilBadge, Badge, Choice, Field, IdLink, IdList, Kpi, KpiRow, Note, Records,
  Section, SelectFilter, StatusBadge, TextInput, fmtNum,
} from './shared';
import { Author, Command, ReportButton, useReport, useSafety } from './workflow';

function Matrix() {
  const [severity, setSeverity] = useState('');
  const [exposure, setExposure] = useState('');
  const [controllability, setControllability] = useState('');
  const report = useReport<{ suggested_asil: SuggestedAsil; matrix_version: string }>(
    'safety.suggestAsil', { severity, exposure, controllability },
  );
  return (
    <details>
      <summary className="cursor-pointer">Try an S/E/C combination</summary>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Choice label="Severity" value={severity} options={['S0', 'S1', 'S2', 'S3']} blank="—" onChange={setSeverity} />
        <Choice label="Exposure" value={exposure} options={['E0', 'E1', 'E2', 'E3', 'E4']} blank="—" onChange={setExposure} />
        <Choice label="Controllability" value={controllability} options={['C0', 'C1', 'C2', 'C3']} blank="—" onChange={setControllability} />
        <ReportButton report={report}>Suggest ASIL</ReportButton>
        {report.data && <span>{report.data.matrix_version} · <AsilBadge value={report.data.suggested_asil} /></span>}
      </div>
    </details>
  );
}

function Approval({ row }: { row: HazardousEventRow | SafetyGoalRow }) {
  const { studio, editable } = useSafety();
  const [approver, setApprover] = useState('');
  const [rationale, setRationale] = useState('');
  const isEvent = 'suggested_asil' in row;
  const candidate = isEvent && row.suggested_asil !== 'undetermined' ? row.suggested_asil : '';
  const [chosen, setChosen] = useState<string>(candidate);
  const audit = studio?.project.rows.find(r => r.id === row.id)?.data.audit_log;
  return (
    <>
      {row.stale && <Note tone="bad">DRC-SAF-011 · Stale approval · {row.stale_reason}</Note>}
      {row.approver && <Field label="Last approval">{row.approver} · {row.approved_at}</Field>}
      {row.original_text && <Field label="Original draft">{row.original_text}</Field>}
      {audit?.length > 0 && (
        <details>
          <summary className="cursor-pointer">Approval history ({audit.length})</summary>
          {audit.map((entry: { at: string; actor: string; action: string; reason: string }, i: number) => (
            <p key={i}>{entry.at} · {entry.actor} · {entry.action} · {entry.reason}</p>
          ))}
        </details>
      )}
      {editable && <div className="flex flex-wrap items-center gap-2">
        <Author kinds={[isEvent ? 'hazardous_events' : 'safety_goals']} id={row.id} />
        {isEvent && !candidate ? (
          <Note>Complete the event ratings before approval.</Note>
        ) : <>
          <TextInput label="Approver" value={approver} onChange={setApprover} />
          {isEvent && <>
            <Choice label="Approved ASIL" options={ASILS} value={chosen} onChange={setChosen} />
            <TextInput label="Rationale" value={rationale} onChange={setRationale}
              placeholder={chosen !== candidate ? 'Required for deviation' : 'Optional'} />
          </>}
          <Command label={isEvent ? 'Approve event' : 'Approve goal'}
            method={isEvent ? 'safety.approveHazardousEvent' : 'safety.approveSafetyGoal'}
            disabled={!approver.trim() || (isEvent && candidate !== chosen && !rationale.trim())}
            params={{ id: row.id, approver, ...(isEvent && { approved_asil: chosen, rationale }) }} />
        </>}
      </div>}
    </>
  );
}

function ApprovalBadge({ row }: { row: HazardousEventRow | SafetyGoalRow }) {
  return row.stale ? <Badge tone="bad" title={row.stale_reason ?? ''}>Stale</Badge> : <StatusBadge value={row.approval_status} />;
}

export function Evidences({ payload }: { payload: SafetyEvidencePayload }) {
  return (
    <Records title="Verification evidence" rows={payload.evidences} identify={r => r.id}
      actions={<Author kinds={['verification_evidences']} />}
      search={r => [r.title, r.artifact_ref, r.owner].join(' ')}
      head={['Evidence', 'Title', 'Source', 'Owner', 'Validity', 'Expires']}
      cells={r => [r.id, r.title, r.kind, r.owner, <StatusBadge value={r.effective_validity} />, r.expires_at ?? '—']}
      detail={r => <>
        <Field label="Artifact">{r.artifact_ref || '—'}</Field>
        <Field label="Status"><StatusBadge value={r.status} /></Field>
        <Field label="Verified">{r.verified_at ?? '—'}</Field>
        <Author kinds={['verification_evidences']} id={r.id} />
      </>} />
  );
}

export function Hara({ payload }: { payload: SafetyEvidencePayload }) {
  const { studio, jump, editable } = useSafety();
  const [filter, setFilter] = useState('ALL');
  const summary = payload.summary;
  return (
    <>
      <KpiRow label="HARA summary">
        <Kpi label="Hazardous events" value={summary.hazardous_events} />
        <Kpi label="Pending review" value={summary.event_approval.pending_review} tone="warn" />
        <Kpi label="Recorded approvals" value={summary.event_approval.approved} />
        <Kpi label="Stale approvals" value={summary.stale_approvals} tone={summary.stale_approvals ? 'bad' : undefined} />
        <Kpi label="Safety goals" value={summary.safety_goals} />
      </KpiRow>
      <Section title="Hazard analysis and risk assessment"
        actions={<>
          <Command preview label="Migrate HARA drafts" method="safety.migrateHaraDrafts" />
          <Command preview label="Reconcile approvals" method="safety.reconcileApprovals" />
        </>}>
        <p className="mb-2 text-slate-500 dark:text-slate-400">
          {payload.matrix_versions.join(', ')} · Suggestions require human approval. A changed input can invalidate linked approvals.
        </p>
        {studio && <Matrix />}
      </Section>
      <Records title="Hazardous events" identify={r => r.id}
        rows={payload.hazardous_events.filter(r => filter === 'ALL' || (filter === 'stale' ? r.stale : r.approval_status === filter))}
        total={filter === 'ALL' ? payload.truncated.hazardous_events : undefined}
        actions={<>
          <SelectFilter label="Event approval" value={filter} onChange={setFilter}
            options={[...Object.keys(summary.event_approval), 'stale']} allLabel="All approvals" />
          <Author kinds={['hazardous_events']} />
        </>}
        search={r => [r.name, r.source_req_ref, r.hazard_ref, r.scenario_ref, r.original_text].join(' ')}
        head={['Event', 'Hazard', 'Scenario', 'S / E / C', 'Suggested', 'Approved ASIL', 'Status']}
        cells={r => [r.id, r.hazard_ref ?? '—', r.scenario_ref ?? '—',
          [r.severity, r.exposure, r.controllability].map(v => v ?? '—').join(' / '),
          <AsilBadge value={r.suggested_asil} />, <AsilBadge value={r.approved_asil} />, <ApprovalBadge row={r} />]}
        empty="No events. Create an event or migrate existing HARA drafts in Studio."
        detail={r => <>
          <Field label="Event">{r.name || r.id}</Field>
          <Field label="Matrix">{r.matrix_version}</Field>
          <Field label="Item">{r.item_ref ?? '—'}</Field>
          <Field label="Source"><IdLink id={r.source_req_ref} onJump={jump} /></Field>
          <Field label="Rationale">{r.rationale || '—'}</Field>
          {!!r.missing_ratings.length && <Note>Missing ratings · {r.missing_ratings.join(', ')}</Note>}
          <Approval row={r} />
        </>} />
      <Records title="Safety goals" identify={r => r.id} rows={payload.safety_goals}
        actions={<Author kinds={['safety_goals']} />}
        search={r => [r.code, r.title, r.source_req_ref, ...r.hazardous_event_refs].join(' ')}
        head={['Goal', 'Title', 'ASIL', 'Events', 'FTTI (ms)', 'Status']}
        cells={r => [r.code || r.id, r.title, <AsilBadge value={r.asil} />, <IdList ids={r.hazardous_event_refs} />,
          fmtNum(r.ftti_ms), <ApprovalBadge row={r} />]}
        detail={r => <>
          <Field label="Goal">{r.id}</Field>
          <Field label="Safe state">{r.safe_state || '—'}</Field>
          <Field label="Events">{r.hazardous_event_refs.join(', ') || '—'}</Field>
          <Field label="Source"><IdLink id={r.source_req_ref} onJump={jump} /></Field>
          <Field label="Requirements"><IdList ids={r.req_refs} onJump={jump} /></Field>
          <Field label="FSRs">{r.fsr_refs.join(', ') || '—'}</Field>
          <Approval row={r} />
        </>} />
      <Records title="Items" identify={r => r.id} rows={payload.items} actions={<Author kinds={['item_definitions']} />}
        head={['Item', 'Name', 'Boundary', 'Requirements']}
        cells={r => [r.id, r.name, <IdList ids={r.boundary_refs} onJump={jump} />, <IdList ids={r.req_refs} onJump={jump} />]}
        detail={r => <><p>{r.description}</p><Author kinds={['item_definitions']} id={r.id} /></>} />
      <Records title="Operational scenarios" identify={r => r.id} rows={payload.scenarios}
        actions={<Author kinds={['operational_scenarios']} />} search={r => r.name + ' ' + r.description}
        head={['Scenario', 'Name', 'Operating mode', 'Environment']}
        cells={r => [r.id, r.name, r.operating_mode, r.environment]}
        detail={r => <><p>{r.description}</p><Author kinds={['operational_scenarios']} id={r.id} /></>} />
      <Records title="Hazards" identify={r => r.id} rows={payload.hazards}
        actions={<Author kinds={['hazards']} />} search={r => r.name + ' ' + r.malfunction}
        head={['Hazard', 'Name', 'Item', 'Malfunction']} cells={r => [r.id, r.name, r.item_ref ?? '—', r.malfunction]}
        detail={r => <><p>{r.description}</p><Author kinds={['hazards']} id={r.id} /></>} />
      <Records title="Functional safety requirements" identify={r => r.id} rows={payload.fsrs}
        actions={<Author kinds={['fsrs']} />} head={['FSR', 'Title', 'Goal', 'ASIL', 'Allocation', 'Approval']}
        cells={r => [r.id, r.title, r.safety_goal_ref, <AsilBadge value={r.asil} />,
          <IdList ids={r.allocated_refs} onJump={jump} />, <StatusBadge value={r.approval_status} />]}
        detail={editable ? r => <Author kinds={['fsrs']} id={r.id} /> : undefined} />
      <Records title="Technical safety requirements" identify={r => r.id} rows={payload.tsrs}
        actions={<Author kinds={['tsrs']} />} head={['TSR', 'Title', 'FSR', 'ASIL', 'Allocation', 'Valid evidence', 'Approval']}
        cells={r => [r.id, r.title, r.fsr_ref, <AsilBadge value={r.asil} />, <IdList ids={r.allocated_refs} onJump={jump} />,
          <IdList ids={r.valid_evidence_refs} />, <StatusBadge value={r.approval_status} />]}
        detail={r => <>
          <Field label="Linked evidence">{r.verification_evidence_refs.join(', ') || '—'}</Field>
          <Author kinds={['tsrs']} id={r.id} />
        </>} />
      <Evidences payload={payload} />
    </>
  );
}
