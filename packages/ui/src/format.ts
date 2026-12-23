import type { CheckStatus } from "./types";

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
