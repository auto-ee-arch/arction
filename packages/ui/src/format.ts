import type {
  CheckStatus,
  ComputeResources,
  PagesModelBundle,
  ReprogrammingNodeBudget,
} from "./types";

export function formatPct(
  value: number | null | undefined,
  fallback = "n/a",
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return `${value.toFixed(1)}%`;
}

export function statusBadgeClass(status: CheckStatus): string {
  return `arction-badge arction-badge--${status}`;
}

export function bandwidthUnit(capacity?: number | null) {
  const scale = capacity == null ? 1 : capacity < 1 ? 1000 : capacity >= 1000 ? 0.001 : 1;
  const label = scale === 1 ? "Mbps" : scale === 1000 ? "kbps" : "Gbps";
  const number = (mbps: number, detail = false) => {
    const value = Number((mbps * scale).toPrecision(detail ? 15 : 6));
    return value.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: detail ? 15 : 6 });
  };
  return { label, number };
}

export function formatBandwidthLimit(capacity?: number | null): string {
  if (capacity == null || !Number.isFinite(capacity)) return "unbounded";
  const unit = bandwidthUnit(capacity);
  return `${unit.number(capacity, true)} ${unit.label}`;
}

export function bandwidthRow(load: number, capacity?: number | null, detail = false) {
  const unit = bandwidthUnit(capacity);
  return capacity == null ? `${unit.number(load, detail)} Mbps / unbounded`
    : `${unit.number(load, detail)} / ${unit.number(capacity, detail)} ${unit.label}`;
}

export function formatBandwidthUtilization(
  peakUtilizationPct: number | null | undefined,
  maxBandwidthMbps: number | null | undefined,
): string {
  if (maxBandwidthMbps === null || maxBandwidthMbps === undefined) {
    return "unbounded";
  }
  return formatPct(peakUtilizationPct);
}

export function formatComputeDemand(
  demand?: ComputeResources | null,
): string | undefined {
  if (!demand) {
    return undefined;
  }
  const parts: string[] = [];
  if (demand.cpu_cores != null) parts.push(`${demand.cpu_cores}c`);
  if (demand.ram_mb != null) parts.push(`${demand.ram_mb}MB`);
  if (demand.flash_mb != null) parts.push(`${demand.flash_mb}MB Fl`);
  if (demand.npu_tops != null) parts.push(`${demand.npu_tops}T NPU`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function formatReprogrammingSummary(
  item: ReprogrammingNodeBudget,
  options?: { includeEfficiency?: boolean },
): string {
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
        item.bottleneck_mbps != null
          ? ` @ ${formatBandwidthLimit(item.bottleneck_mbps)}`
          : ""
      }`
    : "";
  const effPart = options?.includeEfficiency ? ` · eff ${item.efficiency}` : "";
  return `${timePart}${marginPart}${bnPart}${effPart}`;
}

export function resolvePowerModes(bundle: PagesModelBundle): string[] {
  return bundle.budgets.power.power_modes.length > 0
    ? bundle.budgets.power.power_modes
    : bundle.power_modes;
}

export function resolveActivePowerMode(
  bundle: PagesModelBundle,
  selected?: string | null,
): string {
  const modes = resolvePowerModes(bundle);
  if (selected && modes.includes(selected)) {
    return selected;
  }
  return modes.includes("normal") ? "normal" : (modes[0] ?? "normal");
}
