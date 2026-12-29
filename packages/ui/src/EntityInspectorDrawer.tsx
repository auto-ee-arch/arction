import { bandwidthRow, formatBandwidthLimit, formatPct, statusBadgeClass } from "./format";
import {
  formatCanHex,
  formatDdsQosSummary,
  formatHexId,
  formatMemberBandwidth,
  formatServiceEndpointText,
} from "./communication/serviceFormat";
import { boundNetwork, formatVlanWithSubnet, vlanLabel } from "./vlan";
import { resolveEntityOwner, resolveServiceBindingDomain, resolveSocketDomain } from "./search";
import {
  getProblemStatus,
  getNonModePowerProblemStatus,
  worstStatus,
  type TraceabilityChain,
} from "./traceability";
import type {
  CheckStatus,
  ComputeDimensionUtilization,
  PagesModelBundle,
  SourceSpan,
} from "./types";

export interface EntityInspectorDrawerProps {
  model: PagesModelBundle;
  entityId: string;
  activePowerMode: string;
  traceChain: TraceabilityChain | null;
  onSelectEntity: (entityId: string) => void;
  onClose: () => void;
  onJumpToYaml?: () => void;
  authoringContent?: import("react").ReactNode;
}

interface InspectedEntityInfo {
  id: string;
  name: string;
  kindLabel: string;
  layer: string;
  domain?: string;
  owner?: string;
  sourceFile?: string;
  description?: string;
  status: CheckStatus;
  details: Array<{ label: string; value: string }>;
  computeDimensions?: Record<string, ComputeDimensionUtilization>;
}

const COMPUTE_DIMENSION_LABELS: Record<string, { label: string; unit: string }> = {
  cpu_cores: { label: "CPU", unit: "cores" },
  ram_mb: { label: "RAM", unit: "MB" },
  flash_mb: { label: "Flash", unit: "MB" },
  npu_tops: { label: "NPU", unit: "TOPS" },
};

function findEntityLabel(bundle: PagesModelBundle, id: string): string {
  const fn = bundle.model.functions.find((item) => item.id === id);
  if (fn) return fn.name;
  const iface = bundle.model.interfaces.find((item) => item.id === id);
  if (iface) return iface.name;
  const pdu = bundle.model.pdus?.find(item => item.id === id);
  if (pdu) return pdu.name;
  const carrier = bundle.model.frames?.find(f => f.id === id)
    ?? bundle.model.schedule_tables?.find(t => t.id === id)
    ?? bundle.model.socket_connections?.find(s => s.id === id)
    ?? bundle.model.service_bindings?.find(sb => sb.id === id);
  if (carrier) return carrier.name;
  for (const signal of bundle.model.interfaces) {
    const element = signal.data_elements?.find(e => e.id === id);
    if (element) return element.name;
  }
  for (const node of bundle.model.nodes) {
    if (node.id === id) return node.name;
    const part = node.partitions.find((p) => p.id === id);
    if (part) return part.name;
  }
  const net = bundle.model.networks.find((item) => item.id === id);
  if (net) return net.name;
  const link = bundle.model.links.find((item) => item.id === id);
  if (link) return link.name;
  const rail = bundle.model.power_rails.find((item) => item.id === id);
  if (rail) return rail.name;
  const ch = bundle.model.power_channels.find((item) => item.id === id);
  if (ch) return ch.name;
  const alloc = bundle.model.function_allocations.find((item) => item.id === id);
  if (alloc) return alloc.id;
  const route = bundle.model.interface_routes.find((item) => item.id === id);
  if (route) return route.id;
  const droute = bundle.model.diagnostic_routes?.find((item) => item.id === id);
  if (droute) return droute.id;
  return id;
}

const DATA_ELEMENT_FIELD_LABELS: Array<{
  key: "type" | "length_bits" | "unit" | "factor" | "offset" | "min" | "max" | "enum";
  label: string;
}> = [
  { key: "type", label: "Type" },
  { key: "length_bits", label: "Length (bits)" },
  { key: "unit", label: "Unit" },
  { key: "factor", label: "Factor" },
  { key: "offset", label: "Offset" },
  { key: "min", label: "Min" },
  { key: "max", label: "Max" },
  { key: "enum", label: "Enum" },
];

function sourceLocation(file: string, span?: SourceSpan | null) {
  return span ? `${file}:${span.start_line}–${span.end_line}` : file;
}

