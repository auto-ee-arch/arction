import type { Issue } from './model';
import './diagnostics.css';

export function inScope<T extends { variant?: string }>(
  items: readonly T[], variants?: readonly string[],
): T[] {
  return items.filter(item => !item.variant || !variants || variants.includes(item.variant));
}

type Group = { issue: Issue; variants: Set<string> };

function groupDiagnostics(items: readonly Issue[]) {
  const groups = new Map<string, Group>();
  for (const issue of items) {
    // Merge only equal findings from different variants. Keep global diagnostics separate.
    const key = JSON.stringify([
      issue.code, issue.id, issue.severity, issue.message, issue.file, issue.line,
      issue.field, issue.hint, issue.allocations, !!issue.variant,
    ]);
    const group = groups.get(key) ?? { issue, variants: new Set<string>() };
    if (issue.variant) group.variants.add(issue.variant);
    groups.set(key, group);
  }
  return groups;
}

export type NavigateIssue = (issue: Issue) => void;

export function Diagnostics({ items, blockers, onIssue }: {
  items: readonly Issue[];
  blockers?: boolean;
  onIssue: NavigateIssue;
}) {
  if (!items.length) return null;
  return (
    <ul className="diagnosticList" aria-label={blockers ? 'Release blockers' : 'Design findings'}>
      {[...groupDiagnostics(items)].map(([key, { issue, variants }]) => {
        const source = [issue.file, issue.line].filter(Boolean).join(':');
        const target = [issue.id, source].filter(Boolean).join(' · ');
        const summary = (
          <>
            <span className="diagnosticMeta">
              <strong className={issue.severity === 'ERROR' ? 'warning' : ''}>
                {blockers ? 'Release blocked' : issue.severity} · {issue.code}
              </strong>
              <span>{variants.size ? [...variants].join(', ') : 'Project-wide'}</span>
            </span>
            <span>{issue.message}</span>
            {issue.hint && <span className="diagnosticHint">{issue.hint}</span>}
            {target && <span className="diagnosticTarget">{target}</span>}
          </>
        );
        return (
          <li key={key}>
            {target ? <button type="button" className="diagnosticSource"
              onClick={() => onIssue(issue)}>{summary}</button> : summary}
            {issue.allocations?.map(id => (
              <button key={id} type="button" onClick={() => onIssue({ ...issue, id, field: 'channel' })}>
                I/O allocation · {id}
              </button>
            ))}
          </li>
        );
      })}
    </ul>
  );
}
