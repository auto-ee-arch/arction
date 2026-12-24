import { useEffect, useRef, useState } from "react";
import { formatDesktopError, type BudgetMetric, type DesktopBackend, type DiffReport, type Measurements } from "./ipc";

const metricLabels: Record<BudgetMetric, string> = {
  avg_mbps: "Average (Mbps)", peak_mbps: "Peak (Mbps)", max_bandwidth_mbps: "Limit (Mbps)",
  avg_utilization_pct: "Average (%)", peak_utilization_pct: "Peak (%)",
  power_w: "Power (W)", current_a: "Current (A)", max_power_w: "Limit (W)", max_current_a: "Limit (A)",
  demand: "Demand", capacity: "Capacity", utilization_pct: "Utilization (%)",
};

type BudgetDelta = DiffReport["budgets"][keyof DiffReport["budgets"]][number];

function BudgetChanges({ budgets }: Pick<DiffReport, "budgets">) {
  const changes: BudgetDelta[] = [...budgets.network, ...budgets.power, ...budgets.compute];
  return changes.map(budget => {
    const resource = "node_id" in budget
      ? [budget.node_id, budget.partition_id, budget.dimension].filter(Boolean).join(" / ")
      : "mode" in budget ? `${budget.id} / ${budget.mode}` : budget.id;
    const values: Partial<Measurements<BudgetMetric>> = budget;
    return (
      <article key={budget.kind + resource}>
        <strong>{resource}</strong> · {budget.kind} · {budget.state_change.replaceAll("_", " ")}
        <div className="impact-metrics">
          {(Object.keys(metricLabels) as BudgetMetric[]).map(field => {
            const before = values[`before_${field}`];
            const after = values[`after_${field}`];
            if (before == null && after == null) return null;
            const delta = values[`delta_${field}`];
            return (
              <span key={field}>
                {metricLabels[field]} {before ?? "—"} → {after ?? "—"}
                {typeof delta === "number" && ` (${delta > 0 ? "+" : ""}${delta})`}
              </span>
            );
          })}
          <span>Status {budget.before_status ?? "—"} → {budget.after_status ?? "—"}</span>
        </div>
        {"added_interfaces" in budget && budget.added_interfaces &&
          <div>Added interfaces · {budget.added_interfaces.join(", ")}</div>}
        {"removed_interfaces" in budget && budget.removed_interfaces &&
          <div>Removed interfaces · {budget.removed_interfaces.join(", ")}</div>}
      </article>
    );
  });
}

function Report({ report }: { report: DiffReport }) {
  const { summary, entities, direct_changes, impacted_teams } = report;
  return (
    <>
      <div className="impact-summary">
        <strong>
          <code>{report.base}</code>
          {report.full_ref && report.full_ref !== report.base && <> · <code>{report.full_ref}</code></>}
          {" "}({report.base_status}) → Working tree ({report.head_status})
        </strong>
        {report.base_status !== report.head_status && (
          <strong className="impact-change" data-change={report.head_status}>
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
          <span className="impact-change" data-change={entity.change}>{entity.change}</span>
          <strong>{entity.name ?? entity.id}</strong> · {entity.layer} / {entity.kind} · {entity.id}
          <div className="arction-muted">
            {entity.base_file === entity.head_file ? entity.base_file :
              `${entity.base_file ?? "—"} → ${entity.head_file ?? "—"}`}
            {" · Owner "}{entity.base_owner ?? "—"} → {entity.head_owner ?? "—"}
          </div>
          {entity.field_changes?.map(change => (
            <div className="impact-field" key={change.field}>
              <code>{change.field}</code>
              <code>{JSON.stringify(change.before)} → {JSON.stringify(change.after)}</code>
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
            <div key={change.kind + change.id}>{change.change} {change.kind} · {change.id}</div>
          ))}
        </article>
      ))}
      <h3>Impacted Teams</h3>
      {!impacted_teams.length && <p>No indirect team impacts.</p>}
      {impacted_teams.map(team => (
        <article key={team.team_id}>
          <strong>{team.team_name}</strong> · {team.team_id} {team.github_team}
          {team.reasons.map((reason, i) => (
            <div className="impact-reason" key={i}>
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
  revision: object;
  onClose(): void;
}

export function ImpactPreview({ backend, revision, onClose }: PreviewProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [base, setBase] = useState("HEAD");
  const [query, setQuery] = useState({ base });
  const [report, setReport] = useState<DiffReport | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    let current = true;
    setReport(null);
    setError("");
    void backend.previewImpact(query.base).then(
      result => { if (current) setReport(result); },
      err => { if (current) setError(formatDesktopError(err).message); },
    );
    return () => { current = false; };
  }, [backend, query, revision]);

  return (
    <dialog className="impact-preview" ref={dialog} aria-labelledby="impact-title" onCancel={onClose}>
      <header>
        <h2 id="impact-title">Local Impact Preview</h2>
        <button className="arction-desktop-btn arction-desktop-btn--secondary" onClick={onClose}>
          Close
        </button>
      </header>
      <form className="arction-desktop-path-form" onSubmit={event => {
        event.preventDefault();
        setQuery({ base: base.trim() });
      }}>
        <label htmlFor="impact-base">Git base ref</label>
        <input id="impact-base" placeholder="HEAD, main, origin/main" value={base}
          onChange={event => setBase(event.target.value)} />
        <button className="arction-desktop-btn" disabled={!base.trim()}>
          {query.base === base.trim() ? "Refresh" : "Compare"}
        </button>
      </form>
      <p>Compares files saved on disk with a local Git ref. Remote-tracking refs use the last fetched version.</p>
      <section aria-live="polite">
        {error ? <div role="alert" className="arction-desktop-error-box">{error}</div>
          : report ? <Report report={report} /> : <p>Comparing with {query.base}…</p>}
      </section>
    </dialog>
  );
}
