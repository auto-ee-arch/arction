export interface ParsedIpv4 {
  version: 4;
  value: number;
  normalized: string;
}

export interface ParsedIpv6 {
  version: 6;
  value: bigint;
  normalized: string;
}

export type ParsedIp = ParsedIpv4 | ParsedIpv6;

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

export function parseIpv6(raw: string): ParsedIpv6 | null {
  if (!raw.includes(":") || raw.includes(":::") || /\s/.test(raw)) return null;
  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const groups = side.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  let full: number[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    full = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    full = left;
  }
  let value = 0n;
  for (const group of full) {
    value = (value << 16n) | BigInt(group);
  }
  return {
    version: 6,
    value,
    normalized: full.map((g) => g.toString(16)).join(":"),
  };
}

export function parseIp(raw: string): ParsedIp | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return null;
  return parseIpv4(trimmed) ?? parseIpv6(trimmed);
}

export function isMulticastIp(raw: string): boolean {
  const ip = parseIp(raw.trim());
  if (!ip) return false;
  if (ip.version === 4) {
    const firstOctet = ip.value >>> 24;
    return firstOctet >= 224 && firstOctet <= 239;
  }
  return (ip.value >> 120n) === 0xffn;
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
  const max = ip.version === 4 ? 32 : 128;
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > max) return null;
  return { ip, prefixLen };
}

export function cidrContainsIp(cidrRaw: string, ipRaw: string): boolean | null {
  const cidr = parseCidr(cidrRaw.trim());
  const target = parseIp(ipRaw.trim());
  if (!cidr || !target) return null;
  if (cidr.ip.version !== target.version) return false;
  if (cidr.prefixLen === 0) return true;
  if (cidr.ip.version === 4 && target.version === 4) {
    const mask = (0xffffffff << (32 - cidr.prefixLen)) >>> 0;
    return ((cidr.ip.value & mask) >>> 0) === ((target.value & mask) >>> 0);
  }
  if (cidr.ip.version === 6 && target.version === 6) {
    const shift = BigInt(128 - cidr.prefixLen);
    return (cidr.ip.value >> shift) === (target.value >> shift);
  }
  return false;
}
