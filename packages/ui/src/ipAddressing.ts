export interface ParsedIpv4 {
  version: 4;
  value: number;
  normalized: string;
}

export type ParsedIp = ParsedIpv4;

export interface ParsedCidr {
  ip: ParsedIp;
  prefixLen: number;
}

export function parseIpv4(raw: string): ParsedIpv4 | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) return null;
  const parts = raw.split(".");
  let value = 0;
  for (const part of parts) {
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return { version: 4, value, normalized: parts.map((p) => Number(p)).join(".") };
}

export function parseIp(raw: string): ParsedIp | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return null;
  return parseIpv4(trimmed);
}

export function isMulticastIp(raw: string): boolean {
  const ip = parseIp(raw.trim());
  if (!ip) return false;
  const firstOctet = ip.value >>> 24;
  return firstOctet >= 224 && firstOctet <= 239;
}

export function parseCidr(raw: string): ParsedCidr | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash !== trimmed.lastIndexOf("/")) return null;
  const ipStr = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  if (!/^\d+$/.test(prefixStr)) return null;
  const ip = parseIp(ipStr);
  if (!ip) return null;
  const prefixLen = Number(prefixStr);
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) return null;
  return { ip, prefixLen };
}

export function cidrContainsIp(cidrRaw: string, ipRaw: string): boolean | null {
  const cidr = parseCidr(cidrRaw.trim());
  const target = parseIp(ipRaw.trim());
  if (!cidr || !target) return null;
  if (cidr.prefixLen === 0) return true;
  const mask = (0xffffffff << (32 - cidr.prefixLen)) >>> 0;
  return ((cidr.ip.value & mask) >>> 0) === ((target.value & mask) >>> 0);
}
