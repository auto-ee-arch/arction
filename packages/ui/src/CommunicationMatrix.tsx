import { useEffect, useState } from "react";
import { isCanBusNetwork, isLinBusNetwork } from "./busProtocol";
import { isMulticastIp } from "./ipAddressing";
import { formatVlanWithSubnet } from "./vlan";
import type { IndexedEntity } from "./search";
import {
  formatDdsQosSummary,
  formatHexId,
  formatMemberBandwidth,
} from "./communication/serviceFormat";
import {
  isEthernetNetwork,
  type DdsTopic,
  type DerivedDiagnosticCanRow,
  type DiagnosticCanIdKind,
  type Frame,
  type NodeEntity,
  type PagesModelBundle,
  type Problem,
  type ResolvedDiagnosticRoute,
  type ServiceBinding,
  type ServiceEndpoint,
  type SignalMapping,
  type SocketConnection,
  type SocketEndpoint,
} from "./types";

interface Props {
  bundle: PagesModelBundle;
  visible: IndexedEntity[];
  selected: string | null;
  onSelect: (id: string) => void;
}

type MatrixTab = "can" | "lin" | "socket" | "someip" | "dds" | "diagnostics";

const MATRIX_TABS: Array<{ id: MatrixTab; label: string }> = [
  { id: "can", label: "CAN/CAN-FD" },
  { id: "lin", label: "LIN" },
  { id: "socket", label: "Socket (UDP/TCP)" },
  { id: "someip", label: "SOME/IP" },
  { id: "dds", label: "DDS" },
  { id: "diagnostics", label: "Diagnostics" },
];

const DIAG_CAN_KIND_LABELS: Record<DiagnosticCanIdKind, string> = {
  physical_request: "Physical Request",
  functional_request: "Functional Request",
  response: "Response",
};

function formatCanHex(id: number): string {
  return `0x${id.toString(16).toUpperCase()}`;
}

function diagnosticNodeMatchesNetwork(
  node: NodeEntity,
  netId: string,
  routes: ResolvedDiagnosticRoute[],
  canRows: DerivedDiagnosticCanRow[],
  links: PagesModelBundle["model"]["links"],
): boolean {
  if (!netId) return true;
  if (canRows.some((r) => r.node_id === node.id && r.network_id === netId)) return true;
  if (
    routes.some(
      (r) =>
        (r.target === node.id || r.tester === node.id) &&
        r.traversed_networks.includes(netId),
    )
  ) {
    return true;
  }
  return links.some(
    (l) => l.network === netId && (l.from_node === node.id || l.to_node === node.id),
  );
}

function ProblemPills({ problems }: { problems: Problem[] }) {
  if (!problems.length) {
    return <span className="arction-matrix-pill arction-matrix-pill--ok">OK</span>;
  }
  return (
    <div className="arction-matrix-problems">
      {problems.map((p, i) => (
        <span
          key={`${p.code}:${i}`}
          title={p.message}
          className={`arction-matrix-pill arction-matrix-pill--${p.severity === "error" ? "err" : "warn"}`}
        >
          {p.code}
        </span>
      ))}
    </div>
  );
}

function serviceMatchesNetworkId(
  sb: ServiceBinding,
  netId: string,
  routes: PagesModelBundle["budgets"]["network"]["routes"],
): boolean {
  if (!netId) return true;
  if (sb.network) return sb.network === netId;
  return Boolean(routes[sb.interface]?.traversed_networks.includes(netId));
}

function dlc(bytes: number) {
  return [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64].indexOf(bytes);
}

function EndpointCell({ ep }: { ep: SocketEndpoint | ServiceEndpoint }) {
  const dynamic = ep.l4_port === "dynamic";
  const multicast = isMulticastIp(ep.ip);
  const serviceEp = "l4_protocol" in ep ? ep : null;
  return (
    <div className="arction-socket-ep">
      <span>
        {ep.node}
        {serviceEp?.major_version != null && (
          <span className="arction-matrix-pill">v{serviceEp.major_version}</span>
        )}
      </span>
      <small>
        <span className="arction-mono">
          {ep.ip}:{ep.l4_port}
          {serviceEp ? ` (${serviceEp.l4_protocol.toUpperCase()})` : ""}
        </span>
        {dynamic && <span className="arction-matrix-pill arction-matrix-pill--dyn">dynamic</span>}
        {multicast && <span className="arction-matrix-pill arction-matrix-pill--mcast">multicast</span>}
      </small>
    </div>
  );
}

