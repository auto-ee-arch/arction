import { useState } from 'react';
import type { FaultRunResult, FaultScenariosPayload, TrajectoryReport } from '../../types/safety14';
import {
  Choice, Field, IdList, Messages, Note, Records, Section, StatusBadge, TextInput, TruncationNote,
  fmtNum, inputClass, splitIds,
} from './shared';
import { Author, Command, ImportText, ReportButton, useReport, useSafety } from './workflow';

function Runs({ rows, total }: { rows: FaultRunResult[]; total?: number }) {
  return (
    <>
      {total != null && total > rows.length && <TruncationNote shown={rows.length} total={total} what="runs" />}
      {rows.map(run => (
        <div key={run.id} className="space-y-1 rounded border border-slate-400/40 p-3">
          <div className="flex flex-wrap items-center gap-2 font-semibold">
            {run.id} · {run.source_kind} <StatusBadge value={run.verdict} /> {run.reason}
          </div>
          <Field label="Scenario">{run.scenario_ref} · {run.variant ?? 'All variants'}</Field>
          <Field label="Event times (ms)">
            Injection {fmtNum(run.injected_at_ms)} · Detection {fmtNum(run.detected_at_ms)} · Reaction {fmtNum(run.reacted_at_ms)} · Recovery {fmtNum(run.recovered_at_ms)}
          </Field>
          <Field label="Reaction time (ms)">{fmtNum(run.reaction_time_ms)}</Field>
          <Field label="Evidence">{run.evidence_ref ?? '—'}</Field>
          <Field label="Trajectory">{run.trace_artifact_ref || '—'}</Field>
        </div>
      ))}
    </>
  );
}

function Trajectory({ data }: { data: FaultScenariosPayload }) {
  const { evidence, editable } = useSafety();
  const [content, setContent] = useState('');
  const [scenario, setScenario] = useState('');
  const [artifact, setArtifact] = useState('');
  const [reference, setReference] = useState('');
  const [gateways, setGateways] = useState('');
  const [receivers, setReceivers] = useState('');
  const [windowMs, setWindowMs] = useState('20');
  const args = {
    content, scenario_ref: scenario,
    ...(gateways.trim() && { gateway_sources: splitIds(gateways) }),
    ...(receivers.trim() && { receiver_sources: splitIds(receivers) }),
    duplicate_window_ms: Number(windowMs),
  };
  const report = useReport<TrajectoryReport>('safety.analyzeTrajectory', args);
  const result = report.data;
  return (
    <Section title="Offline trajectory">
      <div className="space-y-3">
        <label className="flex flex-wrap items-center gap-2">
          Fault scenario
          <select className={inputClass} value={scenario} onChange={e => setScenario(e.target.value)}>
            <option value="">Analyze without a scenario</option>
            {data.scenarios.map(s => <option value={s.id} key={s.id}>{s.name} · {s.id}</option>)}
          </select>
        </label>
        <p>CSV or JSON · timestamp_ms, source, channel, event_type, value, source_kind</p>
        <p className="text-slate-500 dark:text-slate-400">Event types · {data.event_vocabulary.join(', ')}</p>
        <ImportText label="trajectory events" accept=".csv,.json" value={content} change={setContent} />
        <details>
          <summary className="cursor-pointer">Detection settings</summary>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <TextInput label="Gateway sources" value={gateways} onChange={setGateways} placeholder="From project" />
            <TextInput label="Receiver sources" value={receivers} onChange={setReceivers} placeholder="From trajectory" />
            <TextInput label="Duplicate window (ms)" type="number" min={0} value={windowMs} onChange={setWindowMs} />
          </div>
        </details>
        <ReportButton report={report} disabled={!content.trim() || !windowMs || Number(windowMs) < 0}>
          Analyze trajectory
        </ReportButton>
        {result && <>
          <Messages errors={result.errors} warnings={result.warnings} />
          <Note tone="info">{result.analysis.note}</Note>
          {editable && !!scenario && !result.errors.length && (
            <div className="flex flex-wrap gap-3">
              <TextInput label="Trace artifact" value={artifact} onChange={setArtifact} placeholder="Path or URI" />
              <Choice label="Evidence" value={reference} options={evidence?.evidences.map(e => e.id) ?? []}
                onChange={setReference} blank="No evidence" />
            </div>
          )}
          {Object.values(result.analysis.analyses).map(run => (
            <div key={run.source_kind} className="space-y-2 rounded border border-slate-400/40 p-3">
              <div className="font-semibold">{run.source_kind} · {run.event_count} events</div>
              <Field label="FTTI"><StatusBadge value={run.ftti.verdict} /> {run.ftti.reason}</Field>
              {run.duplicate_actuations.map((dup, i) => <Note key={i} tone="bad">
                Duplicate actuation · {dup.actuator} · {dup.count} executions · {dup.request_id} · {dup.channels.join(', ')} · {dup.timestamps_ms.join(', ')} ms
              </Note>)}
              {run.deduplicated_requests.map(req => <p key={req.request_id}>
                Deduplicated request · {req.request_id} · {req.executions} execution(s)
              </p>)}
              {run.signatures.map((s, i) => <Note key={i}>
                {s.kind === 'gateway_loss' ? 'Gateway loss' : 'Receiver failure'} · {s.source} · {s.detail}
              </Note>)}
              {!!run.receiver_timeouts.length && <p>Receiver timeouts · {run.receiver_timeouts.join(', ')}</p>}
              {scenario && <Command preview label={`Preview ${run.source_kind} run`} method="safety.recordFaultRun"
                disabled={!!result.errors.length}
                params={{ ...args, source_kind: run.source_kind, evidence_ref: reference, trace_artifact_ref: artifact }} />}
            </div>
          ))}
        </>}
      </div>
    </Section>
  );
}

export function Faults({ payload }: { payload: FaultScenariosPayload }) {
  const { jump, studio } = useSafety();
  const report = useReport<FaultScenariosPayload>('safety.analyzeFaultScenarios');
  const data = report.data ?? payload;
  return (
    <>
      {studio && <Trajectory data={data} />}
      <Records title="Fault scenarios" rows={data.scenarios} identify={r => r.id} total={data.scenario_count}
        actions={<>
          <ReportButton report={report}>Analyze scenarios</ReportButton>
          <Author kinds={['fault_scenarios']} />
        </>}
        search={r => [r.name, r.fault_type, ...r.targets].join(' ')}
        head={['Scenario', 'Fault', 'Approved FTTI (ms)', 'Simulation', 'Bench / HIL', 'Runs']}
        cells={r => [r.name, r.fault_type.replaceAll('_', ' '), fmtNum(r.approved_ftti_ms),
          <StatusBadge value={r.verdicts_by_source_kind.simulation?.verdict} />,
          <StatusBadge value={r.verdicts_by_source_kind.bench_hil?.verdict} />, r.runs_total ?? r.runs.length]}
        detail={r => <>
          <Field label="Scenario">{r.id}</Field>
          <Field label="Targets"><IdList ids={r.targets} max={Infinity} onJump={jump} /></Field>
          <Field label="Expected safe state">{r.expected_safe_state || '—'}</Field>
          <Field label="Safety goal">{r.safety_goal_ref ?? '—'}</Field>
          <Author kinds={['fault_scenarios']} id={r.id} />
          {!r.approved_ftti_ms && <Note>FTTI is undetermined until a deadline is approved.</Note>}
          <Runs rows={r.runs} total={r.runs_total} />
        </>} />
      {!!data.orphan_runs.length && <Section title="Runs without a matching scenario"><Runs rows={data.orphan_runs} /></Section>}
    </>
  );
}
