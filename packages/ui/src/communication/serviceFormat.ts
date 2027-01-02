import { formatCalculated } from "../format";
import type { DdsQos, ServiceEndpoint, SomeIpSdConfig } from "../types";

export function formatHexId(id: number): string {
  return "0x" + id.toString(16).toUpperCase().padStart(4, "0");
}

export function formatCanHex(id: number): string {
  return "0x" + id.toString(16).toUpperCase();
}

export function formatDdsQosSummary(qos: DdsQos): string {
  const parts = [
    qos.reliability,
    qos.durability,
    qos.history ? `${qos.history}${qos.depth != null ? `(${qos.depth})` : ""}` : null,
    qos.deadline_ms != null ? `deadline ${qos.deadline_ms} ms` : null,
    qos.latency_budget_ms != null ? `budget ${qos.latency_budget_ms} ms` : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function formatMemberBandwidth(
  avg?: number | null,
  peak?: number | null,
): string {
  return avg != null || peak != null ? ` · ${formatCalculated(avg ?? 0)}/${formatCalculated(peak ?? 0)} Mbps` : "";
}

export function formatServiceEndpointText(ep: ServiceEndpoint): string {
  return `${ep.node} · ${ep.ip}:${ep.l4_port} (${ep.l4_protocol.toUpperCase()})${ep.major_version != null ? ` · v${ep.major_version}` : ""}`;
}

export function formatSdEndpoint({ multicast_ip: ip, port }: SomeIpSdConfig): string {
  if (port == null) return ip ?? "";
  return ip ? `${ip}:${port}` : `port ${port}`;
}