function socketMatchesNetworkId(
  sc: SocketConnection,
  netId: string,
  pdus: Map<string, NonNullable<PagesModelBundle["model"]["pdus"]>[number]>,
  elements: Map<string, { s: PagesModelBundle["model"]["interfaces"][number]; e: NonNullable<PagesModelBundle["model"]["interfaces"][number]["data_elements"]>[number] }>,
  routes: PagesModelBundle["budgets"]["network"]["routes"],
): boolean {
  if (!netId) return true;
  if (sc.network) return sc.network === netId;
  for (const pduId of sc.pdus) {
    const pdu = pdus.get(pduId);
    for (const m of pdu?.mappings ?? []) {
      const sigId = m.element ? elements.get(m.element)?.s.id : m.interface;
      if (sigId && routes[sigId]?.traversed_networks.includes(netId)) {
        return true;
      }
    }
  }
  return false;
}

export function CommunicationMatrix({ bundle, visible, selected, onSelect }: Props) {
  const model = bundle.model;
  const ids = new Set(visible.map((e) => e.id));
  const [tab, setTab] = useState<MatrixTab>("can");
  const [network, setNetwork] = useState("");
  const pdus = new Map(model.pdus?.map((p) => [p.id, p]));
  const signals = new Map(model.interfaces.map((s) => [s.id, s]));
  const elements = new Map(
    model.interfaces.flatMap((s) => (s.data_elements ?? []).map((e) => [e.id, { s, e }] as const)),
  );
  const links = new Map(model.links.map((link) => [link.id, link]));
  const hosts = new Map(model.function_allocations.map((a) => [a.function, a.node]));
  const networksById = new Map(model.networks.map((n) => [n.id, n]));
  const problemsByEntity = new Map<string, Problem[]>();
  for (const p of bundle.problems) {
    if (!p.entity_id) continue;
    const list = problemsByEntity.get(p.entity_id) ?? [];
    list.push(p);
    problemsByEntity.set(p.entity_id, list);
  }

  useEffect(() => {
    if (!selected) return;
    const matchedService = model.service_bindings?.find((sb) => sb.id === selected);
    if (matchedService) {
      setTab(matchedService.protocol === "dds" ? "dds" : "someip");
      setNetwork((prev) =>
        prev && !serviceMatchesNetworkId(matchedService, prev, bundle.budgets.network.routes)
          ? ""
          : prev,
      );
      return;
    }
    const matchedSocket = model.socket_connections?.find((sc) => sc.id === selected);
    if (matchedSocket) {
      const pduMap = new Map(model.pdus?.map((p) => [p.id, p]));
      const elemMap = new Map(
        model.interfaces.flatMap((s) => (s.data_elements ?? []).map((e) => [e.id, { s, e }] as const)),
      );
      setTab("socket");
      setNetwork((prev) =>
        prev && !socketMatchesNetworkId(matchedSocket, prev, pduMap, elemMap, bundle.budgets.network.routes)
          ? ""
          : prev,
      );
      return;
    }
    const matchedFrame = model.frames?.find((f) => f.id === selected);
    if (matchedFrame) {
      setTab("frame_id" in matchedFrame ? "lin" : "can");
      setNetwork((prev) => (prev && matchedFrame.network !== prev ? "" : prev));
      return;
    }
    const matchedSchedule = model.schedule_tables?.find((st) => st.id === selected);
    if (matchedSchedule) {
      setTab("lin");
      setNetwork((prev) => (prev && matchedSchedule.network !== prev ? "" : prev));
      return;
    }
    const matchedDiagRoute = model.diagnostic_routes?.find((dr) => dr.id === selected);
    if (matchedDiagRoute) {
      setTab("diagnostics");
      return;
    }
    const matchedDiagNode = model.nodes.find((n) => n.id === selected && n.diagnostics);
    if (matchedDiagNode) {
      setTab("diagnostics");
    }
  }, [
    selected,
    model.service_bindings,
    model.socket_connections,
    model.frames,
    model.schedule_tables,
    model.diagnostic_routes,
    model.nodes,
    model.pdus,
    model.interfaces,
    bundle.budgets.network.routes,
  ]);
  const lin = tab === "lin";
  const ethernetTab = tab === "socket" || tab === "someip" || tab === "dds";
  const diagnosticsTab = tab === "diagnostics";
  const networks = diagnosticsTab
    ? model.networks
    : model.networks.filter((n) =>
        ethernetTab ? isEthernetNetwork(n) : lin ? isLinBusNetwork(n) : isCanBusNetwork(n),
      );
  const active = networks.some((n) => n.id === network) ? network : "";
  const matches = (item: { id: string; network: string }) =>
    ids.has(item.id) && (!active || item.network === active);
  const frames = (model.frames ?? []).filter((f) => matches(f) && lin === ("frame_id" in f));
  const schedules = (model.schedule_tables ?? []).filter(matches);

  const sockets = (model.socket_connections ?? []).filter(
    (sc) => ids.has(sc.id) && socketMatchesNetworkId(sc, active, pdus, elements, bundle.budgets.network.routes),
  );
  const someipBindings = (model.service_bindings ?? []).filter(
    (sb) =>
      sb.protocol === "someip" &&
      ids.has(sb.id) &&
      serviceMatchesNetworkId(sb, active, bundle.budgets.network.routes),
  );
  const ddsBindings = (model.service_bindings ?? []).filter(
    (sb) =>
      sb.protocol === "dds" &&
      ids.has(sb.id) &&
      serviceMatchesNetworkId(sb, active, bundle.budgets.network.routes),
  );
  const resolvedDiagRoutes = bundle.resolved_diagnostic_routes ?? [];
  const derivedDiagCanRows = bundle.derived_diagnostic_can_rows ?? [];
  const diagnosticNodes = model.nodes.filter(
    (n) =>
      n.diagnostics &&
      ids.has(n.id) &&
      diagnosticNodeMatchesNetwork(n, active, resolvedDiagRoutes, derivedDiagCanRows, model.links),
  );
  const visibleDiagCanRows = derivedDiagCanRows.filter(
    (r) => ids.has(r.node_id) && (!active || r.network_id === active),
  );
  const nodesById = new Map(model.nodes.map((n) => [n.id, n]));

  function row(frame: Frame, mapping?: SignalMapping, index = 0) {
    const target = mapping?.element ? elements.get(mapping.element) : undefined;
    const element = target?.e;
    const signal = target?.s ?? signals.get(mapping?.interface ?? "");
    const width = element?.length_bits ?? (signal?.payload_bytes ?? frame.length_bytes) * 8;
    const sender = "publisher" in frame ? frame.publisher : frame.transmitter;
    const receivers = new Set<string>();
    const route = signal && bundle.budgets.network.routes[signal.id];
    for (const id of route?.traversed_links ?? []) {
      const link = links.get(id);
      if (link?.network !== frame.network) continue;
      for (const node of [link.from_node, link.to_node]) {
        if (node && node !== sender) receivers.add(node);
      }
    }
    const code = dlc(frame.length_bytes);
    const can = "can_id" in frame ? frame : undefined;
    return (
      <tr
        key={frame.id + ":" + index}
        aria-selected={selected === frame.id}
        onClick={() => onSelect(frame.id)}
      >
        <td>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelect(frame.id);
            }}
          >
            {"can_id" in frame ? "0x" + frame.can_id.toString(16).toUpperCase() : frame.frame_id}
          </button>
          <small>{frame.name}</small>
        </td>
        <td>
          {frame.network}
          {can && (
            <small>
              {can.id_format} {can.fd ? "FD" : "CAN"} {can.brs && "· BRS"}
            </small>
          )}
        </td>
        <td>
          {!lin && (code < 0 ? "— / " : code + " / ")}
          {frame.length_bytes} B
        </td>
        {can && (
          <td>
            {can.send_type}
            <small>{can.cycle_ms != null && `${can.cycle_ms} ms`}</small>
          </td>
        )}
        <td>{sender}</td>
        <td>{[...receivers].join(", ") || "—"}</td>
        <td>
          {frame.pdu}
          <small>{pdus.get(frame.pdu)?.name}</small>
        </td>
        <td>
          {element?.name ?? signal?.name ?? mapping?.element ?? mapping?.interface ?? "—"}
          <small>{element?.id ?? signal?.id}</small>
        </td>
        <td>
          {mapping ? `${mapping.start_bit} / ${width} bits` : "—"}
          <small>{mapping?.byte_order}</small>
        </td>
        <td>
          {element
            ? `× ${element.factor ?? 1} ${(element.offset ?? 0) < 0 ? "−" : "+"} ${Math.abs(element.offset ?? 0)}`
            : "—"}
          {element && (
            <small>
              {element.min ?? "…"} – {element.max ?? "…"} {element.unit}
            </small>
          )}
        </td>
        <td>
          {signal?.consumers.map((id) => (
            <div key={id}>
              {id}
              <small>{hosts.get(id)}</small>
            </div>
          ))}
        </td>
      </tr>
    );
  }

  function socketRow(sc: SocketConnection, pduId?: string, mapping?: SignalMapping, index = 0) {
    const pdu = pduId ? pdus.get(pduId) : undefined;
    const target = mapping?.element ? elements.get(mapping.element) : undefined;
    const element = target?.e;
    const signal = target?.s ?? signals.get(mapping?.interface ?? "");
    const net = sc.network ? networksById.get(sc.network) : undefined;
    const vlan =
      sc.vlan_id != null
        ? net?.ethernet?.vlans.find((v) => v.id === sc.vlan_id)
        : undefined;
    const pduSize = pdu
      ? pdu.length_kind === "variable"
        ? `variable (max ${pdu.max_length_bytes ?? "?"} B)`
        : `${pdu.length_bytes ?? "?"} B`
      : "—";
    const tcpMeta =
      sc.protocol === "tcp" && sc.tcp
        ? [
            sc.tcp.role,
            sc.tcp.connection,
            sc.tcp.overhead_factor != null ? `×${sc.tcp.overhead_factor}` : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : "";
    return (
      <tr
        key={`${sc.id}:${pduId ?? "none"}:${index}`}
        aria-selected={selected === sc.id}
        onClick={() => onSelect(sc.id)}
      >
        <td>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelect(sc.id);
            }}
          >
            {sc.name}
          </button>
          <small>{sc.id}</small>
        </td>
        <td>
          <strong>{sc.protocol.toUpperCase()}</strong>
          {tcpMeta && <small>{tcpMeta}</small>}
        </td>
        <td>
          {sc.network ?? "—"}
          <small>
            {sc.vlan_id != null
              ? formatVlanWithSubnet(vlan, sc.vlan_id)
              : "Untagged"}
            {sc.priority != null && ` · PCP ${sc.priority}`}
          </small>
        </td>
        <td>
          <EndpointCell ep={sc.provider} />
        </td>
        <td>
          {sc.consumers.map((ep, i) => (
            <EndpointCell key={`${ep.node}:${ep.ip}:${ep.l4_port}:${i}`} ep={ep} />
          ))}
        </td>
        <td>
          {pduId ?? "—"}
          <small>{pdu ? `${pdu.name} · ${pduSize}` : ""}</small>
        </td>
        <td>
          {element?.name ?? signal?.name ?? mapping?.element ?? mapping?.interface ?? "—"}
          <small>
            {element
              ? `${element.id} · bit ${mapping?.start_bit ?? 0} (${element.length_bits} bits)`
              : signal
                ? signal.avg_mbps != null && signal.peak_mbps != null
                  ? `${signal.id} · ${signal.avg_mbps}/${signal.peak_mbps} Mbps`
                  : signal.id
                : ""}
          </small>
        </td>
        <td>
          {signal?.consumers.map((id) => (
            <div key={id}>
              {id}
              <small>{hosts.get(id)}</small>
            </div>
          )) ?? "—"}
        </td>
      </tr>
    );
  }

  function someipRows(sb: ServiceBinding) {
    const s = sb.someip;
    const net = sb.network ? networksById.get(sb.network) : undefined;
    const vlan = sb.vlan_id != null ? net?.ethernet?.vlans.find((v) => v.id === sb.vlan_id) : undefined;
    const iface = signals.get(sb.interface);
    const sbProblems = problemsByEntity.get(sb.id) ?? [];
    const sdSummary = s?.sd
      ? [
          s.sd.multicast_ip ? `SD ${s.sd.multicast_ip}${s.sd.port ? `:${s.sd.port}` : ""}` : "SD",
          s.sd.ttl_s != null ? `TTL ${s.sd.ttl_s}s` : null,
        ].filter(Boolean).join(" · ")
      : "";

    type MemberEntry = { label: string; detail: string; eventIds: number[] };
    const members: MemberEntry[] = [];
    for (const m of s?.methods ?? []) {
      const bw = formatMemberBandwidth(m.avg_mbps, m.peak_mbps);
      members.push({
        label: `Method ${formatHexId(m.id)} · ${m.name}`,
        detail: `${m.kind ?? "request_response"}${bw}`,
        eventIds: [],
      });
    }
    for (const ev of s?.events ?? []) {
      const bw = formatMemberBandwidth(ev.avg_mbps, ev.peak_mbps);
      members.push({
        label: `Event ${formatHexId(ev.id)} · ${ev.name}`,
        detail: `event${bw}`,
        eventIds: [ev.id],
      });
    }
    for (const f of s?.fields ?? []) {
      const idsText = [
        f.getter_id != null ? `get ${formatHexId(f.getter_id)}` : null,
        f.setter_id != null ? `set ${formatHexId(f.setter_id)}` : null,
        f.notifier_id != null ? `notify ${formatHexId(f.notifier_id)}` : null,
      ].filter(Boolean).join(", ");
      const bw = formatMemberBandwidth(f.avg_mbps, f.peak_mbps);
      members.push({
        label: `Field · ${f.name}`,
        detail: `${idsText}${bw}`,
        eventIds: f.notifier_id != null ? [f.notifier_id] : [],
      });
    }
    const rows = members.length ? members : [{ label: "—", detail: "", eventIds: [] }];

    return rows.map((member, index) => {
      const matchingGroups = (s?.eventgroups ?? []).filter((eg) =>
        member.eventIds.length ? member.eventIds.some((id) => eg.events.includes(id)) : !members.length,
      );
      return (
        <tr
          key={`${sb.id}:someip:${index}`}
          aria-selected={selected === sb.id}
          onClick={() => onSelect(sb.id)}
        >
          <td>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSelect(sb.id);
              }}
            >
              {sb.name}
            </button>
            <small>{sb.id}</small>
          </td>
          <td>
            <span className="arction-mono">
              {s ? `${formatHexId(s.service_id)} / ${formatHexId(s.instance_id)}` : "—"}
            </span>
            {s && (
              <small>
                v{s.major_version}.{s.minor_version} · {s.transport.toUpperCase()}
              </small>
            )}
          </td>
          <td>
            {iface?.name ?? sb.interface}
            <small>
              {sb.network ?? "—"}
              {sb.vlan_id != null ? ` · ${formatVlanWithSubnet(vlan, sb.vlan_id)}` : ""}
              {sdSummary ? ` · ${sdSummary}` : ""}
            </small>
          </td>
          <td>
            <EndpointCell ep={sb.provider} />
          </td>
          <td>
            {sb.consumers.map((ep, i) => (
              <EndpointCell key={`${ep.node}:${ep.ip}:${ep.l4_port}:${i}`} ep={ep} />
            ))}
          </td>
          <td>
            {member.label}
            {member.detail && <small>{member.detail}</small>}
          </td>
          <td>
            {matchingGroups.length
              ? matchingGroups.map((eg) => (
                  <div key={eg.id}>
                    {formatHexId(eg.id)} · {eg.name}
                    {eg.multicast_ip && (
                      <small className="arction-mono">
                        {eg.multicast_ip}
                        {eg.multicast_port ? `:${eg.multicast_port}` : ""}
                      </small>
                    )}
                  </div>
                ))
              : "—"}
          </td>
          <td>
            <ProblemPills problems={sbProblems} />
          </td>
        </tr>
      );
    });
  }

  function ddsRow(sb: ServiceBinding, topic?: DdsTopic, index = 0) {
    const net = sb.network ? networksById.get(sb.network) : undefined;
    const vlan = sb.vlan_id != null ? net?.ethernet?.vlans.find((v) => v.id === sb.vlan_id) : undefined;
    const iface = signals.get(sb.interface);
    const sbProblems = problemsByEntity.get(sb.id) ?? [];
    const bw = topic ? formatMemberBandwidth(topic.avg_mbps, topic.peak_mbps) : "";
    return (
      <tr
        key={`${sb.id}:dds:${topic?.name ?? index}`}
        aria-selected={selected === sb.id}
        onClick={() => onSelect(sb.id)}
      >
        <td>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelect(sb.id);
            }}
          >
            {sb.name}
          </button>
          <small>{sb.id}</small>
        </td>
        <td>
          <strong>Domain {sb.dds?.domain_id ?? "—"}</strong>
          {topic && (
            <small>
              {topic.name} ({topic.type_name}){bw}
            </small>
          )}
        </td>
        <td>
          {iface?.name ?? sb.interface}
          <small>
            {sb.network ?? "—"}
            {sb.vlan_id != null ? ` · ${formatVlanWithSubnet(vlan, sb.vlan_id)}` : ""}
          </small>
        </td>
        <td>
          <EndpointCell ep={sb.provider} />
        </td>
        <td>
          {sb.consumers.map((ep, i) => (
            <EndpointCell key={`${ep.node}:${ep.ip}:${ep.l4_port}:${i}`} ep={ep} />
          ))}
        </td>
        <td>{topic ? formatDdsQosSummary(topic.qos) : "—"}</td>
        <td>
          {topic?.readers?.length
            ? topic.readers.map((r, i) => (
                <div key={`${r.node}:${i}`}>
                  <strong>{r.node}</strong>
                  <small>{formatDdsQosSummary(r.qos)}</small>
                </div>
              ))
            : "—"}
        </td>
        <td>
          <ProblemPills problems={sbProblems} />
        </td>
      </tr>
    );
  }

  function diagnosticNodeRow(node: NodeEntity) {
    const diag = node.diagnostics!;
    const nodeRoutes = resolvedDiagRoutes.filter((r) => r.target === node.id);
    const testerTargets = resolvedDiagRoutes.filter((r) => r.tester === node.id);
    const relatedIds = new Set<string>([node.id]);
    for (const r of nodeRoutes) {
      if (r.route_id) relatedIds.add(r.route_id);
      for (const hop of r.translation_nodes ?? []) relatedIds.add(hop);
    }
    const diagProblems = bundle.problems.filter(
      (p) =>
        p.entity_id != null &&
        relatedIds.has(p.entity_id) &&
        (p.code.includes("diagnostic") || p.code.includes("doip")),
    );
    const cantpParts = diag.cantp
      ? [
          diag.cantp.physical_request_id != null
            ? `Phys ${formatCanHex(diag.cantp.physical_request_id)}`
            : null,
          diag.cantp.functional_request_id != null
            ? `Func ${formatCanHex(diag.cantp.functional_request_id)}`
            : null,
          diag.cantp.response_id != null
            ? `Resp ${formatCanHex(diag.cantp.response_id)}`
            : null,
        ].filter((v): v is string => v != null)
      : [];
    const udsSummary = [
      diag.uds?.services?.length ? `Services: ${diag.uds.services.join(", ")}` : null,
      diag.uds?.sessions?.length ? `Sessions: ${diag.uds.sessions.join(", ")}` : null,
      diag.uds?.security_levels?.length
        ? `Security: ${diag.uds.security_levels.join(", ")}`
        : null,
    ].filter((v): v is string => v != null);

    return (
      <tr
        key={node.id}
        aria-selected={selected === node.id}
        onClick={() => onSelect(node.id)}
      >
        <td>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelect(node.id);
            }}
          >
            {node.name}
          </button>
          <small>{node.id}</small>
        </td>
        <td>
          <span className="arction-matrix-pill">{diag.role}</span>
        </td>
        <td>
          {diag.doip ? (
            <>
              <span className="arction-mono">{formatHexId(diag.doip.logical_address)}</span>
              {diag.doip.routing_activation?.length ? (
                <small>{diag.doip.routing_activation.join(", ")}</small>
              ) : null}
            </>
          ) : (
            "—"
          )}
        </td>
        <td>
          {cantpParts.length ? (
            <span className="arction-mono">{cantpParts.join(" · ")}</span>
          ) : (
            "—"
          )}
        </td>
        <td>
          {udsSummary.length ? (
            udsSummary.map((line, idx) => <div key={idx}>{line}</div>)
          ) : (
            "—"
          )}
        </td>
        <td>
          {diag.role === "tester" ? (
            <span>Initiator ({testerTargets.length} targets)</span>
          ) : nodeRoutes.length ? (
            nodeRoutes.map((r, idx) => (
              <div key={`${r.tester}:${r.target}:${idx}`}>
                <span>
                  {r.traversed_nodes.length
                    ? r.traversed_nodes.join(" → ")
                    : `${r.tester} → ${r.target}`}
                </span>{" "}
                <span className="arction-matrix-pill">{r.kind}</span>
                {r.route_id && (
                  <>
                    {" "}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect(r.route_id!);
                      }}
                    >
                      {r.route_id}
                    </button>
                  </>
                )}
                {(r.translation_nodes?.length ?? 0) > 0 && (
                  <small>translation: {r.translation_nodes!.join(", ")}</small>
                )}
              </div>
            ))
          ) : (
            "—"
          )}
        </td>
        <td>
          <ProblemPills problems={diagProblems} />
        </td>
      </tr>
    );
  }

  return (
    <div className="arction-matrix">
      <div className="arction-subbar" role="tablist" aria-label="Matrix protocol">
        {MATRIX_TABS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`arction-view-tab-btn${tab === id ? " arction-view-tab-btn--active" : ""}`}
            onClick={() => {
              setTab(id);
              setNetwork("");
            }}
          >
            {label}
          </button>
        ))}
        <select aria-label="Matrix Network" value={active} onChange={(e) => setNetwork(e.target.value)}>
          <option value="">All Networks</option>
          {networks.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}
            </option>
          ))}
        </select>
      </div>
      <div className="arction-matrix-scroll">
        {tab === "diagnostics" ? (
          <>
            <table aria-label="Diagnostic Nodes">
              <thead>
                <tr>
                  {[
                    "Node",
                    "Diagnostic Role",
                    "DoIP Address / Activation",
                    "CAN-TP IDs",
                    "UDS Capabilities",
                    "Resolved Tester → Target Paths",
                    "Status",
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>{diagnosticNodes.map((n) => diagnosticNodeRow(n))}</tbody>
            </table>
            {!diagnosticNodes.length && <p>No matching diagnostic Nodes.</p>}
            <table aria-label="Derived UDS CAN-TP Rows">
              <thead>
                <tr>
                  {["CAN ID", "Kind", "Network", "Target Node", "Status"].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleDiagCanRows.map((r, i) => {
                  const targetNode = nodesById.get(r.node_id);
                  const hexId = formatCanHex(r.can_id);
                  const rowProblems = (problemsByEntity.get(r.node_id) ?? []).filter(
                    (p) =>
                      p.code === "diagnostic_can_id_collision" &&
                      p.message.includes(hexId),
                  );
                  return (
                    <tr
                      key={`${r.network_id}:${r.node_id}:${r.kind}:${r.can_id}:${i}`}
                      aria-selected={selected === r.node_id}
                      onClick={() => onSelect(r.node_id)}
                    >
                      <td>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect(r.node_id);
                          }}
                        >
                          {hexId}
                        </button>
                      </td>
                      <td>{DIAG_CAN_KIND_LABELS[r.kind]}</td>
                      <td>{r.network_id}</td>
                      <td>
                        {targetNode?.name ?? r.node_id}
                        <small>{r.node_id}</small>
                      </td>
                      <td>
                        <ProblemPills problems={rowProblems} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!visibleDiagCanRows.length && <p>No derived UDS CAN-TP rows.</p>}
          </>
        ) : tab === "someip" ? (
          <>
            <table aria-label="SOME/IP ServiceBindings">
              <thead>
                <tr>
                  {[
                    "Service",
                    "Service / Instance",
                    "Interface / Network",
                    "Provider",
                    "Consumers",
                    "Member",
                    "Eventgroups",
                    "Status",
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>{someipBindings.flatMap((sb) => someipRows(sb))}</tbody>
            </table>
            {!someipBindings.length && <p>No matching SOME/IP ServiceBindings.</p>}
          </>
        ) : tab === "dds" ? (
          <>
            <table aria-label="DDS ServiceBindings">
              <thead>
                <tr>
                  {[
                    "Service",
                    "Domain / Topic",
                    "Interface / Network",
                    "Provider",
                    "Consumers",
                    "Writer QoS",
                    "Reader QoS",
                    "Status",
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ddsBindings.flatMap((sb) =>
                  sb.dds?.topics.length
                    ? sb.dds.topics.map((topic, i) => ddsRow(sb, topic, i))
                    : [ddsRow(sb)],
                )}
              </tbody>
            </table>
            {!ddsBindings.length && <p>No matching DDS ServiceBindings.</p>}
          </>
        ) : tab === "socket" ? (
          <>
            <table aria-label="SocketConnections">
              <thead>
                <tr>
                  {[
                    "Socket",
                    "Protocol",
                    "Network / VLAN",
                    "Provider",
                    "Consumers",
                    "PDU",
                    "Signal",
                    "End-to-End",
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sockets.flatMap((sc) => {
                  if (!sc.pdus.length) return [socketRow(sc)];
                  return sc.pdus.flatMap((pduId) => {
                    const mappings = pdus.get(pduId)?.mappings;
                    return mappings?.length
                      ? mappings.map((m, i) => socketRow(sc, pduId, m, i))
                      : [socketRow(sc, pduId)];
                  });
                })}
              </tbody>
            </table>
            {!sockets.length && <p>No matching SocketConnections.</p>}
          </>
        ) : (
          <>
            <table aria-label="Frames">
              <thead>
                <tr>
                  {[
                    ...(lin
                      ? ["LIN ID", "Network", "Length", "Publisher"]
                      : ["CAN ID", "Network", "DLC / Length", "Send type", "Transmitter"]),
                    "Bus receivers",
                    "PDU",
                    "Signal",
                    "Start / Length",
                    "Scaling / Range",
                    "Consumers",
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {frames.map((frame) => {
                  const mappings = pdus.get(frame.pdu)?.mappings;
                  return mappings?.length ? mappings.map((m, i) => row(frame, m, i)) : row(frame);
                })}
              </tbody>
            </table>
            {!frames.length && <p>No matching frames.</p>}
            {lin && (
              <table aria-label="LIN ScheduleTables">
                <thead>
                  <tr>
                    {["ScheduleTable", "Network", "Cycle", "Slot", "Frame", "Delay"].map((h) => (
                      <th key={h}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {schedules.map((t) => {
                    const cycle = t.slots.reduce((sum, s) => sum + s.delay_ms, 0);
                    return (t.slots.length ? t.slots : [null]).map((slot, i) => (
                      <tr
                        key={t.id + ":" + i}
                        aria-selected={selected === t.id}
                        onClick={() => onSelect(t.id)}
                      >
                        <td>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelect(t.id);
                            }}
                          >
                            {t.name}
                          </button>
                        </td>
                        <td>{t.network}</td>
                        <td>{Number(cycle.toFixed(6))} ms</td>
                        <td>{slot ? i + 1 : "—"}</td>
                        <td>{slot?.frame}</td>
                        <td>{slot && `${slot.delay_ms} ms`}</td>
                      </tr>
                    ));
                  })}
                </tbody>
              </table>
            )}
            {lin && !schedules.length && <p>No matching ScheduleTables.</p>}
          </>
        )}
      </div>
    </div>
  );
}
