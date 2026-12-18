import type { HealthSummaryInfo } from '../types/graph';
import type { Issue, Row, View } from './model';
import { Diagnostics, type PreviewFixHandler } from './diagnostics';
import { ethernet } from './networkViews';
import './overview.css';

export type CoverageEntry = {
  key: string;
  status: 'passed' | 'warning' | 'failed' | 'not_assessed' | 'not_applicable' | 'blocked';
  scope: string;
  detail: string;
  refs?: string[];
  variant?: string;
};

type CoverageProps = {
  coverage?: readonly CoverageEntry[];
  release_blockers?: readonly Issue[];
  healthSummary?: HealthSummaryInfo | null;
  onSelect?: (id: string) => void;
  onIssue?: (issue: Issue) => void;
  onPreviewFix?: PreviewFixHandler;
};

const statuses: Record<CoverageEntry['status'], string> = {
  passed: 'Passed',
  warning: 'Warning',
  failed: 'Failed',
  not_assessed: 'Not assessed',
  not_applicable: 'Not applicable',
  blocked: 'Blocked',
};

function ObjectRef({ id, onSelect }: { id: string; onSelect?: (id: string) => void }) {
  return onSelect ? <button type="button" onClick={() => onSelect(id)}>{id}</button> : <code>{id}</code>;
}

