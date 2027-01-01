import type {
  CheckStatus,
  ComputeResources,
  PagesModelBundle,
  PowerModeUtilization,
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

const displayNumber = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 2,
});

export function formatCalculated(value: number): string {
  if (value === 0) return "0";
  if (Math.abs(value) < 0.005) return value < 0 ? ">-0.01" : "<0.01";
  return displayNumber.format(value);
}

export function bandwidthUnit(capacity?: number | null) {
  const scale = capacity == null ? 1 : capacity < 1 ? 1000 : capacity >= 1000 ? 0.001 : 1;
  const label = scale === 1 ? "Mbps" : scale === 1000 ? "kbps" : "Gbps";
  const number = (mbps: number) => formatCalculated(mbps * scale);
  // Retain meaningful small loads on high-capacity links.
  const measurement = (mbps: number, includeUnit = true) => {
    if (mbps !== 0 && Math.abs(mbps * scale) < 0.01) {
      for (const [factor, unit] of [[1, "Mbps"], [1000, "kbps"], [1e6, "bps"]] as const) {
        if (factor > scale && (Math.abs(mbps * factor) >= 0.01 || unit === "bps")) {
          return `${formatCalculated(mbps * factor)} ${unit}`;
        }
      }
    }
    return includeUnit ? `${number(mbps)} ${label}` : number(mbps);
  };
  return { label, number, measurement };
}

const mbpsUnit = bandwidthUnit();
export const formatTraffic = mbpsUnit.measurement;

export function formatBandwidthLimit(capacity?: number | null): string {
  if (capacity == null || !Number.isFinite(capacity)) return "unbounded";
  return bandwidthUnit(capacity).measurement(capacity);
}

export function bandwidthRow(load: number, capacity?: number | null) {
  const unit = bandwidthUnit(capacity);
  return capacity == null ? `${unit.measurement(load)} / unbounded`
    : `${unit.measurement(load, false)} / ${unit.measurement(capacity)}`;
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

export function formatCurrent(amps: number): string {
  return amps !== 0 && Math.abs(amps) < 0.01
    ? `${formatCalculated(amps * 1000)} mA`
    : `${amps.toFixed(2)} A`;
}

export function formatPowerMetric(modeUtil?: PowerModeUtilization): string {
  if (!modeUtil) {
    return "0.00 W";
  }
  const powerPart =
    modeUtil.max_power_w != null
      ? `${modeUtil.power_w.toFixed(2)} W / ${modeUtil.max_power_w.toFixed(1)} W`
      : `${modeUtil.power_w.toFixed(2)} W`;
  const currentPart =
    modeUtil.current_a != null
      ? modeUtil.max_current_a != null
        ? ` · ${formatCurrent(modeUtil.current_a)} / ${formatCurrent(modeUtil.max_current_a)}`
        : ` · ${formatCurrent(modeUtil.current_a)}`
      : modeUtil.max_current_a != null
        ? ` · max ${formatCurrent(modeUtil.max_current_a)}`
        : "";
  const pctPart =
    modeUtil.utilization_pct != null ? ` (${formatPct(modeUtil.utilization_pct)})` : "";
  return `${powerPart}${currentPart}${pctPart}`;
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