function resolveInspectedEntity(
  bundle: PagesModelBundle,
  entityId: string,
  activePowerMode: string,
): InspectedEntityInfo | null {
  const problemStatus = getProblemStatus(bundle, entityId);
  const team = bundle.model.teams.find(t => t.id === entityId);
  const domain = bundle.model.domains.find(d => d.id === entityId);
  const governance = team ?? domain;
  if (governance) {
    return {
      id: entityId, name: governance.name, kindLabel: team ? "Team" : "Domain",
      layer: "governance", status: problemStatus, sourceFile: governance.source_file,
      description: governance.description ?? undefined,
      details: team ? [
        { label: "GitHub Team", value: team.github_team ?? "—" },
        { label: "Email", value: team.email ?? "—" },
      ] : [{ label: "Default Owner", value: domain?.default_owner ?? "—" }],
    };
  }

  const fn = bundle.model.functions.find((item) => item.id === entityId);
  if (fn) {
    const alloc = bundle.model.function_allocations.find((a) => a.function === fn.id);
    const details: Array<{ label: string; value: string }> = [];
    if (alloc) {
      details.push({
        label: "Allocated Host",
        value: alloc.partition ? `${alloc.node} / ${alloc.partition}` : alloc.node,
      });
    } else {
      details.push({ label: "Allocated Host", value: "Unallocated" });
    }
    if (fn.compute_demand) {
      const demandParts: string[] = [];
      if (fn.compute_demand.cpu_cores != null) demandParts.push(`${fn.compute_demand.cpu_cores} cores`);
      if (fn.compute_demand.ram_mb != null) demandParts.push(`${fn.compute_demand.ram_mb} MB RAM`);
      if (fn.compute_demand.flash_mb != null) demandParts.push(`${fn.compute_demand.flash_mb} MB Flash`);
      if (fn.compute_demand.npu_tops != null) demandParts.push(`${fn.compute_demand.npu_tops} TOPS NPU`);
      if (demandParts.length > 0) {
        details.push({ label: "Compute Demand", value: demandParts.join(" · ") });
      }
    }
    const hostBudget = alloc ? bundle.budgets.compute.nodes[alloc.node] : undefined;
    const hostStatus = alloc?.partition
      ? hostBudget?.partitions[alloc.partition]?.status
      : hostBudget?.status;

    return {
      id: fn.id,
      name: fn.name,
      kindLabel: "LogicalFunction",
      layer: "logical",
      domain: fn.domain ?? undefined,
      owner: resolveEntityOwner(fn, bundle),
      sourceFile: fn.source_file,
      description: fn.description ?? undefined,
      status: worstStatus(problemStatus, hostStatus),
      details,
    };
  }

  const serviceBinding = bundle.model.service_bindings?.find((s) => s.id === entityId);
  if (serviceBinding) {
    const net = serviceBinding.network
      ? bundle.model.networks.find((n) => n.id === serviceBinding.network)
      : undefined;
    const vlan =
      serviceBinding.vlan_id != null
        ? net?.ethernet?.vlans.find((v) => v.id === serviceBinding.vlan_id)
        : undefined;
    const details: InspectedEntityInfo["details"] = [
      { label: "Protocol", value: serviceBinding.protocol === "someip" ? "SOME/IP" : "DDS" },
      { label: "Service Interface", value: serviceBinding.interface },
    ];
    if (serviceBinding.network) details.push({ label: "Network", value: serviceBinding.network });
    if (serviceBinding.vlan_id != null) {
      details.push({
        label: "VLAN",
        value: formatVlanWithSubnet(vlan, serviceBinding.vlan_id),
      });
    }
    if (serviceBinding.priority != null) {
      details.push({ label: "Priority (PCP)", value: String(serviceBinding.priority) });
    }
    details.push({
      label: "Provider",
      value: formatServiceEndpointText(serviceBinding.provider),
    });
    serviceBinding.consumers.forEach((ep, i) => {
      details.push({
        label: serviceBinding.consumers.length === 1 ? "Consumer" : `Consumer ${i + 1}`,
        value: formatServiceEndpointText(ep),
      });
    });
    if (serviceBinding.someip) {
      const s = serviceBinding.someip;
      details.push(
        {
          label: "Service / Instance ID",
          value: `${formatHexId(s.service_id)} / ${formatHexId(s.instance_id)}`,
        },
        { label: "Version", value: `${s.major_version}.${s.minor_version}` },
        { label: "Transport", value: s.transport.toUpperCase() },
      );
      if (s.sd) {
        const sdParts = [
          s.sd.multicast_ip && s.sd.port ? `${s.sd.multicast_ip}:${s.sd.port}` : s.sd.multicast_ip,
          s.sd.ttl_s != null ? `TTL ${s.sd.ttl_s}s` : null,
          s.sd.cyclic_offer_ms != null ? `offer ${s.sd.cyclic_offer_ms} ms` : null,
        ].filter(Boolean);
        if (sdParts.length) details.push({ label: "SOME/IP-SD", value: sdParts.join(" · ") });
      }
      (s.methods ?? []).forEach((m) => {
        const bw = formatMemberBandwidth(m.avg_mbps, m.peak_mbps);
        details.push({
          label: `Method ${formatHexId(m.id)}`,
          value: `${m.name}${m.kind ? ` (${m.kind})` : ""}${bw}`,
        });
      });
      (s.events ?? []).forEach((ev) => {
        const bw = formatMemberBandwidth(ev.avg_mbps, ev.peak_mbps);
        details.push({
          label: `Event ${formatHexId(ev.id)}`,
          value: `${ev.name}${bw}`,
        });
      });
      (s.fields ?? []).forEach((f) => {
        const ids = [
          f.getter_id != null ? `get ${formatHexId(f.getter_id)}` : null,
          f.setter_id != null ? `set ${formatHexId(f.setter_id)}` : null,
          f.notifier_id != null ? `notify ${formatHexId(f.notifier_id)}` : null,
        ].filter(Boolean).join(", ");
        const bw = formatMemberBandwidth(f.avg_mbps, f.peak_mbps);
        details.push({ label: `Field ${f.name}`, value: `${ids}${bw}` });
      });
      (s.eventgroups ?? []).forEach((eg) => {
        const evList = eg.events.map((id) => formatHexId(id)).join(", ");
        const mcast = eg.multicast_ip
          ? ` · mcast ${eg.multicast_ip}${eg.multicast_port ? `:${eg.multicast_port}` : ""}`
          : "";
        details.push({
          label: `Eventgroup ${formatHexId(eg.id)}`,
          value: `${eg.name} [${evList}]${mcast}`,
        });
      });
    }
    if (serviceBinding.dds) {
      details.push({ label: "DDS Domain ID", value: String(serviceBinding.dds.domain_id) });
      serviceBinding.dds.topics.forEach((t) => {
        const qos = formatDdsQosSummary(t.qos);
        const bw = formatMemberBandwidth(t.avg_mbps, t.peak_mbps);
        details.push({
          label: `Topic ${t.name}`,
          value: `${t.type_name} · ${qos}${bw}`,
        });
        (t.readers ?? []).forEach((r) => {
          details.push({ label: `Reader ${r.node}`, value: formatDdsQosSummary(r.qos) });
        });
      });
    }
    return {
      id: serviceBinding.id,
      name: serviceBinding.name,
      kindLabel: "ServiceBinding",
      layer: "communication",
      domain: resolveServiceBindingDomain(serviceBinding, bundle),
      owner: resolveEntityOwner(serviceBinding, bundle),
      sourceFile: sourceLocation(serviceBinding.source_file, serviceBinding.source_span),
      status: problemStatus,
      details,
    };
  }
  const socket = bundle.model.socket_connections?.find(s => s.id === entityId);
  if (socket) {
    const net = socket.network ? bundle.model.networks.find(n => n.id === socket.network) : undefined;
    const vlan = socket.vlan_id != null
      ? net?.ethernet?.vlans.find(v => v.id === socket.vlan_id)
      : undefined;
    const details: InspectedEntityInfo["details"] = [
      { label: "Protocol", value: socket.protocol.toUpperCase() },
    ];
    if (socket.network) details.push({ label: "Network", value: socket.network });
    if (socket.vlan_id != null) {
      details.push({
        label: "VLAN",
        value: formatVlanWithSubnet(vlan, socket.vlan_id),
      });
    }
    if (socket.priority != null) details.push({ label: "Priority (PCP)", value: String(socket.priority) });
    if (socket.protocol === "tcp" && socket.tcp) {
      if (socket.tcp.role) details.push({ label: "TCP Role", value: socket.tcp.role });
      if (socket.tcp.connection) details.push({ label: "TCP Connection", value: socket.tcp.connection });
      if (socket.tcp.overhead_factor != null) {
        details.push({ label: "TCP Overhead Factor", value: `${socket.tcp.overhead_factor}×` });
      }
    }
    details.push({
      label: "Provider",
      value: `${socket.provider.node} · ${socket.provider.ip}:${socket.provider.l4_port}`,
    });
    socket.consumers.forEach((ep, i) => {
      details.push({
        label: socket.consumers.length === 1 ? "Consumer" : `Consumer ${i + 1}`,
        value: `${ep.node} · ${ep.ip}:${ep.l4_port}`,
      });
    });
    details.push({ label: "PDUs", value: socket.pdus.join(", ") || "none" });
    return {
      id: socket.id,
      name: socket.name,
      kindLabel: "SocketConnection",
      layer: "communication",
      domain: resolveSocketDomain(socket, bundle),
      owner: resolveEntityOwner(socket, bundle),
      sourceFile: sourceLocation(socket.source_file, socket.source_span),
      status: problemStatus,
      details,
    };
  }
  const bus = bundle.model.frames?.find(f => f.id === entityId)
    ?? bundle.model.schedule_tables?.find(t => t.id === entityId);
  if (bus) {
    const details = [{ label: "Network", value: bus.network }];
    if ("slots" in bus) {
      bus.slots.forEach((s, i) => details.push({ label: `Slot ${i+1}`, value: `${s.frame} · ${s.delay_ms} ms` }));
    } else {
      details.push({label:"PDU", value: bus.pdu}, {label:"Length", value: `${bus.length_bytes} bytes`});
      if ("can_id" in bus) {
        details.push({label:"CAN ID", value: `0x${bus.can_id.toString(16).toUpperCase()} · ${bus.id_format}`},
          {label:"Transmitter", value:bus.transmitter}, {label:"Send type", value:bus.send_type});
        if (bus.cycle_ms != null) details.push({label:"Cycle", value:`${bus.cycle_ms} ms`});
      } else {
        details.push({label:"LIN ID",value:String(bus.frame_id)}, {label:"Publisher",value:bus.publisher});
      }
    }
    return {
      id: bus.id, name: bus.name, kindLabel: "slots" in bus ? "ScheduleTable" : "Frame", layer: "communication",
      domain: bundle.model.networks.find(n => n.id === bus.network)?.domain ?? undefined,
      owner: resolveEntityOwner(bus, bundle), sourceFile: sourceLocation(bus.source_file, bus.source_span),
      status: problemStatus, details,
    };
  }
  const pdu = bundle.model.pdus?.find(p => p.id === entityId);
  if (pdu) {
    const details: InspectedEntityInfo["details"] = [{ label: "Length kind", value: pdu.length_kind }];
    if (pdu.length_bytes != null) details.push({ label: "Length (bytes)", value: String(pdu.length_bytes) });
    if (pdu.max_length_bytes != null) details.push({ label: "Max length (bytes)", value: String(pdu.max_length_bytes) });
    for (const key of ["e2e", "secoc"] as const) {
      if (pdu[key]) details.push({ label: key === "e2e" ? "E2E" : "SecOC", value: `${pdu[key].reserved_bits} reserved bits` });
    }
    pdu.mappings.forEach((m, i) => details.push({
      label: `SignalMapping ${i + 1}`,
      value: `${m.element ?? m.interface ?? "missing target"} · bit ${m.start_bit} · ${m.byte_order}`,
    }));
    return {
      id: pdu.id, name: pdu.name, kindLabel: "PDU", layer: "communication",
      domain: pdu.domain ?? undefined, owner: resolveEntityOwner(pdu, bundle),
      sourceFile: sourceLocation(pdu.source_file, pdu.source_span), status: problemStatus, details,
    };
  }
  for (const signal of bundle.model.interfaces) {
    const element = signal.data_elements?.find(e => e.id === entityId);
    if (!element) continue;
    const details = [{ label: "Signal", value: signal.id }];
    for (const { key, label } of DATA_ELEMENT_FIELD_LABELS) {
      const field = element[key];
      if (field != null) {
        details.push({ label, value: typeof field === "object" ? JSON.stringify(field) : String(field) });
      }
    }
    return {
      id: element.id, name: element.name, kindLabel: "DataElement", layer: "logical",
      domain: signal.domain ?? undefined, owner: resolveEntityOwner(signal, bundle),
      sourceFile: sourceLocation(signal.source_file, bundle.data_element_spans?.[element.id]),
      status: problemStatus, details,
    };
  }
  const iface = bundle.model.interfaces.find((item) => item.id === entityId);
  if (iface) {
    const route = bundle.budgets.network.routes[iface.id];
    const details: Array<{ label: string; value: string }> = [
      { label: "Interface Type", value: iface.kind === "signal" ? "Signal" : "Service" },
      { label: "Producer", value: iface.producer ?? "none" },
      { label: "Consumers", value: iface.consumers.length > 0 ? iface.consumers.join(", ") : "none" },
    ];
    if (iface.data_elements?.length) {
      details.push({ label: "DataElements", value: iface.data_elements.map(e => e.id).join(", ") });
    }
    let routeStatus: CheckStatus = "ok";
    if (route) {
      details.push({ label: "Routing Mode", value: route.kind.replace(/_/g, " ") });
      details.push({
        label: "Traffic Profile",
        value: `avg ${route.avg_mbps} Mbps · peak ${route.peak_mbps} Mbps`,
      });
      if (route.traversed_networks.length > 0) {
        details.push({ label: "Traversed Networks", value: route.traversed_networks.join(", ") });
        for (const netId of route.traversed_networks) {
          routeStatus = worstStatus(routeStatus, bundle.budgets.network.networks[netId]?.status);
        }
      }
      if (route.traversed_links.length > 0) {
        details.push({ label: "Traversed Links", value: route.traversed_links.join(", ") });
        for (const linkId of route.traversed_links) {
          routeStatus = worstStatus(routeStatus, bundle.budgets.network.links[linkId]?.status);
        }
      }
    }
    return {
      id: iface.id,
      name: iface.name,
      kindLabel: "Interface",
      layer: "logical",
      domain: iface.domain ?? undefined,
      owner: resolveEntityOwner(iface, bundle),
      sourceFile: iface.source_file,
      description: iface.description ?? undefined,
      status: worstStatus(problemStatus, routeStatus),
      details,
    };
  }

  for (const node of bundle.model.nodes) {
    if (node.id === entityId) {
      const computeUtil = bundle.budgets.compute.nodes[node.id];
      const feedingChannels = bundle.model.power_channels.filter((ch) =>
        ch.targets.includes(node.id),
      );
      const draw = node.power_draw[activePowerMode];
      const details: Array<{ label: string; value: string }> = [
        { label: "Hardware Kind", value: node.kind.replace(/_/g, " ") },
      ];
      if (node.parent_node) {
        details.push({ label: "Hosted In", value: node.parent_node });
      }
      const hostedSwitches = bundle.model.nodes.filter(
        (n) => n.parent_node === node.id,
      );
      if (hostedSwitches.length > 0) {
        details.push({
          label: "Integrated Switches",
          value: hostedSwitches.map((sw) => `${sw.name} (${sw.id})`).join(", "),
        });
      }
      if (node.ports && node.ports.length > 0) {
        details.push({
          label: "Communication Ports",
          value: node.ports
            .map(
              (p) =>
                `${p.name ?? p.id.toUpperCase()}${
                  p.phy
                    ? ` (${p.phy})`
                    : p.max_bandwidth_mbps != null
                      ? ` (${formatBandwidthLimit(p.max_bandwidth_mbps)})`
                      : ""
                }`,
            )
            .join(", "),
        });
      }
      if (node.voltage_v != null) {
        details.push({ label: "Nominal Voltage", value: `${node.voltage_v.toFixed(0)} V` });
      }
      if (draw) {
        const drawParts: string[] = [];
        if (draw.power_w != null) drawParts.push(`${draw.power_w.toFixed(2)} W`);
        if (draw.current_a != null) drawParts.push(`${draw.current_a.toFixed(3)} A`);
        if (drawParts.length > 0) {
          details.push({ label: `Power Draw (${activePowerMode})`, value: drawParts.join(" · ") });
        }
      }
      if (feedingChannels.length >= 2) {
        const hasShared = feedingChannels.some(
          (ch) => ch.share_ratio != null && ch.share_ratio < 1,
        );
        details.push({
          label: "Power Redundancy",
          value: hasShared
            ? `Dual-Fed Shared (${feedingChannels.map((c) => c.id).join(", ")})`
            : `N-1 Redundant (${feedingChannels.length} PowerChannels: ${feedingChannels.map((c) => c.id).join(", ")})`,
        });
      }
      if (node.partitions.length > 0) {
        details.push({
          label: "ComputePartitions",
          value: node.partitions.map((p) => p.id).join(", "),
        });
      }
      if (node.diagnostics) {
        const d = node.diagnostics;
        details.push({ label: "Diagnostic Role", value: d.role });
        if (d.doip) {
          const act = d.doip.routing_activation?.length
            ? ` · activation: ${d.doip.routing_activation.join(", ")}`
            : "";
          details.push({
            label: "DoIP",
            value: `${formatHexId(d.doip.logical_address)}${act}`,
          });
        }
        if (d.cantp) {
          const canParts = [
            d.cantp.physical_request_id != null
              ? `phys ${formatCanHex(d.cantp.physical_request_id)}`
              : null,
            d.cantp.functional_request_id != null
              ? `func ${formatCanHex(d.cantp.functional_request_id)}`
              : null,
            d.cantp.response_id != null
              ? `resp ${formatCanHex(d.cantp.response_id)}`
              : null,
          ].filter(Boolean);
          if (canParts.length) {
            details.push({ label: "CAN-TP", value: canParts.join(" · ") });
          }
        }
        if (d.uds?.services?.length) {
          details.push({ label: "UDS Services", value: d.uds.services.join(", ") });
        }
        if (d.uds?.sessions?.length) {
          details.push({ label: "UDS Sessions", value: d.uds.sessions.join(", ") });
        }
        if (d.uds?.security_levels?.length) {
          details.push({
            label: "UDS Security Levels",
            value: d.uds.security_levels.join(", "),
          });
        }
        if (d.reprogramming) {
          details.push({
            label: "Reprogramming Target",
            value: `${d.reprogramming.image_mb} MB · max ${d.reprogramming.max_time_min} min`,
          });
        }
        const reprogBudget = bundle.budgets.reprogramming?.nodes[node.id];
        if (reprogBudget) {
          const est =
            reprogBudget.estimated_time_min != null
              ? `${reprogBudget.estimated_time_min.toFixed(2)} / ${reprogBudget.max_time_min.toFixed(2)} min (${formatPct(reprogBudget.utilization_pct)})`
              : `n/a / ${reprogBudget.max_time_min.toFixed(2)} min`;
          const margin =
            reprogBudget.margin_min != null
              ? ` · margin ${reprogBudget.margin_min >= 0 ? "+" : ""}${reprogBudget.margin_min.toFixed(2)} min`
              : "";
          const bn = reprogBudget.bottleneck_id
            ? ` · via ${reprogBudget.bottleneck_id}${
                reprogBudget.bottleneck_mbps != null
                  ? ` (${formatBandwidthLimit(reprogBudget.bottleneck_mbps)})`
                  : ""
              }`
            : "";
          details.push({
            label: "Reprogramming Budget",
            value: `${est}${margin}${bn} · eff ${reprogBudget.efficiency}`,
          });
        }
        const diagRoutes = (bundle.resolved_diagnostic_routes ?? []).filter(
          (r) => r.target === node.id,
        );
        for (const dr of diagRoutes) {
          const pathText = dr.traversed_nodes.length
            ? dr.traversed_nodes.join(" → ")
            : `${dr.tester} → ${dr.target} (unrouted)`;
          details.push({
            label: dr.route_id ? `Diagnostic Path (${dr.route_id})` : "Diagnostic Path",
            value: `${pathText} [${dr.kind}]`,
          });
        }
      }

      const reprogStatus = bundle.budgets.reprogramming?.nodes[node.id]?.status;
      return {
        id: node.id,
        name: node.name,
        kindLabel: "Node",
        layer: "physical",
        domain: node.domain ?? undefined,
        owner: resolveEntityOwner(node, bundle),
        sourceFile: node.source_file,
        description: node.description ?? undefined,
        status: worstStatus(problemStatus, computeUtil?.status, reprogStatus),
        details,
        computeDimensions: computeUtil?.dimensions,
      };
    }

    const part = node.partitions.find((p) => p.id === entityId);
    if (part) {
      const partUtil = bundle.budgets.compute.nodes[node.id]?.partitions[part.id];
      return {
        id: part.id,
        name: part.name,
        kindLabel: "ComputePartition",
        layer: "physical",
        domain: node.domain ?? undefined,
        owner: resolveEntityOwner(node, bundle),
        sourceFile: node.source_file,
        description: part.description ?? undefined,
        status: worstStatus(problemStatus, partUtil?.status),
        details: [
          { label: "Parent Node", value: `${node.name} (${node.id})` },
          {
            label: "Peak Utilization",
            value: formatPct(partUtil?.max_utilization_pct),
          },
        ],
        computeDimensions: partUtil?.dimensions,
      };
    }
  }

  const net = bundle.model.networks.find((item) => item.id === entityId);
  if (net) {
    const util = bundle.budgets.network.networks[net.id];
    return {
      id: net.id,
      name: net.name,
      kindLabel: "Network",
      layer: "physical",
      domain: net.domain ?? undefined,
      owner: resolveEntityOwner(net, bundle),
      sourceFile: net.source_file,
      description: net.description ?? undefined,
      status: worstStatus(problemStatus, util?.status),
      details: [
        { label: "Technology", value: (net.technology ?? "network").replace(/_/g, " ") },
        {
          label: "Bandwidth Budget",
          value: util
            ? `${bandwidthRow(util.peak_mbps, util.max_bandwidth_mbps, true)} (${formatPct(util.peak_utilization_pct)})`
            : formatBandwidthLimit(net.max_bandwidth_mbps),
        },
        {
          label: "Routed Interfaces",
          value: util && util.interfaces.length > 0 ? util.interfaces.join(", ") : "none",
        },
      ],
    };
  }

  const link = bundle.model.links.find((item) => item.id === entityId);
  if (link) {
    const util = bundle.budgets.network.links[link.id];
    return {
      id: link.id,
      name: link.name,
      kindLabel: "Link",
      layer: "physical",
      domain: link.domain ?? undefined,
      owner: resolveEntityOwner(link, bundle),
      sourceFile: link.source_file,
      description: link.description ?? undefined,
      status: worstStatus(problemStatus, util?.status),
      details: [
        {
          label: "Endpoints",
          value: `${link.from_node}${link.from_port ? `.${link.from_port}` : ""} -> ${
            link.to_node
              ? `${link.to_node}${link.to_port ? `.${link.to_port}` : ""}`
              : (link.network ?? "?")
          }`,
        },
        {
          label: "Bandwidth Budget",
          value: util
            ? `${bandwidthRow(util.peak_mbps, util.max_bandwidth_mbps, true)} (${formatPct(util.peak_utilization_pct)})`
            : formatBandwidthLimit(link.max_bandwidth_mbps),
        },
      ],
    };
  }

  const rail = bundle.model.power_rails.find((item) => item.id === entityId);
  if (rail) {
    const util = bundle.budgets.power.rails[rail.id];
    const modeUtil = util?.modes[activePowerMode];
    const nonModeProblemStatus = getNonModePowerProblemStatus(bundle, rail.id);
    return {
      id: rail.id,
      name: rail.name,
      kindLabel: "PowerRail",
      layer: "physical",
      domain: rail.domain ?? undefined,
      owner: resolveEntityOwner(rail, bundle),
      sourceFile: rail.source_file,
      description: rail.description ?? undefined,
      status: worstStatus(nonModeProblemStatus, modeUtil?.status ?? util?.status),
      details: [
        { label: "Voltage", value: `${rail.voltage_v.toFixed(0)} V` },
        {
          label: `Load (${activePowerMode})`,
          value: modeUtil
            ? `${modeUtil.power_w.toFixed(2)} W${modeUtil.current_a != null ? ` · ${modeUtil.current_a.toFixed(3)} A` : ""} (${formatPct(modeUtil.utilization_pct)})`
            : "n/a",
        },
      ],
    };
  }

  const ch = bundle.model.power_channels.find((item) => item.id === entityId);
  if (ch) {
    const util = bundle.budgets.power.channels[ch.id];
    const modeUtil = util?.modes[activePowerMode];
    const details: Array<{ label: string; value: string }> = [
      { label: "Source", value: ch.source },
      { label: "Targets", value: ch.targets.join(", ") },
      {
        label: `Load (${activePowerMode})`,
        value: modeUtil
          ? `${modeUtil.power_w.toFixed(2)} W${modeUtil.current_a != null ? ` · ${modeUtil.current_a.toFixed(3)} A` : ""} (${formatPct(modeUtil.utilization_pct)})`
          : "n/a",
      },
    ];
    if (ch.efficiency != null && ch.efficiency < 1) {
      details.push({ label: "DC-DC Efficiency", value: `${(ch.efficiency * 100).toFixed(0)}%` });
    }
    if (ch.share_ratio != null) {
      details.push({ label: "Share Ratio", value: `${(ch.share_ratio * 100).toFixed(0)}%` });
    }
    const nonModeProblemStatus = getNonModePowerProblemStatus(bundle, ch.id);
    return {
      id: ch.id,
      name: ch.name,
      kindLabel: "PowerChannel",
      layer: "physical",
      domain: ch.domain ?? undefined,
      owner: resolveEntityOwner(ch, bundle),
      sourceFile: ch.source_file,
      description: ch.description ?? undefined,
      status: worstStatus(nonModeProblemStatus, modeUtil?.status ?? util?.status),
      details,
    };
  }

  const alloc = bundle.model.function_allocations.find((item) => item.id === entityId);
  if (alloc) {
    return {
      id: alloc.id,
      name: `${alloc.function} -> ${alloc.partition ? `${alloc.node}/${alloc.partition}` : alloc.node}`,
      kindLabel: "FunctionAllocation",
      layer: "allocation",
      domain: alloc.domain ?? undefined,
      owner: resolveEntityOwner(alloc, bundle),
      sourceFile: alloc.source_file,
      status: problemStatus,
      details: [
        { label: "LogicalFunction", value: alloc.function },
        { label: "Target Node", value: alloc.node },
        ...(alloc.partition ? [{ label: "ComputePartition", value: alloc.partition }] : []),
      ],
    };
  }

  const route = bundle.model.interface_routes.find((item) => item.id === entityId);
  if (route) {
    return {
      id: route.id,
      name: `${route.interface} Route`,
      kindLabel: "InterfaceRoute",
      layer: "allocation",
      domain: route.domain ?? undefined,
      owner: resolveEntityOwner(route, bundle),
      sourceFile: route.source_file,
      status: problemStatus,
      details: [
        { label: "Interface", value: route.interface },
        { label: "Explicit Path", value: route.path.join(" -> ") },
      ],
    };
  }

  const droute = bundle.model.diagnostic_routes?.find((item) => item.id === entityId);
  if (droute) {
    const targetNode = bundle.model.nodes.find((n) => n.id === droute.target);
    return {
      id: droute.id,
      name: `${droute.tester} → ${droute.target}`,
      kindLabel: "DiagnosticRoute",
      layer: "allocation",
      domain: droute.domain ?? targetNode?.domain ?? undefined,
      owner: resolveEntityOwner(droute, bundle),
      sourceFile: sourceLocation(droute.source_file, droute.source_span),
      status: problemStatus,
      details: [
        { label: "Tester", value: droute.tester },
        { label: "Target Node", value: droute.target },
        { label: "Explicit Path", value: droute.path.join(" -> ") },
      ],
    };
  }

  return null;
}

