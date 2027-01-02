import { bandwidthUnit } from "./format";
import type {
  BudgetDeltas,
  BudgetMetric,
  ComputeBudgetDelta,
  Measurements,
  NetworkBudgetDelta,
  PowerBudgetDelta,
  ReprogrammingBudgetDelta,
} from "./types";

export const METRIC_LABELS: Record<BudgetMetric, string> = {
  avg_mbps: "Average (Mbps)",
  peak_mbps: "Peak (Mbps)",
  max_bandwidth_mbps: "Limit (Mbps)",
  avg_utilization_pct: "Average (%)",
  peak_utilization_pct: "Peak (%)",
  power_w: "Power (W)",
  current_a: "Current (A)",
  max_power_w: "Limit (W)",
  max_current_a: "Limit (A)",
  demand: "Demand",
  capacity: "Capacity",
  utilization_pct: "Utilization (%)",
  image_mb: "Image (MB)",
  max_time_min: "Max Time (min)",
  efficiency: "Efficiency",
  bottleneck_mbps: "Bottleneck (Mbps)",
  estimated_time_min: "Est. Time (min)",
};

export const METRIC_DECIMALS: Record<BudgetMetric, number> = {
  avg_mbps: 2,
  peak_mbps: 2,
  max_bandwidth_mbps: 2,
  avg_utilization_pct: 1,
  peak_utilization_pct: 1,
  power_w: 2,
  current_a: 2,
  max_power_w: 2,
  max_current_a: 2,
  demand: 2,
  capacity: 2,
  utilization_pct: 1,
  image_mb: 2,
  max_time_min: 2,
  efficiency: 2,
  bottleneck_mbps: 2,
  estimated_time_min: 2,
};

export const PERCENTAGE_METRICS = new Set<BudgetMetric>([
  "avg_utilization_pct",
  "peak_utilization_pct",
  "utilization_pct",
]);

export function formatMetricNumber(field: BudgetMetric, value: number): string {
  const normalized = Math.abs(value) < 1e-9 ? 0 : value;
  const rounded = Number(normalized.toFixed(METRIC_DECIMALS[field]));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

export function formatMetricDelta(field: BudgetMetric, delta: number): string {
  const formatted = formatMetricNumber(field, delta);
  const sign = Number(formatted) > 0 ? "+" : "";
  const suffix = PERCENTAGE_METRICS.has(field) ? "pp" : "";
  return ` (${sign}${formatted}${suffix})`;
}

export function formatFieldValue(value: unknown): string {
  return value == null ? "none" : JSON.stringify(value);
}

export type UnifiedBudgetDelta =
  | (NetworkBudgetDelta & { section: "Network Budget" })
  | (PowerBudgetDelta & { section: "Power Budget" })
  | (ComputeBudgetDelta & { section: "Compute Budget" })
  | (ReprogrammingBudgetDelta & {
      kind: "reprogramming";
      section: "Reprogramming Budget";
    });

export function flattenBudgetDeltas(budgets: BudgetDeltas): UnifiedBudgetDelta[] {
  return [
    ...budgets.network.map((item) => ({ ...item, section: "Network Budget" as const })),
    ...budgets.power.map((item) => ({ ...item, section: "Power Budget" as const })),
    ...budgets.compute.map((item) => ({ ...item, section: "Compute Budget" as const })),
    ...(budgets.reprogramming ?? []).map((item) => ({
      ...item,
      kind: "reprogramming" as const,
      section: "Reprogramming Budget" as const,
    })),
  ];
}

export function formatBudgetResource(budget: UnifiedBudgetDelta): string {
  switch (budget.section) {
    case "Network Budget":
      return budget.id;
    case "Power Budget":
      return `${budget.id} / ${budget.mode}`;
    case "Compute Budget":
      return [budget.node_id, budget.partition_id, budget.dimension]
        .filter(Boolean)
        .join(" / ");
    case "Reprogramming Budget":
      return budget.node_id;
  }
}

export interface FormattedBudgetMetric {
  key: string;
  label: string;
  value: string;
}

export function formatBudgetMetrics(
  budget: UnifiedBudgetDelta,
): FormattedBudgetMetric[] {
  const values: Partial<Measurements<BudgetMetric>> = budget;
  const rows: FormattedBudgetMetric[] = [];

  for (const field of Object.keys(METRIC_LABELS) as BudgetMetric[]) {
    const before = values[`before_${field}`];
    const after = values[`after_${field}`];
    if (before == null && after == null) {
      continue;
    }
    const delta = values[`delta_${field}`];
    const unit = field.endsWith("_mbps")
      ? bandwidthUnit(
          values.after_max_bandwidth_mbps ??
            values.before_max_bandwidth_mbps ??
            values.after_bottleneck_mbps ??
            values.before_bottleneck_mbps ??
            null,
        )
      : null;
    const adaptive = unit && [before, after, delta].some(
      v => typeof v === "number" && unit.measurement(v, false) !== unit.number(v),
    );
    const display = (v: number) =>
      unit ? unit.measurement(v, !!adaptive) : formatMetricNumber(field, v);
    const label = adaptive
      ? METRIC_LABELS[field].replace(" (Mbps)", "")
      : METRIC_LABELS[field].replace("Mbps", unit?.label ?? "Mbps");
    const deltaSuffix =
      typeof delta === "number"
        ? unit
          ? ` (${delta > 0 ? "+" : ""}${display(delta)})`
          : formatMetricDelta(field, delta)
        : "";
    rows.push({
      key: field,
      label,
      value: `${before == null ? "—" : display(before)} → ${after == null ? "—" : display(after)}${deltaSuffix}`,
    });
  }

  if (
    budget.section === "Reprogramming Budget" &&
    (budget.before_bottleneck_id || budget.after_bottleneck_id)
  ) {
    rows.push({
      key: "bottleneck",
      label: "Bottleneck",
      value: `${budget.before_bottleneck_id ?? "—"} → ${budget.after_bottleneck_id ?? "—"}`,
    });
  }

  rows.push({
    key: "status",
    label: "Status",
    value: `${budget.before_status ?? "—"} → ${budget.after_status ?? "—"}`,
  });

  return rows;
}
