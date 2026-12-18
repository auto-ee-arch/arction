import { useState } from 'react';
import type { MechanismTemplate, SafetyEvidencePayload, SafetyMechanismRow } from '../../types/safety14';
import { Evidences } from './Hara';
import {
  Badge, Choice, Field, IdList, Kpi, KpiRow, Note, Records, Section, SelectFilter, StatusBadge,
  TextInput, actionClass, fmtNum, inputClass, splitIds,
} from './shared';
import { Author, Command, EvidencePicker, ImportText, ReportButton, useReport, useSafety } from './workflow';

function ImportMechanisms() {
  const [source, setSource] = useState('project');
  const [content, setContent] = useState('');
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer font-semibold">Import mechanisms</summary>
      <Choice label="Source" options={['project', 'markdown', 'csv', 'json']} value={source} onChange={setSource} />
      {source === 'project'
        ? <p>Scan the current project descriptions for mechanism codes and preserve the original text.</p>
        : <ImportText label="mechanism records" accept=".csv,.md,.json" value={content} change={setContent} />}
      <Command preview label="Preview import" method="safety.importMechanisms"
        params={source === 'project' ? { source } : { source, content }} disabled={source !== 'project' && !content.trim()} />
    </details>
  );
}

function Templates() {
  const [path, setPath] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [code, setCode] = useState('');
  const [elements, setElements] = useState('');
  const [modes, setModes] = useState('');
  type Catalog = { templates: MechanismTemplate[] };
  const builtin = useReport<Catalog>('safety.listMechanismTemplates');
  const pack = useReport<Catalog>('safety.loadTemplatePack', { path });
  const templates = [...(builtin.data?.templates ?? []), ...(pack.data?.templates ?? [])];
  const template = templates.find(t => t.template_id === templateId) ?? templates[0];
  const local = template && pack.data?.templates.includes(template);
  return (
    <details className="mt-3 space-y-3">
      <summary className="cursor-pointer font-semibold">Mechanism templates</summary>
      <div className="flex flex-wrap items-center gap-3">
        <ReportButton report={builtin}>Browse built-in catalog</ReportButton>
        <TextInput label="Local pack" value={path} onChange={setPath} placeholder="Path to YAML or JSON" />
        <ReportButton report={pack} disabled={!path.trim()}>Load template pack</ReportButton>
      </div>
      {template && <>
        <label className="flex items-center gap-3">Template
          <select className={inputClass} value={template.template_id} onChange={e => setTemplateId(e.target.value)}>
            {templates.map(t => <option value={t.template_id} key={t.template_id}>{t.name} · {t.version}</option>)}
          </select>
        </label>
        <p>{template.mechanism_type} · {template.description}</p>
        {template.safe_state && <Field label="Safe state">{template.safe_state}</Field>}
        <div className="flex flex-wrap items-center gap-3">
          <TextInput label="Code" value={code} onChange={setCode} placeholder="Optional" />
          <TextInput label="Protected elements" value={elements} onChange={setElements} placeholder="Comma-separated IDs" />
          <TextInput label="Failure modes" value={modes} onChange={setModes} placeholder="Comma-separated IDs" />
          <Command preview label="Preview instance" method="safety.instantiateMechanism" params={{
            template_id: template.template_id, template_version: template.version,
            ...(local && { pack_path: path }), code,
            protected_element_refs: splitIds(elements), failure_mode_ids: splitIds(modes),
          }} />
        </div>
      </>}
    </details>
  );
}

function Verification({ row }: { row: SafetyMechanismRow }) {
  const [status, setStatus] = useState<string>(row.status);
  const [refs, setRefs] = useState(row.evidence_refs);
  const { evidence } = useSafety();
  const valid = evidence?.evidences.some(e => refs.includes(e.id) && e.effective_validity === 'valid');
  const blocked = status === 'verified' && !valid;
  return (
    <div className="space-y-2">
      <EvidencePicker value={refs} change={setRefs} />
      <div className="flex flex-wrap items-center gap-3">
        <Choice label="Mechanism status" value={status} onChange={setStatus} options={['planned', 'implemented', 'verified']} />
        <Command label="Update status and evidence" method="safety.setMechanismStatus"
          params={{ id: row.id, status, evidence_refs: refs }} disabled={blocked} />
        <Author kinds={['safety_mechanisms']} id={row.id} label="Edit instance" />
      </div>
      {blocked && <Note tone="bad">DRC-SAF-007 · Link at least one valid, unexpired evidence record before verification.</Note>}
    </div>
  );
}

