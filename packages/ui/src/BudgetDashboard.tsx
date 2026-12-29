import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import {
  bandwidthRow,
  formatBandwidthLimit,
  formatPct,
  resolvePowerModes,
  statusBadgeClass,
} from "./format";
import {
  getProblemStatus,
  getNonModePowerProblemStatus,
  worstStatus,
} from "./traceability";
import {
  supportsV2Packing,
  type BandwidthUtilization,
  type CheckStatus,
  type PagesModelBundle,
  type PowerModeUtilization,
  type Problem,
  type ReprogrammingNodeBudget,
} from "./types";

export interface BudgetDashboardProps {
  model: PagesModelBundle;
  view?: import("./index").ArctionViewId;
  onLocate?: (id: string, view?: import("./index").ArctionViewId) => void;
  renderProblemAction?: (problem: Problem) => ReactNode;
  renderReprogrammingAction?: () => ReactNode;
  powerMode?: string;
  onPowerModeChange?: (mode: string) => void;
  problemsScrollRequest?: number;
  visible?: boolean;
}

interface Row {
  id: string;
  status: CheckStatus;
  usage?: number | null;
  title?: string;
  metric: string;
  sub?: boolean;
  children?: Row[];
}

function formatPowerMetric(modeUtil: PowerModeUtilization): string {
  const powerPart =
    modeUtil.max_power_w !== null
      ? `${modeUtil.power_w.toFixed(2)} W / ${modeUtil.max_power_w.toFixed(1)} W`
      : `${modeUtil.power_w.toFixed(2)} W`;
  const currentPart =
    modeUtil.current_a !== null
      ? modeUtil.max_current_a !== null
        ? ` · ${modeUtil.current_a.toFixed(3)} A / ${modeUtil.max_current_a.toFixed(3)} A`
        : ` · ${modeUtil.current_a.toFixed(3)} A`
      : modeUtil.max_current_a !== null
        ? ` · max ${modeUtil.max_current_a.toFixed(3)} A`
        : "";
  return `${powerPart}${currentPart} (${formatPct(modeUtil.utilization_pct)})`;
}

function formatReprogrammingMetric(item: ReprogrammingNodeBudget): string {
  const timePart =
    item.estimated_time_min != null
      ? `${item.estimated_time_min.toFixed(2)} / ${item.max_time_min.toFixed(2)} min (${formatPct(item.utilization_pct)})`
      : `n/a / ${item.max_time_min.toFixed(2)} min`;
  const marginPart =
    item.margin_min != null
      ? ` · margin ${item.margin_min >= 0 ? "+" : ""}${item.margin_min.toFixed(2)} min`
      : "";
  const bnPart = item.bottleneck_id
    ? ` · via ${item.bottleneck_id}${
        item.bottleneck_mbps != null ? ` @ ${formatBandwidthLimit(item.bottleneck_mbps)}` : ""
      }`
    : "";
  return `${timePart}${marginPart}${bnPart}`;
}

