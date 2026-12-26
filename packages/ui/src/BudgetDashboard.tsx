import { useEffect, useRef, useState } from "react";
import { formatBandwidthLimit, formatPct, resolvePowerModes, statusBadgeClass } from "./format";
import {
  getDiagnosticStatus,
  getNonModePowerDiagnosticStatus,
  worstStatus,
} from "./traceability";
import type {
  BandwidthUtilization,
  CheckStatus,
  PagesModelBundle,
  PowerModeUtilization,
} from "./types";

export interface BudgetDashboardProps {
  model: PagesModelBundle;
  powerMode?: string;
  onPowerModeChange?: (mode: string) => void;
  diagnosticsScrollRequest?: number;
  visible?: boolean;
}

function BandwidthBudgetRow({
  item,
  status,
  sub = false,
}: {
  item: BandwidthUtilization;
  status: CheckStatus;
  sub?: boolean;
}) {
  return (
    <li
      className={sub ? "arction-budget-row arction-budget-row--sub" : "arction-budget-row"}
      data-entity-id={item.id}
      data-status={status}
    >
      <div className="arction-budget-row__title">
        <span className="arction-mono">{item.id}</span>
        <span className={statusBadgeClass(status)}>{status}</span>
      </div>
      <div className="arction-budget-row__metric arction-mono">
        {item.peak_mbps.toFixed(2)} / {formatBandwidthLimit(item.max_bandwidth_mbps)} (
        {formatPct(item.peak_utilization_pct)})
      </div>
    </li>
  );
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

export function BudgetDashboard({
  model,
  powerMode,
  onPowerModeChange,
  diagnosticsScrollRequest = 0,
  visible = true,
}: BudgetDashboardProps) {
  const diagnosticsRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledSeqRef = useRef(0);
  const powerModes = resolvePowerModes(model);
  const defaultMode = powerModes.includes("normal")
    ? "normal"
    : (powerModes[0] ?? "normal");
  const [internalPowerMode, setInternalPowerMode] = useState<string>(defaultMode);

  useEffect(() => {
    if (diagnosticsScrollRequest === 0) {
      lastScrolledSeqRef.current = 0;
      return;
    }
    if (
      visible &&
      diagnosticsScrollRequest > 0 &&
      diagnosticsScrollRequest !== lastScrolledSeqRef.current
    ) {
      lastScrolledSeqRef.current = diagnosticsScrollRequest;
      diagnosticsRef.current?.scrollIntoView?.({
        behavior: "smooth",
        block: "start",
      });
    }
  }, [visible, diagnosticsScrollRequest]);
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
            <BandwidthBudgetRow
              key={net.id}
              item={net}
              status={worstStatus(net.status, getDiagnosticStatus(model, net.id))}
            />
          ))}
          {linkItems.map((link) => (
            <BandwidthBudgetRow
              key={link.id}
              item={link}
              status={worstStatus(link.status, getDiagnosticStatus(model, link.id))}
              sub
            />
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
                onChange={(e) => handlePowerModeChange(e.target.value)}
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
            const status = worstStatus(
              getNonModePowerDiagnosticStatus(model, rail.id),
              modeUtil?.status ?? rail.status,
            );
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
                    {formatPowerMetric(modeUtil)}
                  </div>
                )}
              </li>
            );
          })}
          {channelItems.map((ch) => {
            const modeUtil = ch.modes[activeMode];
            const status = worstStatus(
              getNonModePowerDiagnosticStatus(model, ch.id),
              modeUtil?.status ?? ch.status,
            );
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
                    {formatPowerMetric(modeUtil)}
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
          {computeNodes.map((node) => {
            const nodeStatus = worstStatus(
              node.status,
              getDiagnosticStatus(model, node.id),
            );
            return (
              <li
                key={node.id}
                className="arction-budget-row"
                data-entity-id={node.id}
                data-status={nodeStatus}
              >
                <div className="arction-budget-row__title">
                  <span className="arction-mono">{node.id}</span>
                  <span className={statusBadgeClass(nodeStatus)}>{nodeStatus}</span>
                </div>
                <div className="arction-budget-row__metric arction-mono">
                  Peak: {formatPct(node.max_utilization_pct)}
                </div>
                {Object.values(node.partitions).length > 0 && (
                  <ul className="arction-partition-list">
                    {Object.values(node.partitions).map((part) => {
                      const partStatus = worstStatus(
                        part.status,
                        getDiagnosticStatus(model, part.id),
                      );
                      return (
                        <li
                          key={part.id}
                          className="arction-partition-item"
                          data-entity-id={part.id}
                          data-status={partStatus}
                        >
                          <span className="arction-mono">{part.id}</span>
                          <span className="arction-mono">
                            {formatPct(part.max_utilization_pct)}
                          </span>
                          <span className={statusBadgeClass(partStatus)}>
                            {partStatus}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      <div
        ref={diagnosticsRef}
        className="arction-budget-section"
        data-testid="diagnostics-section"
      >
        <h3>Diagnostics ({model.diagnostics.length})</h3>
        {model.diagnostics.length === 0 ? (
          <p className="arction-muted">No validation errors or warnings.</p>
        ) : (
          <ul className="arction-diagnostics-list">
            {model.diagnostics.map((diag, idx) => (
              <li
                key={`${diag.code}-${diag.entity_id ?? ""}-${idx}`}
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