function partitionTraceIds(all: Set<string> | undefined, direct: string[] | undefined) {
  const directIds = direct ?? [];
  const directSet = new Set(directIds);
  const transitiveIds = all
    ? Array.from(all)
        .filter((id) => !directSet.has(id))
        .sort()
    : [];
  return { directIds, transitiveIds, total: directIds.length + transitiveIds.length };
}

function TraceabilitySection({
  title,
  emptyText,
  testIdPrefix,
  chipModifier,
  directIds,
  transitiveIds,
  total,
  model,
  onSelectEntity,
}: {
  title: string;
  emptyText: string;
  testIdPrefix: string;
  chipModifier: "upstream" | "downstream";
  directIds: string[];
  transitiveIds: string[];
  total: number;
  model: PagesModelBundle;
  onSelectEntity: (id: string) => void;
}) {
  const renderChip = (id: string) => (
    <button
      key={id}
      type="button"
      className={`arction-trace-chip arction-trace-chip--${chipModifier}`}
      onClick={() => onSelectEntity(id)}
    >
      <span className="arction-trace-chip__name">{findEntityLabel(model, id)}</span>
      <span className="arction-mono arction-trace-chip__id">{id}</span>
    </button>
  );

  return (
    <div className="arction-inspector__section" data-testid={testIdPrefix}>
      <h4>{title} ({total})</h4>
      {total === 0 ? (
        <p className="arction-muted arction-inspector__empty">{emptyText}</p>
      ) : (
        <>
          <div className="arction-trace-group" data-testid={`${testIdPrefix}-direct`}>
            <div className="arction-trace-group__label">Direct ({directIds.length})</div>
            <div className="arction-trace-chips">{directIds.map(renderChip)}</div>
          </div>
          {transitiveIds.length > 0 && (
            <details
              className="arction-trace-transitive"
              data-testid={`${testIdPrefix}-transitive`}
            >
              <summary className="arction-trace-group__label">
                Transitive ({transitiveIds.length})
              </summary>
              <div className="arction-trace-chips">{transitiveIds.map(renderChip)}</div>
            </details>
          )}
        </>
      )}
    </div>
  );
}

