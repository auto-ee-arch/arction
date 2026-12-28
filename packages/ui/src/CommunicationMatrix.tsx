import { useState } from "react";
import { isCanBusNetwork, isLinBusNetwork } from "./busProtocol";
import type { IndexedEntity } from "./search";
import type { Frame, PagesModelBundle, SignalMapping } from "./types";

interface Props {
  bundle: PagesModelBundle;
  visible: IndexedEntity[];
  selected: string | null;
  onSelect: (id: string) => void;
}

function dlc(bytes: number) {
  return [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64].indexOf(bytes);
}

export function CommunicationMatrix({ bundle, visible, selected, onSelect }: Props) {
  const model = bundle.model;
  const ids = new Set(visible.map((e) => e.id));
  const [lin, setLin] = useState(false);
  const [network, setNetwork] = useState("");
  const networks = model.networks.filter((n) => (lin ? isLinBusNetwork(n) : isCanBusNetwork(n)));
  const active = networks.some((n) => n.id === network) ? network : "";
  const matches = (item: { id: string; network: string }) =>
    ids.has(item.id) && (!active || item.network === active);
  const frames = (model.frames ?? []).filter((f) => matches(f) && lin === ("frame_id" in f));
  const schedules = (model.schedule_tables ?? []).filter(matches);
  const pdus = new Map(model.pdus?.map((p) => [p.id, p]));
  const signals = new Map(model.interfaces.map((s) => [s.id, s]));
  const elements = new Map(
    model.interfaces.flatMap((s) => (s.data_elements ?? []).map((e) => [e.id, { s, e }] as const)),
  );
  const links = new Map(model.links.map(link => [link.id, link]));
  const hosts = new Map(model.function_allocations.map((a) => [a.function, a.node]));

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
          {element ? `× ${element.factor ?? 1} ${(element.offset ?? 0) < 0 ? "−" : "+"} ${Math.abs(element.offset ?? 0)}` : "—"}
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

  return (
    <div className="arction-matrix">
      <div className="arction-subbar" role="tablist" aria-label="Bus protocol">
        {["CAN/CAN-FD", "LIN"].map((label, i) => (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={lin === !!i}
            className={`arction-view-tab-btn${lin === !!i ? " arction-view-tab-btn--active" : ""}`}
            onClick={() => {
              setLin(!!i);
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
                  <tr key={t.id + ":" + i} aria-selected={selected === t.id} onClick={() => onSelect(t.id)}>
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
      </div>
    </div>
  );
}