export function Mechanisms({ payload }: { payload: SafetyEvidencePayload }) {
  const { jump, editable } = useSafety();
  const [filter, setFilter] = useState('ALL');
  const [evidence, setEvidence] = useState('ALL');
  const all = useReport<{ rows: SafetyMechanismRow[] }>('safety.listMechanisms');
  const summary = payload.summary;
  const rows = (all.data?.rows ?? payload.mechanisms).filter(r =>
    (filter === 'ALL' || filter === r.status) && (evidence === 'ALL' || evidence === r.evidence_state));
  return (
    <>
      <KpiRow label="Mechanism summary">
        <Kpi label="Mechanisms in variant" value={summary.mechanisms} />
        <Kpi label="Planned" value={summary.mechanism_status.planned} />
        <Kpi label="Implemented" value={summary.mechanism_status.implemented} />
        <Kpi label="Marked verified" value={summary.mechanism_status.verified} />
        <Kpi label="Verification blocked" value={summary.mechanisms_verification_blocked}
          tone={summary.mechanisms_verification_blocked ? 'bad' : undefined} />
      </KpiRow>
      {editable && <Section title="Project catalog" actions={<Author kinds={['safety_mechanisms']} />}>
        <ImportMechanisms />
        <Templates />
      </Section>}
      <Records title={all.data ? 'Mechanisms across variants' : 'Safety mechanisms'} rows={rows}
        identify={r => r.id} total={!all.data && filter === 'ALL' && evidence === 'ALL' ? payload.truncated.mechanisms : undefined}
        actions={<>
          {all.data
            ? <button className={actionClass} type="button" onClick={all.clear}>Show variant</button>
            : <ReportButton report={all}>Show all variants</ReportButton>}
          <SelectFilter label="Status filter" value={filter} onChange={setFilter}
            options={['planned', 'implemented', 'verified']} allLabel="All statuses" />
          <SelectFilter label="Evidence filter" value={evidence} onChange={setEvidence}
            options={['valid', 'invalid', 'missing']} allLabel="All evidence" />
        </>}
        search={r => [r.code, r.name, r.owner, ...r.protected_element_refs, ...r.failure_mode_ids, r.original_text].join(' ')}
        head={['Code', 'Mechanism', 'Status', 'Evidence', 'Elements', 'Modes', 'Owner']}
        cells={r => [r.code || r.id, r.name, <StatusBadge value={r.status} />, <StatusBadge value={r.evidence_state} />,
          r.protected_element_refs.length, r.failure_mode_ids.length, r.owner || '—']}
        detail={r => <>
          {r.verification_blocked && <Badge tone="bad">DRC-SAF-007 · Verification blocked</Badge>}
          <Field label="Instance">{r.id} · {r.mechanism_type}</Field>
          {r.template_ref && <Field label="Template">{r.template_ref} · {r.template_version}</Field>}
          <Field label="Protected elements"><IdList ids={r.protected_element_refs} max={Infinity} onJump={jump} /></Field>
          <Field label="Failure modes"><IdList ids={r.failure_mode_ids} max={Infinity} onJump={jump} /></Field>
          <Field label="Test interval (ms)">{fmtNum(r.diagnostic_test_interval_ms)}</Field>
          <Field label="Fault reaction (ms)">{fmtNum(r.fault_reaction_time_ms)}</Field>
          <Field label="DC (%)">{fmtNum(r.diagnostic_coverage_pct)}</Field>
          <Field label="Safe state">{r.safe_state || '—'}</Field>
          {r.original_text && <Field label="Original text">{r.original_text}</Field>}
          {r.evidence_refs.map(id => <Field label={id} key={id}><StatusBadge value={r.evidence_validity[id]} /></Field>)}
          {editable && <Verification row={r} />}
        </>} />
      <Evidences payload={payload} />
    </>
  );
}
