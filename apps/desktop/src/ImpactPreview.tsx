import {
  ENTITY_KIND_LABELS,
  ENTITY_LAYER_LABELS,
  flattenBudgetDeltas,
  formatBudgetMetrics,
  formatBudgetResource,
  formatFieldValue,
} from "@arction/ui";
import { useEffect, useRef, useState } from "react";
import { formatDesktopError, type DesktopBackend, type DiffReport } from "./ipc";

function BudgetChanges({ budgets }: Pick<DiffReport, "budgets">) {
  const changes = flattenBudgetDeltas(budgets);
  return changes.map(budget => {
    const resource = formatBudgetResource(budget);
    const metrics = formatBudgetMetrics(budget);
    return (
      <article key={budget.section + budget.kind + resource}>
        <strong>{resource}</strong> · {budget.kind} · {budget.state_change.replaceAll("_", " ")}
        <div className="arction-impact-metrics">
          {metrics.map(metric => (
            <span key={metric.key}>
              {metric.label} {metric.value}
            </span>
          ))}
        </div>
        {budget.section === "Network Budget" && budget.added_interfaces && budget.added_interfaces.length > 0 &&
          <div>Added interfaces · {budget.added_interfaces.join(", ")}</div>}
        {budget.section === "Network Budget" && budget.removed_interfaces && budget.removed_interfaces.length > 0 &&
          <div>Removed interfaces · {budget.removed_interfaces.join(", ")}</div>}
      </article>
    );
  });
}

function Report({ report }: { report: DiffReport }) {
  const { summary, entities, direct_changes, impacted_teams } = report;
  return (
    <>
      <div className="arction-impact-summary">
        <strong>
          <code>{report.base}</code>
          {report.full_ref && report.full_ref !== report.base && <> · <code>{report.full_ref}</code></>}
          {" "}({report.base_status}) → Working tree ({report.head_status})
        </strong>
        {report.base_status !== report.head_status && (
          <strong className="arction-impact-change" data-change={report.head_status}>
            Validation changed · {report.base_status} → {report.head_status}
          </strong>
        )}
        <span>{summary.added} added · {summary.modified} modified · {summary.removed} removed</span>
        <span>{summary.budget_changes} budget changes</span>
      </div>
      {entities.length === 0 && !summary.budget_changes && <p>No entity or budget changes.</p>}
      {entities.length > 0 && <h3>Entity changes</h3>}
      {entities.map(entity => (
        <article key={entity.kind + entity.id}>
          <span className="arction-impact-change" data-change={entity.change}>{entity.change}</span>
          <strong>{entity.name ?? entity.id}</strong> · {ENTITY_LAYER_LABELS[entity.layer] ?? entity.layer} / {ENTITY_KIND_LABELS[entity.kind] ?? entity.kind} · {entity.id}
          <div className="arction-muted">
            {entity.base_file === entity.head_file ? entity.base_file :
              `${entity.base_file ?? "—"} → ${entity.head_file ?? "—"}`}
            {" · Owner "}{entity.base_owner ?? "—"} → {entity.head_owner ?? "—"}
          </div>
          {entity.field_changes?.map(change => (
            <div className="arction-impact-field" key={change.field}>
              <code>{change.field}</code>
              <code>{formatFieldValue(change.before)} → {formatFieldValue(change.after)}</code>
            </div>
          ))}
        </article>
      ))}
      {summary.budget_changes > 0 && (
        <>
          <h3>Budget deltas</h3>
          <p>
            Introduced {summary.introduced_errors} errors and {summary.introduced_warnings} warnings ·
            Resolved {summary.resolved_errors} errors and {summary.resolved_warnings} warnings
          </p>
          <BudgetChanges budgets={report.budgets} />
        </>
      )}
      <h3>Direct Changes</h3>
      {!direct_changes.length && <p>No direct team changes.</p>}
      {direct_changes.map(team => (
        <article key={team.team_id}>
          <strong>{team.team_name}</strong> · {team.team_id} {team.github_team}
          {team.changes.map(change => (
            <div key={change.kind + change.id}>{change.change} {ENTITY_KIND_LABELS[change.kind] ?? change.kind} · {change.id}</div>
          ))}
        </article>
      ))}
      <h3>Impacted Teams</h3>
      {!impacted_teams.length && <p>No indirect team impacts.</p>}
      {impacted_teams.map(team => (
        <article key={team.team_id}>
          <strong>{team.team_name}</strong> · {team.team_id} {team.github_team}
          {team.reasons.map((reason, i) => (
            <div className="arction-impact-reason" key={i}>
              <div>{reason.reason}</div>
              <small>{reason.category} · {reason.via_entity_id} → {reason.affected_entity_id}</small>
            </div>
          ))}
        </article>
      ))}
    </>
  );
}

