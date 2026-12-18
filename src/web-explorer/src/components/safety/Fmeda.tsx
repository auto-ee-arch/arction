import { useState } from 'react';
import type { FmedaEntryResult, FmedaMetrics, FmedaPayload, FmedaScopeResult } from '../../types/safety14';
import { Field, IdLink, Kpi, KpiRow, Note, Records, Section, StatusBadge } from './shared';
import { Author, Command, ImportText, ReportButton, useReport, useSafety } from './workflow';

const metricLabels: [keyof FmedaMetrics, string][] = [
  ['dc_pct', 'DC (%)'], ['spfm_pct', 'SPFM (%)'], ['lfm_pct', 'LFM (%)'], ['pmhf_fit', 'PMHF (FIT)'],
];

function compact(value: number | null) {
  return value == null ? '—' : Number(value.toPrecision(6));
}

function Calculation({ result }: { result: FmedaEntryResult | FmedaScopeResult }) {
  return (
    <>
      {result.status === 'computed' && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Object.entries(result.metrics).map(([key, value]) => (
            <div key={key}>
              <div className="text-slate-500 dark:text-slate-400">{key} {key.endsWith('_pct') ? '(%)' : '(FIT)'}</div>
              <code>{value ?? '—'}</code>
            </div>
          ))}
        </div>
      )}
      {'blocked_entries' in result && !!result.blocked_entries.length && (
        <Note tone="bad">Blocked entries · {result.blocked_entries.join(', ')}</Note>
      )}
      {Object.entries(result.provenance).map(([key, values]) => (
        <Field key={key} label={key.replaceAll('_', ' ')}>
          {Object.entries(values).map(([name, count]) => `${name} ${count}`).join(' · ') || '—'}
        </Field>
      ))}
    </>
  );
}

function SupplierImport() {
  const [content, setContent] = useState('');
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer">Import supplier data</summary>
      <ImportText label="FMEDA CSV or JSON" accept=".csv,.json" value={content} change={setContent} />
      <Command preview label="Preview FMEDA import" method="safety.importFmeda"
        params={{ content }} disabled={!content.trim()} />
    </details>
  );
}

export function Fmeda({ payload }: { payload: FmedaPayload }) {
  const { editable, jump } = useSafety();
  const report = useReport<FmedaPayload>('safety.analyzeFmeda');
  const data = report.data ?? payload;
  const gaps = data.entries.flatMap(r => r.gaps);
  const { overall } = data;
  return (
    <>
      <KpiRow label="Project FMEDA results">
        <Kpi label="Calculation" value={<StatusBadge value={overall.status} />} hint={`${data.gap_count} input gaps`} />
        {metricLabels.map(([key, label]) => <Kpi key={key} label={label}
          value={overall.status === 'computed' ? compact(overall.metrics[key]) : '—'} />)}
      </KpiRow>
      <Section title={data.formula_version} actions={<>
        <ReportButton report={report}>Analyze FMEDA</ReportButton>
        <Author kinds={['fmeda_entries']} />
      </>}>
        <div className="space-y-3">
          <Note tone="info">{data.note}</Note>
          <p>λ · {data.units.lambda} · PMHF method · {data.pmhf_method}</p>
          <details className="space-y-2">
            <summary className="cursor-pointer">Project intermediates and provenance</summary>
            <Calculation result={overall} />
          </details>
          <details>
            <summary className="cursor-pointer">Formulas and units</summary>
            {Object.entries(data.formulas).map(([name, formula]) =>
              <Field key={name} label={name}><code>{formula}</code></Field>)}
            {Object.entries(data.units).map(([key, unit]) => <Field key={key} label={key}>{unit}</Field>)}
          </details>
          {editable && <SupplierImport />}
        </div>
      </Section>
      {!!data.gap_count && <Records title="Calculation blockers" rows={gaps} total={data.gap_count}
        identify={g => [g.entry_id, g.mode, g.code, g.field, g.message].join(' ')}
        head={['Entry', 'Failure mode', 'Field', 'Input gap']} search={g => g.message}
        cells={g => [g.entry_id, g.mode ?? '—', g.field, g.message]} />}
      <Records title="Safety goal metrics" rows={data.goals} identify={r => r.scope}
        head={['Scope', 'Entries', 'Status', ...metricLabels.map(([, label]) => label)]}
        cells={r => [r.scope, r.entry_ids.length, <StatusBadge value={r.status} />,
          ...metricLabels.map(([key]) => r.status === 'computed' ? compact(r.metrics[key]) : '—')]}
        detail={r => <Calculation result={r} />} />
      <Records title="FMEDA entries" rows={data.entries} identify={r => r.id} total={data.entry_count}
        head={['Entry', 'Element', 'Goal', 'Status', 'Total FIT', 'Gaps']}
        search={r => r.element_ref + ' ' + r.safety_goal_ref}
        cells={r => [r.id, <IdLink id={r.element_ref} onJump={jump} />, r.safety_goal_ref ?? '—',
          <StatusBadge value={r.status} />, r.status === 'computed' ? compact(r.metrics.lambda_total) : '—', r.gaps.length]}
        detail={r => <><Calculation result={r} /><Author kinds={['fmeda_entries']} id={r.id} /></>} />
    </>
  );
}
