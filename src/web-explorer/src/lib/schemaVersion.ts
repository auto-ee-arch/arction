/**
 * Schema version predicates and bitrate display helpers (ADR 0034, ADR 0049).
 * Single source of truth for frontend Schema 1.2–1.6 coexistence.
 */

export const MAX_SUPPORTED_SCHEMA_VERSION = '1.6';
export const WEB_EXPLORER_VERSION = '2.6.0';

export function parseSchemaVersion(version: unknown): [number, number] | null {
  if (typeof version !== 'string') return null;
  const trimmed = version.trim();
  const match = /^(\d+)\.(\d+)$/.exec(trimmed);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

/**
 * Returns true for Schema 1.2 and newer native architecture schemas (1.2, 1.3, ...).
 * Preserves ADR 0013 boundaries without ever reverting to Schema 1.0/1.1 harness views.
 */
export function isNativeArchitectureSchema(version: unknown): boolean {
  const parsed = parseSchemaVersion(version);
  if (!parsed) return false;
  return parsed[0] > 1 || (parsed[0] === 1 && parsed[1] >= 2);
}

/** Returns true for Schema 1.4+ projects (native safety evidence chain, ADR 0039). */
export function isSchema14(version: unknown): boolean {
  const parsed = parseSchemaVersion(version);
  if (!parsed) return false;
  return parsed[0] > 1 || (parsed[0] === 1 && parsed[1] >= 4);
}

/** Returns true for Schema 1.5+ projects (PDU/NM, SOA instances, QoS, UDS, security/, ADR 0044). */
export function isSchema15(version: unknown): boolean {
  const parsed = parseSchemaVersion(version);
  if (!parsed) return false;
  return parsed[0] > 1 || (parsed[0] === 1 && parsed[1] >= 5);
}

/** Returns true for Schema 1.6+ projects (ReqIF metadata, BOM catalog, offline OTA, ADR 0049). */
export function isSchema16(version: unknown): boolean {
  const parsed = parseSchemaVersion(version);
  if (!parsed) return false;
  return parsed[0] > 1 || (parsed[0] === 1 && parsed[1] >= 6);
}

export function isFutureSchemaVersion(version: unknown): boolean {
  const parsed = parseSchemaVersion(version);
  const maxParsed = parseSchemaVersion(MAX_SUPPORTED_SCHEMA_VERSION)!;
  if (!parsed) return false;
  return parsed[0] > maxParsed[0] || (parsed[0] === maxParsed[0] && parsed[1] > maxParsed[1]);
}

/**
 * Format exact bus bitrate preserving fractional kbps (e.g., 19200 -> "19.2 kbps (19200 bit/s)").
 */
export function formatBitrate(bps?: number | null, kbps?: number | null): string {
  const resolvedBps =
    typeof bps === 'number' && Number.isFinite(bps) && bps > 0
      ? Math.round(bps)
      : typeof kbps === 'number' && Number.isFinite(kbps) && kbps > 0
        ? Math.round(kbps * 1000)
        : null;
  if (resolvedBps === null) return '—';
  if (resolvedBps >= 1_000_000 && resolvedBps % 1_000_000 === 0) {
    return `${resolvedBps / 1_000_000} Mbps`;
  }
  const resolvedKbps = resolvedBps / 1000;
  const kbpsText = Number.isInteger(resolvedKbps) ? `${resolvedKbps}` : `${resolvedKbps}`;
  return `${kbpsText} kbps (${resolvedBps} bit/s)`;
}
