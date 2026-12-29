import { bandwidthUnit, ENTITY_KIND_LABELS, ENTITY_LAYER_LABELS } from "@arction/ui";
import { useEffect, useRef, useState } from "react";
import { formatDesktopError, type BudgetMetric, type DesktopBackend, type DiffReport, type Measurements } from "./ipc";

function formatFieldValue(value: unknown): string {
  return value == null ? "none" : JSON.stringify(value);
}

const metricLabels: Record<BudgetMetric, string> = {
  avg_mbps: "Average (Mbps)", peak_mbps: "Peak (Mbps)", max_bandwidth_mbps: "Limit (Mbps)",
  avg_utilization_pct: "Average (%)", peak_utilization_pct: "Peak (%)",
  power_w: "Power (W)", current_a: "Current (A)", max_power_w: "Limit (W)", max_current_a: "Limit (A)",
  demand: "Demand", capacity: "Capacity", utilization_pct: "Utilization (%)",
  image_mb: "Image (MB)", max_time_min: "Max Time (min)", efficiency: "Efficiency",
  bottleneck_mbps: "Bottleneck (Mbps)", estimated_time_min: "Est. Time (min)",
};

const metricDecimals: Record<BudgetMetric, number> = {
  avg_mbps: 2, peak_mbps: 2, max_bandwidth_mbps: 2,
  avg_utilization_pct: 1, peak_utilization_pct: 1,
  power_w: 2, current_a: 3, max_power_w: 2, max_current_a: 3,
  demand: 2, capacity: 2, utilization_pct: 1,
  image_mb: 2, max_time_min: 2, efficiency: 2,
  bottleneck_mbps: 2, estimated_time_min: 2,
};

const percentageMetrics = new Set<BudgetMetric>([
  "avg_utilization_pct",
  "peak_utilization_pct",
  "utilization_pct",
]);

function formatMetricNumber(field: BudgetMetric, value: number): string {
  const normalized = Math.abs(value) < 1e-9 ? 0 : value;
  const rounded = Number(normalized.toFixed(metricDecimals[field]));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function formatMetricDelta(field: BudgetMetric, delta: number): string {
  const formatted = formatMetricNumber(field, delta);
  const sign = Number(formatted) > 0 ? "+" : "";
  const suffix = percentageMetrics.has(field) ? "pp" : "";
  return ` (${sign}${formatted}${suffix})`;
}

type BudgetDelta =
  | DiffReport["budgets"]["network"][number]
  | DiffReport["budgets"]["power"][number]
  | DiffReport["budgets"]["compute"][number]
  | (NonNullable<DiffReport["budgets"]["reprogramming"]>[number] & { kind: "reprogramming" });

function BudgetChanges({ budgets }: Pick<DiffReport, "budgets">) {
  const changes: BudgetDelta[] = [
    ...budgets.network,
    ...budgets.power,
    ...budgets.compute,
    ...(budgets.reprogramming ?? []).map((item) => ({ ...item, kind: "reprogramming" as const })),
  ];
  return changes.map(budget => {
    const resource = budget.kind === "reprogramming"
      ? budget.node_id
      : "node_id" in budget
        ? [budget.node_id, budget.partition_id, budget.dimension].filter(Boolean).join(" / ")
        : "mode" in budget ? `${budget.id} / ${budget.mode}` : budget.id;
    const values: Partial<Measurements<BudgetMetric>> = budget;
    return (
      <article key={budget.kind + resource}>
        <strong>{resource}</strong> · {budget.kind} · {budget.state_change.replaceAll("_", " ")}
        <div className="arction-impact-metrics">
          {(Object.keys(metricLabels) as BudgetMetric[]).map(field => {
            const before = values[`before_${field}`];
            const after = values[`after_${field}`];
            if (before == null && after == null) return null;
            const delta = values[`delta_${field}`];
            const unit = field.endsWith("_mbps")
              ? bandwidthUnit(
                  values.after_max_bandwidth_mbps ??
                    values.before_max_bandwidth_mbps ??
                    values.after_bottleneck_mbps ??
                    values.before_bottleneck_mbps,
                )
              : null;
            const display = (v: number) => unit ? unit.number(v) : formatMetricNumber(field, v);
            return (
              <span key={field}>
                {metricLabels[field].replace("Mbps", unit?.label ?? "Mbps")}{" "}
                {before == null ? "—" : display(before)} →{" "}
                {after == null ? "—" : display(after)}
                {typeof delta === "number" && (unit ? ` (${delta > 0 ? "+" : ""}${display(delta)})` : formatMetricDelta(field, delta))}
              </span>
            );
          })}
          {budget.kind === "reprogramming" && (budget.before_bottleneck_id || budget.after_bottleneck_id) && (
            <span>
              Bottleneck {budget.before_bottleneck_id ?? "—"} → {budget.after_bottleneck_id ?? "—"}
            </span>
          )}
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
