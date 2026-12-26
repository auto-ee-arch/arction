import type { CheckStatus, ComputeResources, PagesModelBundle } from "./types";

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

export function formatBandwidthLimit(
  maxBandwidthMbps: number | null | undefined,
): string {
  if (
    maxBandwidthMbps !== null &&
    maxBandwidthMbps !== undefined &&
    Number.isFinite(maxBandwidthMbps)
  ) {
    return `${maxBandwidthMbps.toFixed(1)} Mbps`;
  }
  return "unbounded";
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