export function EntityInspectorDrawer({
  model,
  entityId,
  activePowerMode,
  traceChain,
  onSelectEntity,
  onClose,
  onJumpToYaml,
  authoringContent,
}: EntityInspectorDrawerProps) {
  const info = resolveInspectedEntity(model, entityId, activePowerMode);
  if (!info) {
    return null;
  }

  const problems = model.problems.filter((d) => d.entity_id === entityId);
  const upstream = partitionTraceIds(traceChain?.upstream, traceChain?.directUpstream);
  const downstream = partitionTraceIds(traceChain?.downstream, traceChain?.directDownstream);
  const relatedIds = traceChain ? traceChain.directRelated : [];
  const ownerTeam = info.owner
    ? model.model.teams.find((t) => t.id === info.owner)
    : undefined;

  return (
    <aside
      className="arction-inspector"
      data-testid="entity-inspector"
      data-entity-id={info.id}
      aria-label="Entity Inspector"
    >
      <div className="arction-inspector__header">
        <div className="arction-inspector__title-block">
          <div className="arction-inspector__badges">
            <span className="arction-inspector__kind">{info.kindLabel}</span>
            <span className={statusBadgeClass(info.status)}>{info.status}</span>
          </div>
          <h3>{info.name}</h3>
          <div className="arction-mono arction-muted arction-inspector__id">{info.id}</div>
        </div>
        <button
          type="button"
          className="arction-inspector__close"
          aria-label="Close inspector"
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <div className="arction-inspector__body">
        {authoringContent}
        <ProtocolDetails model={model} entityId={entityId} onSelectEntity={onSelectEntity} />
        {info.description && <p className="arction-inspector__desc">{info.description}</p>}

        <dl className="arction-inspector__meta">
          {info.domain && (
            <div>
              <dt>Domain</dt>
              <dd className="arction-mono">{info.domain}</dd>
            </div>
          )}
          {info.owner && (
            <div>
              <dt>Owner</dt>
              <dd>
                <span className="arction-mono">{info.owner}</span>
                {ownerTeam?.github_team ? ` (${ownerTeam.github_team})` : ""}
              </dd>
            </div>
          )}
          {info.sourceFile && (
            <div>
              <dt>Source File</dt>
              <dd className="arction-mono">
                <span>{info.sourceFile}</span>
                {onJumpToYaml && (
                  <button
                    type="button"
                    className="arction-inspector__yaml-btn"
                    onClick={onJumpToYaml}
                  >
                    View in YAML
                  </button>
                )}
              </dd>
            </div>
          )}
          {info.details.map((row) => (
            <div key={row.label}>
              <dt>{row.label}</dt>
              <dd className="arction-mono">{row.value}</dd>
            </div>
          ))}
        </dl>

        {info.computeDimensions && Object.keys(info.computeDimensions).length > 0 && (
          <div className="arction-inspector__section">
            <h4>Compute Utilization</h4>
            <div className="arction-dim-bars">
              {Object.entries(info.computeDimensions).map(([dimKey, dim]) => {
                const meta = COMPUTE_DIMENSION_LABELS[dimKey] ?? { label: dimKey, unit: "" };
                const pct = dim.utilization_pct ?? 0;
                return (
                  <div key={dimKey} className="arction-dim-bar">
                    <div className="arction-dim-bar__head">
                      <span>{meta.label}</span>
                      <span className="arction-mono">
                        {dim.demand.toFixed(1)}
                        {dim.capacity != null ? ` / ${dim.capacity.toFixed(1)}` : ""}{" "}
                        {meta.unit} ({formatPct(dim.utilization_pct)})
                      </span>
                    </div>
                    <div className="arction-dim-bar__track">
                      <div
                        className={`arction-dim-bar__fill arction-dim-bar__fill--${dim.status}`}
                        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {problems.length > 0 && (
          <div className="arction-inspector__section" data-testid="inspector-problems">
            <h4>Problems ({problems.length})</h4>
            <ul className="arction-problems-list">
              {problems.map((problem, idx) => (
                <li
                  key={`${problem.code}-${idx}`}
                  className={`arction-problem arction-problem--${problem.severity}`}
                >
                  <div className="arction-problem__head">
                    <span
                      className={statusBadgeClass(
                        problem.severity === "error" ? "error" : "warning",
                      )}
                    >
                      {problem.severity}
                    </span>
                    <span className="arction-mono">{problem.code}</span>
                  </div>
                  <p className="arction-problem__msg">{problem.message}</p>
                </li>
              ))}
            </ul>
          </div>
        )}

        <TraceabilitySection
          title="Upstream Dependencies"
          emptyText="No upstream dependencies."
          testIdPrefix="inspector-upstream"
          chipModifier="upstream"
          directIds={upstream.directIds}
          transitiveIds={upstream.transitiveIds}
          total={upstream.total}
          model={model}
          onSelectEntity={onSelectEntity}
        />

        <TraceabilitySection
          title="Downstream Impact"
          emptyText="No downstream impact."
          testIdPrefix="inspector-downstream"
          chipModifier="downstream"
          directIds={downstream.directIds}
          transitiveIds={downstream.transitiveIds}
          total={downstream.total}
          model={model}
          onSelectEntity={onSelectEntity}
        />

        {relatedIds.length > 0 && (
          <div className="arction-inspector__section" data-testid="inspector-related">
            <h4>Related Elements ({relatedIds.length})</h4>
            <div className="arction-trace-chips">
              {relatedIds.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="arction-trace-chip arction-trace-chip--related"
                  onClick={() => onSelectEntity(id)}
                >
                  <span className="arction-trace-chip__name">{findEntityLabel(model, id)}</span>
                  <span className="arction-mono arction-trace-chip__id">{id}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

function ProtocolDetails({model, entityId, onSelectEntity}: Pick<EntityInspectorDrawerProps,
  "model" | "entityId" | "onSelectEntity">) {
  const m = model.model;
  const iface = m.interfaces.find(i => i.id === entityId);
  const net = m.networks.find(n => n.id === entityId);
  const link = m.links.find(l => l.id === entityId);
  const ports = m.nodes.find(n => n.id === entityId)?.ports?.filter(p => p.ethernet || p.can_fd) ?? [];
  if (!iface && !net && !link && !ports.length) return null;
  const protocols = net ? [net] : link ? [link] : ports;
  const members = new Map<number, {node: string; port: string; mode: string}[]>();
  if (net?.ethernet) {
    for (const node of m.nodes) {
      for (const port of node.ports ?? []) {
        const eth = port.ethernet;
        if (!eth || (boundNetwork(m.links, node.id, port.id) ?? eth.vlan_network) !== net.id) continue;
        const add = (vid: number, mode: string) => {
          const list = members.get(vid) ?? [];
          list.push({node:node.id, port:port.id, mode});
          members.set(vid, list);
        };
        if (eth.pvid != null) add(eth.pvid, "Untagged");
        eth.tagged_vlans?.forEach(vid => add(vid, "Tagged"));
      }
    }
  }
  const budget = model.budgets.network;
  const vid = (i: typeof m.interfaces[number]) => i.vlan_id ?? budget.routes[i.id]?.vlan_id;
  const tags = (i: typeof m.interfaces[number]) => [
    vid(i) != null && `${i.vlan_id == null ? "Inferred " : ""}VLAN ${vid(i)}`,
    i.priority != null && `PCP ${i.priority}`,
    i.max_latency_ms != null && `Max latency ${i.max_latency_ms} ms`,
  ].filter(Boolean).join(" · ");
  return <section aria-label="Protocol & Timing Constraints" className="arction-inspector__section">
    <h4>Protocol &amp; Timing Constraints</h4>
    <small>Declarative only · no timing simulation</small>
    {iface && <p>{tags(iface) || "No declared constraints"}</p>}
    {protocols.map(p => {
      const fd = "can_fd" in p ? p.can_fd : undefined;
      const membership = ports.find(port => port.id === p.id)?.ethernet;
      const networkId = link?.network ?? boundNetwork(m.links, entityId, p.id) ?? membership?.vlan_network;
      const catalog = net ?? m.networks.find(n => n.id === networkId);
      const label = (vid: number) => vlanLabel(catalog, vid);
      const allowed = link?.ethernet?.allowed_vlans;
      const ids = net || link ? (budget.networks[p.id] ?? budget.links[p.id])?.interfaces :
        m.links.filter(l => (l.from_node === entityId && l.from_port === p.id) ||
          (l.to_node === entityId && l.to_port === p.id)).flatMap(l => budget.links[l.id]?.interfaces ?? []);
      return <div key={p.id}>
        <strong>{p.id} · {"technology" in p ? p.technology : p.ethernet ? "Ethernet" : "Link"}</strong>
        {fd && <p>CAN-FD arbitration {fd.arbitration_bitrate_kbps} kbps · data {fd.data_bitrate_kbps} kbps</p>}
        {net?.ethernet?.vlans.map(v =>
          <div key={v.id} role="group" aria-label={"VLAN " + label(v.id)}>
            <p>{formatVlanWithSubnet(v, v.id)}</p>
            {members.get(v.id)?.map(member =>
              <button type="button" className="arction-view-tab-btn" key={member.node + "." + member.port}
                onClick={() => onSelectEntity(member.node)}>
                {member.node}.{member.port} · {member.mode}
              </button>)}
          </div>)}
        {membership && catalog && <button type="button" className="arction-view-tab-btn"
          onClick={() => onSelectEntity(catalog.id)}>{catalog.name}</button>}
        {membership?.pvid != null && <p>Untagged (PVID) · {label(membership.pvid)}</p>}
        {!!membership?.tagged_vlans?.length && <p>Tagged · {membership.tagged_vlans.map(label).join(", ")}</p>}
        {allowed && <p>Allowed VLANs · {allowed.map(label).join(", ") || "None"}</p>}
        {p.ethernet?.queues?.map(q => <p key={q.id}>Queue {q.id}{q.name && ` · ${q.name}`}{q.vlan_id != null && ` · VLAN ${q.vlan_id}`}</p>)}
        {m.interfaces.filter(i => ids?.includes(i.id)).sort((a,b) =>
          (vid(a) ?? 0) - (vid(b) ?? 0) || (a.priority ?? 0) - (b.priority ?? 0)).map(i =>
          <button type="button" className="arction-view-tab-btn" key={i.id} onClick={() => onSelectEntity(i.id)}>
            {i.id} {tags(i)}
          </button>)}
      </div>;
    })}
  </section>;
}
