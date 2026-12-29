import type { SomeIpMethodKind, SomeIpTransport } from "@arction/ui";
import { fmtHex, parseSomeIpDraft, type SomeIpConfigDraft } from "./serviceBindingCodec";

export function SomeIpConfigField({
  value,
  busy,
  onChange,
}: {
  value: string;
  busy: boolean;
  onChange: (raw: string) => void;
}) {
  const draft = parseSomeIpDraft(value);
  const save = (next: SomeIpConfigDraft) => onChange(JSON.stringify(next));
  return (
    <fieldset className="arction-subitems arction-service-config" disabled={busy}>
      <legend>SOME/IP Configuration</legend>
      <div className="arction-socket-ep-row">
        <label>
          Service ID
          <input type="text" value={draft.service_id} onChange={(e) => save({ ...draft, service_id: e.target.value })} />
        </label>
        <label>
          Instance ID
          <input type="text" value={draft.instance_id} onChange={(e) => save({ ...draft, instance_id: e.target.value })} />
        </label>
        <label>
          Major Version
          <input type="number" min="0" max="255" value={draft.major_version} onChange={(e) => save({ ...draft, major_version: e.target.value })} />
        </label>
        <label>
          Minor Version
          <input type="number" min="0" value={draft.minor_version} onChange={(e) => save({ ...draft, minor_version: e.target.value })} />
        </label>
        <label>
          Transport
          <select value={draft.transport} onChange={(e) => save({ ...draft, transport: e.target.value as SomeIpTransport })}>
            <option value="udp">udp</option>
            <option value="tcp">tcp</option>
            <option value="both">both</option>
          </select>
        </label>
      </div>
      <div className="arction-socket-ep-row">
        <label>
          SD Multicast IP
          <input type="text" placeholder="224.244.224.245" value={draft.sd_multicast_ip} onChange={(e) => save({ ...draft, sd_multicast_ip: e.target.value })} />
        </label>
        <label>
          SD Port
          <input type="number" min="1" max="65535" placeholder="30490" value={draft.sd_port} onChange={(e) => save({ ...draft, sd_port: e.target.value })} />
        </label>
        <label>
          SD TTL (s)
          <input type="number" min="0" placeholder="3" value={draft.sd_ttl_s} onChange={(e) => save({ ...draft, sd_ttl_s: e.target.value })} />
        </label>
        <label>
          SD Initial Delay (ms)
          <input type="number" step="any" min="0" placeholder="100" value={draft.sd_initial_delay_ms} onChange={(e) => save({ ...draft, sd_initial_delay_ms: e.target.value })} />
        </label>
        <label>
          SD Cyclic Offer (ms)
          <input type="number" step="any" min="0" placeholder="1000" value={draft.sd_cyclic_offer_ms} onChange={(e) => save({ ...draft, sd_cyclic_offer_ms: e.target.value })} />
        </label>
      </div>

      <div className="arction-service-config__section">
        <strong>Methods (&lt; 0x8000)</strong>
        {draft.methods.map((m, i) => (
          <div key={i} className="arction-socket-ep-row">
            <label>
              Method {i + 1} ID
              <input type="text" value={m.id} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)) })} />
            </label>
            <label>
              Method {i + 1} Name
              <input type="text" value={m.name} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            </label>
            <label>
              Method {i + 1} Kind
              <select value={m.kind} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, kind: e.target.value as "" | SomeIpMethodKind } : x)) })}>
                <option value="">(default)</option>
                <option value="request_response">request_response</option>
                <option value="fire_and_forget">fire_and_forget</option>
              </select>
            </label>
            <label>
              Method {i + 1} Avg Mbps
              <input type="number" step="any" value={m.avg_mbps} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, avg_mbps: e.target.value } : x)) })} />
            </label>
            <label>
              Method {i + 1} Peak Mbps
              <input type="number" step="any" value={m.peak_mbps} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, peak_mbps: e.target.value } : x)) })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Method ${i + 1}`} onClick={() => save({ ...draft, methods: draft.methods.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          onClick={() =>
            save({
              ...draft,
              methods: [
                ...draft.methods,
                { id: fmtHex(draft.methods.length + 1), name: "", kind: "request_response", avg_mbps: "", peak_mbps: "" },
              ],
            })
          }
        >
          + Add Method
        </button>
      </div>

      <div className="arction-service-config__section">
        <strong>Events (≥ 0x8000)</strong>
        {draft.events.map((ev, i) => (
          <div key={i} className="arction-socket-ep-row">
            <label>
              Event {i + 1} ID
              <input type="text" value={ev.id} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)) })} />
            </label>
            <label>
              Event {i + 1} Name
              <input type="text" value={ev.name} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            </label>
            <label>
              Event {i + 1} Avg Mbps
              <input type="number" step="any" value={ev.avg_mbps} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, avg_mbps: e.target.value } : x)) })} />
            </label>
            <label>
              Event {i + 1} Peak Mbps
              <input type="number" step="any" value={ev.peak_mbps} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, peak_mbps: e.target.value } : x)) })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Event ${i + 1}`} onClick={() => save({ ...draft, events: draft.events.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          onClick={() =>
            save({
              ...draft,
              events: [...draft.events, { id: fmtHex(0x8001 + draft.events.length), name: "", avg_mbps: "", peak_mbps: "" }],
            })
          }
        >
          + Add Event
        </button>
      </div>

      <div className="arction-service-config__section">
        <strong>Fields</strong>
        {draft.fields.map((f, i) => (
          <div key={i} className="arction-socket-ep-row">
            <label>
              Field {i + 1} Name
              <input type="text" value={f.name} onChange={(e) => save({ ...draft, fields: draft.fields.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            </label>
            <label>
              Field {i + 1} Getter ID
              <input type="text" placeholder="0x0001" value={f.getter_id} onChange={(e) => save({ ...draft, fields: draft.fields.map((x, j) => (j === i ? { ...x, getter_id: e.target.value } : x)) })} />
            </label>
            <label>
              Field {i + 1} Setter ID
              <input type="text" placeholder="0x0002" value={f.setter_id} onChange={(e) => save({ ...draft, fields: draft.fields.map((x, j) => (j === i ? { ...x, setter_id: e.target.value } : x)) })} />
            </label>
            <label>
              Field {i + 1} Notifier ID
              <input type="text" placeholder="0x8002" value={f.notifier_id} onChange={(e) => save({ ...draft, fields: draft.fields.map((x, j) => (j === i ? { ...x, notifier_id: e.target.value } : x)) })} />
            </label>
            <label>
              Field {i + 1} Avg Mbps
              <input type="number" step="any" value={f.avg_mbps} onChange={(e) => save({ ...draft, fields: draft.fields.map((x, j) => (j === i ? { ...x, avg_mbps: e.target.value } : x)) })} />
            </label>
            <label>
              Field {i + 1} Peak Mbps
              <input type="number" step="any" value={f.peak_mbps} onChange={(e) => save({ ...draft, fields: draft.fields.map((x, j) => (j === i ? { ...x, peak_mbps: e.target.value } : x)) })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Field ${i + 1}`} onClick={() => save({ ...draft, fields: draft.fields.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          onClick={() =>
            save({
              ...draft,
              fields: [...draft.fields, { name: "", getter_id: "", setter_id: "", notifier_id: "", avg_mbps: "", peak_mbps: "" }],
            })
          }
        >
          + Add Field
        </button>
      </div>

      <div className="arction-service-config__section">
        <strong>Eventgroups</strong>
        {draft.eventgroups.map((eg, i) => (
          <div key={i} className="arction-socket-ep-row">
            <label>
              Group {i + 1} ID
              <input type="text" value={eg.id} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Name
              <input type="text" value={eg.name} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Events
              <input type="text" placeholder="0x8001" value={eg.events} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, events: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Multicast IP
              <input type="text" placeholder="239.10.0.1" value={eg.multicast_ip} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, multicast_ip: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Port
              <input type="number" min="1" max="65535" value={eg.multicast_port} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, multicast_port: e.target.value } : x)) })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Eventgroup ${i + 1}`} onClick={() => save({ ...draft, eventgroups: draft.eventgroups.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          onClick={() =>
            save({
              ...draft,
              eventgroups: [
                ...draft.eventgroups,
                { id: String(draft.eventgroups.length + 1), name: "", events: draft.events[0]?.id ?? "0x8001", multicast_ip: "", multicast_port: "" },
              ],
            })
          }
        >
          + Add Eventgroup
        </button>
      </div>
    </fieldset>
  );
}