interface PreviewProps {
  backend: DesktopBackend;
  refreshRevision: number;
  onClose(): void;
}

export function ImpactPreview({ backend, refreshRevision, onClose }: PreviewProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [base, setBase] = useState("HEAD");
  const [activeBase, setActiveBase] = useState("HEAD");
  const [manualRefreshCount, setManualRefreshCount] = useState(0);
  const [availableRefs, setAvailableRefs] = useState<string[]>(["HEAD"]);
  const [report, setReport] = useState<DiffReport | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    let current = true;
    void backend.listGitRefs().then(
      refs => {
        if (current && refs.length > 0) {
          setAvailableRefs(refs);
        }
      },
      () => {
        if (current) {
          setAvailableRefs(["HEAD"]);
        }
      },
    );
    return () => { current = false; };
  }, [backend, refreshRevision]);

  useEffect(() => {
    let current = true;
    setReport(null);
    setError("");
    void backend.previewImpact(activeBase).then(
      result => { if (current) setReport(result); },
      err => { if (current) setError(formatDesktopError(err).message); },
    );
    return () => { current = false; };
  }, [backend, activeBase, manualRefreshCount, refreshRevision]);

  const trimmedBase = base.trim();
  const isKnownRef = availableRefs.includes(trimmedBase);

  return (
    <dialog className="arction-impact-preview" ref={dialog} aria-labelledby="impact-title" onCancel={onClose}>
      <header>
        <h2 id="impact-title">Local Impact Preview</h2>
        <button className="arction-desktop-btn arction-desktop-btn--secondary" onClick={onClose}>
          Close
        </button>
      </header>
      <form className="arction-desktop-path-form arction-impact-controls" onSubmit={event => {
        event.preventDefault();
        if (!trimmedBase) return;
        setActiveBase(trimmedBase);
        setManualRefreshCount(count => count + 1);
      }}>
        <label htmlFor="impact-branch">Branch</label>
        <select
          id="impact-branch"
          aria-label="Choose Git branch"
          className="arction-impact-select"
          value={isKnownRef ? trimmedBase : ""}
          onChange={event => {
            const selected = event.target.value;
            if (!selected) return;
            setBase(selected);
            setActiveBase(selected);
            setManualRefreshCount(count => count + 1);
          }}
        >
          {!isKnownRef && <option value="" disabled>Custom ref</option>}
          {availableRefs.map(ref => (
            <option key={ref} value={ref}>{ref}</option>
          ))}
        </select>
        <label htmlFor="impact-base">Git base ref</label>
        <input
          id="impact-base"
          list="impact-base-refs"
          placeholder="HEAD, main, origin/main"
          value={base}
          onChange={event => setBase(event.target.value)}
        />
        <datalist id="impact-base-refs">
          {availableRefs.map(ref => (
            <option key={ref} value={ref} />
          ))}
        </datalist>
        <button className="arction-desktop-btn" disabled={!trimmedBase}>
          {activeBase === trimmedBase ? "Refresh" : "Compare"}
        </button>
      </form>
      <p>Compares files saved on disk with a local Git ref. Remote-tracking refs use the last fetched version.</p>
      <section aria-live="polite">
        {error ? <div role="alert" className="arction-desktop-error-box">{error}</div>
          : report ? <Report report={report} /> : <p>Comparing with {activeBase}…</p>}
      </section>
    </dialog>
  );
}
