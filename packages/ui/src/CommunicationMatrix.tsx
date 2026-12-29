import { useEffect, useState } from "react";
import { isCanBusNetwork, isLinBusNetwork } from "./busProtocol";
import { isMulticastIp } from "./ipAddressing";
import { formatVlanWithSubnet } from "./vlan";
import type { IndexedEntity } from "./search";
import {
  isEthernetNetwork,
  type Frame,
  type PagesModelBundle,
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

type MatrixTab = "can" | "lin" | "socket";

const MATRIX_TABS: Array<{ id: MatrixTab; label: string }> = [
  { id: "can", label: "CAN/CAN-FD" },
  { id: "lin", label: "LIN" },
  { id: "socket", label: "Socket (UDP/TCP)" },
];

function dlc(bytes: number) {
  return [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64].indexOf(bytes);
}

function EndpointCell({ ep }: { ep: SocketEndpoint }) {
  const dynamic = ep.l4_port === "dynamic";
  const multicast = isMulticastIp(ep.ip);
  return (
    <div className="arction-socket-ep">
      <span>{ep.node}</span>
      <small>
        <span className="arction-mono">
          {ep.ip}:{ep.l4_port}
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

  useEffect(() => {
    if (!selected) return;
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
    }
  }, [
    selected,
    model.socket_connections,
    model.frames,
    model.schedule_tables,
    model.pdus,
    model.interfaces,
    bundle.budgets.network.routes,
  ]);
  const lin = tab === "lin";
  const networks = model.networks.filter((n) =>
    tab === "socket" ? isEthernetNetwork(n) : lin ? isLinBusNetwork(n) : isCanBusNetwork(n),
  );
  const active = networks.some((n) => n.id === network) ? network : "";
  const matches = (item: { id: string; network: string }) =>
    ids.has(item.id) && (!active || item.network === active);
  const frames = (model.frames ?? []).filter((f) => matches(f) && lin === ("frame_id" in f));
  const schedules = (model.schedule_tables ?? []).filter(matches);

  const sockets = (model.socket_connections ?? []).filter(
    (sc) => ids.has(sc.id) && socketMatchesNetworkId(sc, active, pdus, elements, bundle.budgets.network.routes),
  );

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
        {tab === "socket" ? (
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