export function BudgetDashboard({
  model, view = "communication", onLocate, renderProblemAction,
  renderReprogrammingAction,
  powerMode,
  onPowerModeChange,
  problemsScrollRequest = 0,
  visible = true,
}: BudgetDashboardProps) {
  const problemsRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledSeqRef = useRef(0);
  const powerModes = resolvePowerModes(model);
  const defaultMode = powerModes.includes("normal")
    ? "normal"
    : (powerModes[0] ?? "normal");
  const [internalPowerMode, setInternalPowerMode] = useState<string>(defaultMode);

  useEffect(() => {
    if (problemsScrollRequest === 0) {
      lastScrolledSeqRef.current = 0;
      return;
    }
    if (
      visible &&
      problemsScrollRequest > 0 &&
      problemsScrollRequest !== lastScrolledSeqRef.current
    ) {
      lastScrolledSeqRef.current = problemsScrollRequest;
      problemsRef.current?.scrollIntoView?.({
        behavior: "smooth",
        block: "start",
      });
    }
  }, [visible, problemsScrollRequest]);
  const candidateMode = powerMode ?? internalPowerMode;
  const activeMode = powerModes.includes(candidateMode)
    ? candidateMode
    : defaultMode;

  const handlePowerModeChange = (nextMode: string) => {
    if (onPowerModeChange) {
      onPowerModeChange(nextMode);
    } else {
      setInternalPowerMode(nextMode);
    }
  };

  const [sort, setSort] = useState("severity");
  const rank = {error: 0, warning: 1, ok: 2};
  const compare = (a: Row, b: Row) => (sort === "id" ? 0 :
    rank[a.status] - rank[b.status] || (b.usage ?? -1) - (a.usage ?? -1)) || a.id.localeCompare(b.id);
  const status = (item: {id:string; status:CheckStatus}) =>
    worstStatus(item.status, getProblemStatus(model, item.id));
  const bandwidth = (item: BandwidthUtilization): Row => ({
    id: item.id, status: status(item), usage: item.peak_utilization_pct,
    metric: `${bandwidthRow(item.peak_mbps, item.max_bandwidth_mbps)} (${formatPct(item.peak_utilization_pct)})`,
  });
  const {network, power, compute, reprogramming} = model.budgets;
  const reprogrammingNodes = reprogramming ? Object.values(reprogramming.nodes) : [];
  const showReprogramming =
    supportsV2Packing(model.schema_version) &&
    Boolean(reprogramming) &&
    (reprogrammingNodes.length > 0 || model.model.nodes.some((n) => Boolean(n.diagnostics)));
  const reprogrammingRows: Row[] = reprogrammingNodes.map((entry) => ({
    id: entry.node_id,
    status: worstStatus(entry.status, getProblemStatus(model, entry.node_id)),
    usage: entry.utilization_pct,
    metric: formatReprogrammingMetric(entry),
  }));
  const taps = new Set(model.model.links.filter(l => l.network && !l.to_node).map(l => l.id));
  const access: Row[] = [];
  const backbone = Object.values(network.networks).map(bandwidth);
  for (const link of Object.values(network.links)) {
    (taps.has(link.id) ? access : backbone).push({...bandwidth(link), sub:true});
  }
  const supplies: Row[] = [...Object.values(power.rails), ...Object.values(power.channels)].map(item => {
    const mode = item.modes[activeMode];
    return {id:item.id, usage: mode?.utilization_pct, sub: !(item.id in power.rails),
      title: item.id in power.rails ? `${item.id} (${power.rails[item.id].voltage_v.toFixed(0)}V)` : item.id,
      status: worstStatus(getNonModePowerProblemStatus(model,item.id), mode?.status ?? item.status),
      metric: mode ? formatPowerMetric(mode) : "n/a"};
  });
  const processors: Row[] = Object.values(compute.nodes).map(node => ({
    id:node.id, status:status(node), usage:node.max_utilization_pct, metric:"Peak: " + formatPct(node.max_utilization_pct),
    children:Object.values(node.partitions).map(part => ({
      id:part.id, status:status(part), usage:part.max_utilization_pct, metric:formatPct(part.max_utilization_pct)
    })),
  }));
  function list(rows: Row[], target: "communication" | "power" | "allocation", nested = false): React.ReactNode {
    return <ul className={nested ? "arction-partition-list" : "arction-budget-list"}>
      {rows.sort(compare).map(row => <li key={row.id} data-entity-id={row.id} data-status={row.status}
        className={nested ? "arction-partition-item" : "arction-budget-row" + (row.sub ? " arction-budget-row--sub" : "")}>
        <button type="button" className="arction-locate" onClick={() => onLocate?.(row.id, target)}>
          <span className="arction-budget-row__title">
            <span className="arction-mono">{row.title ?? row.id}</span>
            <span className={statusBadgeClass(row.status)}>{row.status}</span>
          </span>
          <span className="arction-budget-row__metric arction-mono">{row.metric}</span>
        </button>
        {!!row.children?.length && list(row.children, target, true)}
      </li>)}
    </ul>;
  }
  const sections = {
    network: <details key="network" open={view === "communication" || view === "logical" || view === "matrix"}
      className="arction-budget-section" data-testid="budget-network-section">
      <summary>Network Budget</summary>
      <small>Warn &gt; {network.warning_pct}% · Error &gt; {network.error_pct}%</small>
      <details open><summary>Shared Buses &amp; Backbone ({backbone.length})</summary>{list(backbone, "communication")}</details>
      <details><summary>Bus Access Links ({access.length}){" "}
        {(["error","warning"] as const).map(s => <span key={s} className={statusBadgeClass(s)}>
          {access.filter(row => row.status === s).length} {s}
        </span>)}
      </summary>{list(access,"communication")}</details>
    </details>,
    power: <details key="power" open={view === "power"} className="arction-budget-section" data-testid="budget-power-section">
      <summary>Power Budget</summary>
      <label className="arction-inline-label">Power Mode
        <select aria-label="Power Mode" value={activeMode} onChange={e => handlePowerModeChange(e.target.value)}>
          {powerModes.map(mode => <option key={mode}>{mode}</option>)}
        </select>
      </label>
      {list(supplies, "power")}
    </details>,
    compute: <details key="compute" open={view === "allocation" || view === "logical"}
      className="arction-budget-section" data-testid="budget-compute-section">
      <summary>Compute Budget</summary>
      <small>Warn &gt; {compute.warning_pct}% · Error &gt; {compute.error_pct}%</small>
      {list(processors, "allocation")}
    </details>,
    reprogramming: showReprogramming && reprogramming ? (
      <details
        key="reprogramming"
        open={view === "communication" || view === "matrix"}
        className="arction-budget-section"
        data-testid="budget-reprogramming-section"
      >
        <summary>Reprogramming Budget</summary>
        <div className="arction-reprog-meta">
          <small>
            Eff {reprogramming.efficiency} · Warn &gt; {reprogramming.warning_pct}% · Error &gt;{" "}
            {reprogramming.error_pct}%
          </small>
          {renderReprogrammingAction?.()}
        </div>
        {reprogrammingRows.length === 0 ? (
          <p className="arction-muted">No Nodes declare diagnostics.reprogramming yet.</p>
        ) : (
          list(reprogrammingRows, "communication")
        )}
      </details>
    ) : null,
  };
  const {
    network: netSection,
    power: powerSection,
    compute: computeSection,
    reprogramming: reprogSection,
  } = sections;

  return (
    <section
      className="arction-dashboard"
      data-testid="budget-dashboard"
      aria-label="Budget Summary Dashboard"
    >
      <div className="arction-dashboard__header">
        <h2>Budget Summary</h2>
        <div className="arction-summary-pills">
          <span
            className={statusBadgeClass(model.status)}
            data-testid="summary-status"
          >
            {model.status.toUpperCase()}
          </span>
          <span className="arction-counter arction-counter--error">
            Errors:{" "}
            <strong data-testid="summary-error-count">{model.summary.errors}</strong>
          </span>
          <span className="arction-counter arction-counter--warning">
            Warnings:{" "}
            <strong data-testid="summary-warning-count">{model.summary.warnings}</strong>
          </span>
        </div>
      </div>

      <div
        ref={problemsRef}
        className="arction-budget-section"
        data-testid="problems-section"
      >
        <h3>Problems ({model.problems.length})</h3>
        {model.problems.length === 0 ? (
          <p className="arction-muted">No validation errors or warnings.</p>
        ) : (
          <ul className="arction-problems-list">
            {model.problems.map((problem, idx) => (
              <li
                key={`${problem.code}-${problem.entity_id ?? ""}-${idx}`}
                className={`arction-problem arction-problem--${problem.severity}`}
              >
                <button type="button" className="arction-locate" disabled={!problem.entity_id}
                  onClick={() => problem.entity_id && onLocate?.(problem.entity_id)}>
                <span className="arction-problem__head">
                  <span
                    className={statusBadgeClass(
                      problem.severity === "error" ? "error" : "warning",
                    )}
                  >
                    {problem.severity}
                  </span>
                  <span className="arction-mono">{problem.code}</span>
                  {problem.entity_id && (
                    <span className="arction-mono arction-muted">
                      [{problem.entity_id}]
                    </span>
                  )}
                </span>
                <span className="arction-problem__msg">{problem.message}</span>
                </button>
                {renderProblemAction && (
                  <div className="arction-problem__actions">
                    {renderProblemAction(problem)}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div key={view} className="arction-budget-scroll">
        <label className="arction-inline-label">Sort budgets
          <select value={sort} onChange={e => setSort(e.target.value)}>
            <option value="severity">Severity and usage</option>
            <option value="id">ID</option>
          </select>
        </label>
        {view === "power" ? [powerSection, netSection, reprogSection, computeSection] :
          view === "allocation" ? [computeSection, netSection, reprogSection, powerSection] :
          [netSection, reprogSection, computeSection, powerSection]}
      </div>
    </section>
  );
}
