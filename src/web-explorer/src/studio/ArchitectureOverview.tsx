import type { Issue, Row, View } from './model';
import './overview.css';

export type CoverageEntry = {
  key: string;
  status: 'passed' | 'failed' | 'not_assessed' | 'not_applicable' | 'blocked';
  scope: string;
  detail: string;
  refs?: string[];
  variant?: string;
};

type CoverageProps = {
  coverage?: readonly CoverageEntry[];
  release_blockers?: readonly Issue[];
  onSelect?: (id: string) => void;
};

const statuses: Record<CoverageEntry['status'], string> = {
  passed: 'Passed', failed: 'Failed', not_assessed: 'Not assessed',
  not_applicable: 'Not applicable', blocked: 'Blocked',
};

function ObjectRef({ id, onSelect }: { id: string; onSelect?: (id: string) => void }) {
  return onSelect ? <button type="button" onClick={() => onSelect(id)}>{id}</button> : <code>{id}</code>;
}

export function ValidationCoverage({ coverage, release_blockers, onSelect }: CoverageProps) {
  return (
    <section className="coveragePanel" aria-label="Validation coverage">
      <h2>Validation coverage</h2>
      {!coverage?.length ? (
        <p>Coverage is not available. Validate the current project to review which checks ran.</p>
      ) : (
        <ul className="coverageChecks">
          {coverage.map(({ key, status, scope, detail, refs, variant }, i) => (
            <li key={JSON.stringify([key, scope, variant, i])}>
              <div className="coverageHeading">
                <strong>{scope || key}</strong>
                <span className="coverageBadge" data-status={status}>{statuses[status]}</span>
              </div>
              {variant && <small>Variant: {variant}</small>}
              <p>{detail}</p>
              {!!refs?.length && <ul className="coverageRefs" aria-label="Affected objects">
                {[...new Set(refs)].map((id) => <li key={id}><ObjectRef id={id} onSelect={onSelect} /></li>)}
              </ul>}
            </li>
          ))}
        </ul>
      )}
      <h3>Release blockers</h3>
      {release_blockers === undefined ? <p>Release readiness has not been evaluated.</p> :
        release_blockers.length === 0 ? <p>No blockers reported.</p> : (
          <ul className="coverageChecks">
            {release_blockers.map((issue, i) => (
              <li key={JSON.stringify([issue.code, issue.id, issue.variant, i])}>
                <strong>{issue.code}</strong>
                <p>{issue.message}</p>
                {issue.variant && <small>Variant: {issue.variant} </small>}
                {issue.id && <ObjectRef id={issue.id} onSelect={onSelect} />}
                {issue.file && <small className="coverageSource">{issue.file}{issue.line != null ? ':' + issue.line : ''}</small>}
                {issue.hint && <p>{issue.hint}</p>}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

type OverviewProps = CoverageProps & {
  rows: readonly Row[];
  project?: string;
  schema?: string;
  variant?: string;
  architectureScope?: Record<string, string>;
  onNavigate?: (view: View) => void;
};

const domains: readonly {
  name: string;
  scopeKey?: string;
  kinds: readonly string[];
  view: View;
}[] = [
  { name: 'Requirements', scopeKey: 'requirements', kinds: ['requirements'], view: 'Requirements' },
  {
    name: 'Functional architecture',
    scopeKey: 'functional_architecture',
    kinds: ['functions', 'functional_chains'],
    view: 'Functions',
  },
  {
    name: 'Software deployment',
    scopeKey: 'software_deployment',
    kinds: ['software_allocations'],
    view: 'Deployment',
  },
  { name: 'ECU architecture', kinds: ['ecus'], view: 'Topology' },
  {
    name: 'Logical networks',
    scopeKey: 'communication_architecture',
    kinds: ['networks'],
    view: 'Network',
  },
  {
    name: 'Physical networks',
    scopeKey: 'physical_network',
    kinds: ['ethernet_links'],
    view: 'Topology',
  },
  {
    name: 'Power architecture',
    scopeKey: 'power_architecture',
    kinds: ['power_domains'],
    view: 'Power',
  },
  {
    name: 'Hardware I/O',
    scopeKey: 'hardware_io',
    kinds: ['hardware_channels', 'io_allocations'],
    view: 'Hardware I/O',
  },
];

const scopeLabels: Record<string, string> = {
  required: 'Required',
  optional: 'Optional',
  not_applicable: 'Out of scope',
};

export function ArchitectureOverview({
  rows,
  project,
  schema,
  variant,
  architectureScope,
  onNavigate,
  ...validation
}: OverviewProps) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
    if (row.kind === 'ecus' && Array.isArray(row.data.hardware_channels)) {
      counts.set('hardware_channels', (counts.get('hardware_channels') ?? 0) + row.data.hardware_channels.length);
    }
  }
  const items = domains.map((domain) => ({
    ...domain,
    applicability: domain.scopeKey ? architectureScope?.[domain.scopeKey] : undefined,
    count: domain.kinds.reduce((total, kind) => total + (counts.get(kind) ?? 0), 0),
  }));
  const next =
    items.find(({ applicability, count }) => applicability === 'required' && !count) ??
    items.slice(0, 3).find(({ applicability, count }) => applicability !== 'not_applicable' && !count) ??
    (items[4]?.count && !items[5]?.count && items[5]?.applicability !== 'not_applicable'
      ? items[5]
      : undefined);
  const blockers = validation.release_blockers?.length;
  return (
    <div className="architectureOverview">
      <header>
        <h1>Architecture Overview</h1>
        <dl>
          <div><dt>Project</dt><dd>{project ?? 'Current project'}</dd></div>
          <div><dt>Schema</dt><dd>{schema ?? 'Unknown'}</dd></div>
          <div><dt>Variant</dt><dd>{variant ?? 'All variants'}</dd></div>
          <div><dt>Release readiness</dt><dd>
            {blockers === undefined ? 'Not assessed' : blockers === 0 ? 'No blockers reported'
              : blockers + (blockers === 1 ? ' blocker' : ' blockers')}
          </dd></div>
        </dl>
      </header>
      <section aria-label="Modeling progress">
        <h2>Modeling progress</h2>
        <ul className="overviewDomains">
          {items.map(({ name, view, count, applicability }) => (
            <li key={name}>
              {onNavigate ? <button type="button" onClick={() => onNavigate(view)}>{name}</button> : <strong>{name}</strong>}
              <span>
                {applicability && scopeLabels[applicability] ? `${scopeLabels[applicability]} · ` : ''}
                {count ? count + (count === 1 ? ' object' : ' objects') : 'No objects'}
              </span>
            </li>
          ))}
        </ul>
        {next && <p>Suggested next step: {onNavigate
          ? <button type="button" onClick={() => onNavigate(next.view)}>Review {next.name.toLowerCase()}</button>
          : 'Review ' + next.name.toLowerCase()}.</p>}
      </section>
      <ValidationCoverage {...validation} />
    </div>
  );
}
