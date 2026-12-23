import { useState } from "react";
import type { CheckStatus, PagesModelBundle } from "./types";

export interface BudgetDashboardProps {
  model: PagesModelBundle;
}

function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "n/a";
  }
  return `${value.toFixed(1)}%`;
}

function statusBadgeClass(status: CheckStatus): string {
  switch (status) {
    case "error":
      return "arction-badge arction-badge--error";
    case "warning":
      return "arction-badge arction-badge--warning";
    case "ok":
      return "arction-badge arction-badge--ok";
  }
}

export function BudgetDashboard({ model }: BudgetDashboardProps) {
  const powerModes =
    model.budgets.power.power_modes.length > 0
      ? model.budgets.power.power_modes
      : model.power_modes;
  const defaultMode = powerModes.includes("normal")
    ? "normal"
    : (powerModes[0] ?? "normal");
  const [selectedPowerMode, setSelectedPowerMode] = useState<string>(defaultMode);
  const activeMode = powerModes.includes(selectedPowerMode)
    ? selectedPowerMode
    : defaultMode;

  const networkItems = Object.values(model.budgets.network.networks);
  const linkItems = Object.values(model.budgets.network.links);
  const railItems = Object.values(model.budgets.power.rails);
  const channelItems = Object.values(model.budgets.power.channels);
  const computeNodes = Object.values(model.budgets.compute.nodes).filter(
    (node) =>
      Object.keys(node.dimensions).length > 0 ||
      Object.keys(node.partitions).length > 0,
  );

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

      <div className="arction-budget-section" data-testid="budget-network-section">
        <h3>
          Network Budget{" "}
          <span className="arction-muted">
            (warn &gt; {model.budgets.network.warning_pct.toFixed(0)}%, err &gt;{" "}
            {model.budgets.network.error_pct.toFixed(0)}%)
          </span>
        </h3>
        <ul className="arction-budget-list">
          {networkItems.map((net) => (
            <li
              key={net.id}
              className="arction-budget-row"
              data-entity-id={net.id}
              data-status={net.status}
            >
              <div className="arction-budget-row__title">
                <span className="arction-mono">{net.id}</span>
                <span className={statusBadgeClass(net.status)}>{net.status}</span>
              </div>
              <div className="arction-budget-row__metric arction-mono">
                {net.peak_mbps.toFixed(2)} /{" "}
                {net.max_bandwidth_mbps !== null
                  ? `${net.max_bandwidth_mbps.toFixed(1)} Mbps`
                  : "unbounded"}{" "}
                ({formatPct(net.peak_utilization_pct)})
              </div>
            </li>
          ))}
          {linkItems
            .filter((l) => l.status !== "ok" || l.peak_utilization_pct !== null)
            .map((link) => (
              <li
                key={link.id}
                className="arction-budget-row arction-budget-row--sub"
                data-entity-id={link.id}
                data-status={link.status}
              >
                <div className="arction-budget-row__title">
                  <span className="arction-mono">{link.id}</span>
                  <span className={statusBadgeClass(link.status)}>{link.status}</span>
                </div>
                <div className="arction-budget-row__metric arction-mono">
                  {link.peak_mbps.toFixed(2)} /{" "}
                  {link.max_bandwidth_mbps !== null
                    ? `${link.max_bandwidth_mbps.toFixed(1)} Mbps`
                    : "unbounded"}{" "}
                  ({formatPct(link.peak_utilization_pct)})
                </div>
              </li>
            ))}
        </ul>
      </div>

      <div className="arction-budget-section" data-testid="budget-power-section">
        <div className="arction-budget-section__row">
          <h3>Power Budget</h3>
          {powerModes.length > 0 && (
            <label className="arction-inline-label">
              <span>Power Mode</span>
              <select
                aria-label="Power Mode"
                value={activeMode}
                onChange={(e) => setSelectedPowerMode(e.target.value)}
              >
                {powerModes.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <ul className="arction-budget-list">
          {railItems.map((rail) => {
            const modeUtil = rail.modes[activeMode];
            const status = modeUtil?.status ?? rail.status;
            return (
              <li
                key={rail.id}
                className="arction-budget-row"
                data-entity-id={rail.id}
                data-status={status}
              >
                <div className="arction-budget-row__title">
                  <span className="arction-mono">
                    {rail.id} ({rail.voltage_v.toFixed(0)}V)
                  </span>
                  <span className={statusBadgeClass(status)}>{status}</span>
                </div>
                {modeUtil && (
                  <div className="arction-budget-row__metric arction-mono">
                    {modeUtil.power_w.toFixed(2)} W
                    {modeUtil.current_a !== null
                      ? ` · ${modeUtil.current_a.toFixed(3)} A`
                      : ""}
                    {modeUtil.max_current_a !== null
                      ? ` / ${modeUtil.max_current_a.toFixed(3)} A`
                      : ""}{" "}
                    ({formatPct(modeUtil.utilization_pct)})
                  </div>
                )}
              </li>
            );
          })}
          {channelItems
            .filter((ch) => {
              const m = ch.modes[activeMode];
              return (
                ch.status !== "ok" ||
                (m !== undefined && (m.utilization_pct ?? 0) >= 20)
              );
            })
            .map((ch) => {
              const modeUtil = ch.modes[activeMode];
              const status = modeUtil?.status ?? ch.status;
              return (
                <li
                  key={ch.id}
                  className="arction-budget-row arction-budget-row--sub"
                  data-entity-id={ch.id}
                  data-status={status}
                >
                  <div className="arction-budget-row__title">
                    <span className="arction-mono">{ch.id}</span>
                    <span className={statusBadgeClass(status)}>{status}</span>
                  </div>
                  {modeUtil && (
                    <div className="arction-budget-row__metric arction-mono">
                      {modeUtil.power_w.toFixed(2)} W
                      {modeUtil.current_a !== null
                        ? ` · ${modeUtil.current_a.toFixed(3)} A`
                        : ""}{" "}
                      ({formatPct(modeUtil.utilization_pct)})
                    </div>
                  )}
                </li>
              );
            })}
        </ul>
      </div>

      <div className="arction-budget-section" data-testid="budget-compute-section">
        <h3>
          Compute Budget{" "}
          <span className="arction-muted">
            (warn &gt; {model.budgets.compute.warning_pct.toFixed(0)}%, err &gt;{" "}
            {model.budgets.compute.error_pct.toFixed(0)}%)
          </span>
        </h3>
        <ul className="arction-budget-list">
          {computeNodes.map((node) => (
            <li
              key={node.id}
              className="arction-budget-row"
              data-entity-id={node.id}
              data-status={node.status}
            >
              <div className="arction-budget-row__title">
                <span className="arction-mono">{node.id}</span>
                <span className={statusBadgeClass(node.status)}>{node.status}</span>
              </div>
              <div className="arction-budget-row__metric arction-mono">
                Peak: {formatPct(node.max_utilization_pct)}
              </div>
              {Object.values(node.partitions).length > 0 && (
                <ul className="arction-partition-list">
                  {Object.values(node.partitions).map((part) => (
                    <li
                      key={part.id}
                      className="arction-partition-item"
                      data-entity-id={part.id}
                      data-status={part.status}
                    >
                      <span className="arction-mono">{part.id}</span>
                      <span className="arction-mono">
                        {formatPct(part.max_utilization_pct)}
                      </span>
                      <span className={statusBadgeClass(part.status)}>
                        {part.status}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className="arction-budget-section" data-testid="diagnostics-section">
        <h3>Diagnostics ({model.diagnostics.length})</h3>
        {model.diagnostics.length === 0 ? (
          <p className="arction-muted">No validation errors or warnings.</p>
        ) : (
          <ul className="arction-diagnostics-list">
            {model.diagnostics.map((diag, idx) => (
              <li
                key={`${diag.code}-${diag.entity_id ?? idx}`}
                className={`arction-diag arction-diag--${diag.severity}`}
              >
                <div className="arction-diag__head">
                  <span
                    className={statusBadgeClass(
                      diag.severity === "error" ? "error" : "warning",
                    )}
                  >
                    {diag.severity}
                  </span>
                  <span className="arction-mono">{diag.code}</span>
                  {diag.entity_id && (
                    <span className="arction-mono arction-muted">
                      [{diag.entity_id}]
                    </span>
                  )}
                </div>
                <p className="arction-diag__msg">{diag.message}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