export function ValidationCoverage({
  coverage,
  release_blockers,
  onSelect,
  onIssue,
  onPreviewFix,
}: CoverageProps) {
  return (
    <section className="coveragePanel" aria-label="Validation coverage">
      <h2>Validation coverage</h2>
      <h3>Release blockers</h3>
      {release_blockers === undefined ? <p>Release readiness has not been evaluated.</p> :
        release_blockers.length === 0 ? <p>No blockers reported.</p> :
        onIssue ? <Diagnostics items={release_blockers} blockers onIssue={onIssue} onPreviewFix={onPreviewFix} /> : (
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
    </section>
  );
}

type OverviewProps = CoverageProps & {
  rows: readonly Row[];
  errorCount?: number;
  project?: string;
  schema?: string;
  variant?: string;
  architectureScope?: Record<string, string>;
  onNavigate?: (view: View) => void;
  onEditStages?: () => void;
  onMaturityChange?: (stage: string) => void;
};

const MATURITY_STAGES = [
  ['concept', 'Concept'],
  ['architecture', 'Architecture'],
  ['detailed_design', 'Detailed Design'],
  ['safety_review', 'Safety Review'],
  ['production_baseline', 'Production Baseline'],
] as const;

const DIMENSION_ORDER = [
  'model_validity',
  'design_completeness',
  'engineering_rules',
  'safety_review',
  'release_readiness',
] as const;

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
  errorCount: errors,
  project,
  schema,
  variant,
  architectureScope,
  onNavigate,
  onEditStages,
  onMaturityChange,
  healthSummary,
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
  const checks = validation.coverage?.filter((row) => row.key === 'physical_network');
  // One source network can have a separate release blocker in every variant.
  const unassessed = new Set(checks?.flatMap((row) =>
    row.status === 'not_assessed' && row.refs?.[0] ? [row.refs[0]] : [],
  )).size;
  const hasEthernet = rows.some((row) => row.kind === 'networks' && row.data.bus_type === ethernet);
  return (
    <div className="architectureOverview">
      <header>
        <h1>Architecture Overview</h1>
        <dl className="overviewIdentity">
          <div><dt>Project</dt><dd>{project ?? 'Current project'}</dd></div>
          <div><dt>Schema</dt><dd>{schema ?? 'Unknown'}</dd></div>
          <div><dt>Variant</dt><dd>{variant || 'All variants'}</dd></div>
        </dl>
        <dl className="overviewMetrics" aria-label="Validation summary">
          {errors !== undefined && <div>
            <dt>Rule errors</dt><dd data-alert={errors > 0}>{errors}</dd>
          </div>}
          <div>
            <dt>Unassessed networks</dt>
            <dd data-alert={unassessed > 0}>{checks?.length ? unassessed : 'Unavailable'}</dd>
          </div>
          <div><dt>Release readiness</dt><dd data-alert={!!blockers}>
            {blockers === undefined ? 'Not assessed' : blockers === 0 ? 'No blockers reported'
              : blockers + (blockers === 1 ? ' blocker' : ' blockers')}
          </dd></div>
        </dl>
        {hasEthernet && onEditStages && (
          <div className="stageAction">
            <p>{unassessed > 0
              ? 'Set Ethernet networks to Physical to check reachability across their variants.'
              : 'Review Ethernet modeling stages across variants.'}</p>
            <button type="button" onClick={onEditStages}>Edit network stages</button>
          </div>
        )}
      </header>
      {healthSummary && (
        <section className="healthSummaryPanel" aria-label="Five-dimension architecture health">
          <div className="healthHeader inline">
            <h2>Five-Dimension Health</h2>
            <span className="healthMetaBadge">
              Stage: <strong>{healthSummary.maturity_stage}</strong> · Policy v
              {healthSummary.policy_version} · Analyzed rev v{healthSummary.analyzed_revision}
            </span>
            <span />
            {onMaturityChange && (
              <label className="maturitySelector inline">
                Maturity gate
                <select
                  aria-label="Maturity stage release policy"
                  value={healthSummary.maturity_stage}
                  onChange={(e) => onMaturityChange(e.target.value)}
                >
                  {MATURITY_STAGES.map(([value, lbl]) => (
                    <option key={value} value={value}>
                      {lbl}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="healthGrid">
            {DIMENSION_ORDER.map((dimKey) => {
              const dim = healthSummary.dimensions[dimKey];
              if (!dim) return null;
              const directReq = dim.metrics?.direct_requirement_links as
                | { display?: string; affected_ids?: string[] }
                | undefined;
              const e2eReq = dim.metrics?.full_e2e_requirement_trace as
                | { display?: string; affected_ids?: string[] }
                | undefined;
              const compDep = dim.metrics?.component_deployment as
                | { display?: string; affected_ids?: string[] }
                | undefined;
              const sigBind = dim.metrics?.signal_binding as
                | { display?: string; affected_ids?: string[] }
                | undefined;
              return (
                <article
                  key={dim.key}
                  className="healthCard"
                  data-status={dim.status}
                  aria-label={dim.label}
                >
                  <div className="coverageHeading">
                    <strong>{dim.label}</strong>
                    <span className="coverageBadge" data-status={dim.status}>
                      {statuses[dim.status] ?? dim.status}
                    </span>
                  </div>
                  <div className="healthValue">{dim.display}</div>
                  <p className="healthDetail">{dim.detail}</p>
                  {dim.key === 'design_completeness' && directReq && e2eReq && (
                    <dl className="healthSubMetrics">
                      <div>
                        <dt>Direct req links</dt>
                        <dd>{directReq.display ?? 'N/A'}</dd>
                      </div>
                      <div>
                        <dt>Full E2E trace</dt>
                        <dd>{e2eReq.display ?? 'N/A'}</dd>
                      </div>
                      {compDep && (
                        <div>
                          <dt>Component deployment</dt>
                          <dd>{compDep.display ?? 'N/A'}</dd>
                        </div>
                      )}
                      {sigBind && (
                        <div>
                          <dt>Signal binding</dt>
                          <dd>{sigBind.display ?? 'N/A'}</dd>
                        </div>
                      )}
                    </dl>
                  )}
                  {(dim.not_assessed > 0 || dim.waived > 0) && (
                    <small className="healthFootMeta">
                      {dim.not_assessed > 0 ? `Not assessed: ${dim.not_assessed}` : ''}
                      {dim.not_assessed > 0 && dim.waived > 0 ? ' · ' : ''}
                      {dim.waived > 0 ? `Waived: ${dim.waived}` : ''}
                    </small>
                  )}
                  {dim.affected_ids.length > 0 && (
                    <ul className="coverageRefs" aria-label={`${dim.label} gaps`}>
                      {dim.affected_ids.slice(0, 8).map((id) => (
                        <li key={id}>
                          <ObjectRef id={id} onSelect={validation.onSelect} />
                        </li>
                      ))}
                      {dim.affected_ids.length > 8 && (
                        <li>
                          <small>+{dim.affected_ids.length - 8} more</small>
                        </li>
                      )}
                    </ul>
                  )}
                </article>
              );
            })}
          </div>
          {(healthSummary.active_waivers.length > 0 || healthSummary.waiver_diagnostics.length > 0) && (
            <div className="waiverSummary">
              {healthSummary.active_waivers.length > 0 && (
                <p>
                  <strong>Active waivers ({healthSummary.active_waivers.length}):</strong>{' '}
                  {healthSummary.active_waivers
                    .map(
                      (w) =>
                        `${String(w.id ?? '')} (${String(w.rule_id ?? '')}, approver: ${String(w.approver ?? '')}, expires: ${String(w.expires_at ?? '')})`,
                    )
                    .join('; ')}
                </p>
              )}
              {healthSummary.waiver_diagnostics.length > 0 && (
                <p className="warning">
                  {healthSummary.waiver_diagnostics.length} invalid/expired/unapproved waiver(s) do
                  not unblock release.
                </p>
              )}
            </div>
          )}
        </section>
      )}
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
