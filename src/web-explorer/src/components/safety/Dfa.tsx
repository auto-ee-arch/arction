import { useState } from 'react';
import type { DfaGroup, DfaPayload, DfaSinglePoint } from '../../types/safety14';
import {
  AsilBadge, Field, IdLink, IdList, Kpi, KpiRow, Note, Records, SelectFilter, StatusBadge, Table, td,
} from './shared';
import { Author, ReportButton, useReport, useSafety } from './workflow';

function SinglePoints({ points }: { points: DfaSinglePoint[] }) {
  const { jump } = useSafety();
  return (
    <Field label="Single points">
      {points.length ? points.map(point => (
        <span key={point.failure_mode_id} className="block">
          <IdLink id={point.element_id} onJump={jump} /> · {point.failure_mode_id}
        </span>
      )) : 'None reported'}
    </Field>
  );
}

function Group({ group }: { group: DfaGroup }) {
  const { jump } = useSafety();
  return (
    <>
      <Field label="Subject">{group.subject_ref} · {group.kind}</Field>
      {group.decomposition_independence && <Field label="Decomposition">
        <StatusBadge value={group.decomposition_independence} />
      </Field>}
      <Field label="Common endpoints"><IdList ids={group.common_endpoints} onJump={jump} /></Field>
      <SinglePoints points={group.single_points} />
      {group.decision_sources.map(source => (
        <Field label="Decision source" key={source.function_id}>
          <IdLink id={source.function_id} onJump={jump} /> <StatusBadge value={source.status} /> {source.reason}
          <br /><IdList ids={[...source.components, ...source.ecus]} onJump={jump} />
        </Field>
      ))}
      {group.branches.map((branch, i) => <Field label={branch.label} key={i}>
        {branch.path} <IdList ids={branch.refs} total={branch.refs_total} onJump={jump} max={Infinity} />
      </Field>)}
      <Table head={['Dependency', 'Status', 'Shared objects', 'Reason and evidence']}>
        {group.categories.map(category => <tr key={category.category} className="align-top">
          <td className={td}>{category.category.replaceAll('_', ' ')}</td>
          <td className={td}><StatusBadge value={category.status} /></td>
          <td className={td}><IdList ids={category.shared_refs} total={category.shared_refs_total} onJump={jump} max={Infinity} /></td>
          <td className={td}>
            {category.reason} {category.detail}
            {category.paths.map((path, i) => <p key={i}>{path}</p>)}
            {category.review_conflict && <Note tone="bad">Review conflicts with modeled dependencies.</Note>}
            {category.reviews.map(review => (
              <div key={review.id} className="flex flex-wrap items-center gap-2">
                {review.id} <StatusBadge value={review.independence_status} />
                <StatusBadge value={review.valid_evidence ? 'valid' : 'missing'} />
                <IdList ids={review.evidence_refs} />
                {review.source === 'dfa_review' && <Author kinds={['dfa_reviews']} id={review.id} />}
              </div>
            ))}
          </td>
        </tr>)}
      </Table>
      {group.kind === 'common_cause_group' && <Author kinds={['common_cause_groups']} id={group.subject_ref} />}
    </>
  );
}

export function Dfa({ payload }: { payload: DfaPayload }) {
  const { jump, studio, editable } = useSafety();
  const report = useReport<DfaPayload>('safety.analyzeDfa');
  const data = report.data ?? payload;
  const [filter, setFilter] = useState('ALL');
  const rows = data.groups.filter(g => filter === 'ALL' || g.overall_status === filter);
  const reviewRows = studio?.project.rows.filter(r => ['common_cause_groups', 'dfa_reviews'].includes(r.kind)) ?? [];
  return (
    <>
      <KpiRow label="Dependent failure summary">
        <Kpi label="Redundancy groups" value={data.group_count ?? data.groups.length} />
        <Kpi label="Shared" value={data.status_counts.shared ?? 0} tone="bad" />
        <Kpi label="Pending confirmation" value={data.status_counts.pending_confirmation ?? 0} tone="warn" />
        <Kpi label="No shared dependency" value={data.status_counts.independent ?? 0} />
        <Kpi label="Chains" value={data.chain_count ?? data.chains.length} />
      </KpiRow>
      <Note tone="info">{data.note}</Note>
      {!data.single_points_evaluated && <Note>Single points have not been evaluated in this scope.</Note>}
      <Records title="Dependent failures" rows={rows} identify={r => r.id}
        total={filter === 'ALL' ? data.group_count : undefined}
        actions={<>
          <ReportButton report={report}>Analyze DFA</ReportButton>
          <SelectFilter label="Independence status" value={filter} onChange={setFilter}
            options={['shared', 'pending_confirmation', 'independent']} allLabel="All groups" />
        </>}
        search={r => [r.label, r.subject_ref, ...r.shared_categories, ...r.decision_sources.map(d => d.function_id),
          ...r.single_points.map(p => p.element_id)].join(' ')}
        head={['Group', 'ASIL', 'Modeled status', 'Shared dependencies', 'Pending review', 'Single points']}
        cells={r => [r.label || r.id, <AsilBadge value={r.asil} />, <StatusBadge value={r.overall_status} />,
          r.shared_categories.join(', ') || '—', r.pending_categories.join(', ') || '—',
          data.single_points_evaluated ? r.single_points.length : '—']}
        detail={r => <Group group={r} />} />
      <Records title="Safety chains" rows={data.chains} identify={r => r.chain_id} total={data.chain_count}
        head={['Chain', 'ASIL', 'Goal', 'Single-point elements', 'Pending review']}
        search={r => [r.chain_name, ...r.single_points.map(p => p.element_id)].join(' ')}
        cells={r => [r.chain_name, <AsilBadge value={r.asil} />, r.safety_goal_ref ?? '—',
          <IdList ids={[...new Set(r.single_points.map(p => p.element_id))]} onJump={jump} />,
          r.pending_categories.join(', ') || '—']}
        detail={r => <>
          <Field label="Chain"><IdLink id={r.chain_id} onJump={jump} /></Field>
          <SinglePoints points={r.single_points} />
          {Object.entries(r.dependencies).map(([category, ids]) => (
            Array.isArray(ids) && <Field label={category} key={category}>
              <IdList ids={ids} onJump={jump} max={Infinity} />
            </Field>
          ))}
        </>} />
      {editable && <Records title="Project reviews" rows={reviewRows} identify={r => r.id}
        actions={<Author kinds={['dfa_reviews', 'common_cause_groups']} label="New record" />}
        head={['Record', 'Category', 'Status', 'Rationale']}
        cells={r => [r.id, r.data.category, <StatusBadge value={r.data.independence_status} />, r.data.rationale]}
        detail={r => <Author kinds={[r.kind]} id={r.id} />} />}
    </>
  );
}
