import type { NodeEntity } from "@arction/ui";
import type { AddressingLiveHints } from "./addressingHints";
import {
  parseConsumersDraft,
  parseEndpointDraft,
  type ServiceEndpointDraft,
} from "./serviceBindingCodec";

export * from "./serviceBindingCodec";
export { computeServiceBindingLiveHints } from "./serviceBindingHints";
export { SomeIpConfigField } from "./SomeIpConfigField";
export { DdsConfigField } from "./DdsConfigField";

function ServiceEndpointRow({
  label,
  draft,
  nodes,
  allowDynamic,
  isSomeip,
  busy,
  onChange,
  onRemove,
}: {
  label: string;
  draft: ServiceEndpointDraft;
  nodes: NodeEntity[];
  allowDynamic: boolean;
  isSomeip: boolean;
  busy: boolean;
  onChange: (next: ServiceEndpointDraft) => void;
  onRemove?: () => void;
}) {
  return (
    <div className="arction-socket-ep-row">
      <label>
        {label} Node
        <select value={draft.node} disabled={busy} onChange={(e) => onChange({ ...draft, node: e.target.value })}>
          <option value="">Select Node</option>
          {draft.node && !nodes.some((n) => n.id === draft.node) && (
            <option value={draft.node}>{draft.node} (missing)</option>
          )}
          {nodes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} ({n.id})
            </option>
          ))}
        </select>
      </label>
      <label>
        {label} IP
        <input type="text" disabled={busy} placeholder="10.10.0.10" value={draft.ip} onChange={(e) => onChange({ ...draft, ip: e.target.value })} />
      </label>
      <label>
        {label} Port
        <input type="text" disabled={busy} placeholder={allowDynamic ? "30510 or dynamic" : "30510"} value={draft.l4_port} onChange={(e) => onChange({ ...draft, l4_port: e.target.value })} />
      </label>
      <label>
        {label} L4
        <select value={draft.l4_protocol} disabled={busy} onChange={(e) => onChange({ ...draft, l4_protocol: e.target.value === "tcp" ? "tcp" : "udp" })}>
          <option value="udp">udp</option>
          <option value="tcp">tcp</option>
        </select>
      </label>
      {isSomeip && (
        <label>
          {label} Major Ver
          <input type="number" min="0" max="255" disabled={busy} placeholder="auto" value={draft.major_version} onChange={(e) => onChange({ ...draft, major_version: e.target.value })} />
        </label>
      )}
      {(allowDynamic || onRemove) && (
        <div className="arction-socket-ep-row__actions">
          {allowDynamic && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              disabled={busy}
              onClick={() => onChange({ ...draft, l4_port: draft.l4_port.trim() === "dynamic" ? "" : "dynamic" })}
            >
              {draft.l4_port.trim() === "dynamic" ? "Fixed" : "Dynamic"}
            </button>
          )}
          {onRemove && (
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove ${label}`} disabled={busy} onClick={onRemove}>
              ×
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ServiceProviderField({
  value,
  nodes,
  isSomeip,
  busy,
  hints,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  isSomeip: boolean;
  busy: boolean;
  hints?: AddressingLiveHints;
  onChange: (raw: string) => void;
}) {
  const draft = parseEndpointDraft(value);
  return (
    <fieldset className="arction-subitems arction-socket-endpoints" disabled={busy}>
      <legend>Provider Endpoint</legend>
      <ServiceEndpointRow
        label="Provider"
        draft={draft}
        nodes={nodes}
        allowDynamic={false}
        isSomeip={isSomeip}
        busy={busy}
        onChange={(next) => onChange(JSON.stringify(next))}
      />
      {hints?.notes.map((note, i) => (
        <small key={`note-${i}`} className="arction-muted">
          {note}
        </small>
      ))}
      {hints?.errors.map((err, i) => (
        <div key={`err-${i}`} role="alert" className="arction-authoring-error">
          {err}
        </div>
      ))}
    </fieldset>
  );
}

export function ServiceConsumersField({
  value,
  nodes,
  isSomeip,
  busy,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  isSomeip: boolean;
  busy: boolean;
  onChange: (raw: string) => void;
}) {
  const list = parseConsumersDraft(value);
  const save = (next: ServiceEndpointDraft[]) => onChange(JSON.stringify(next));
  return (
    <fieldset className="arction-subitems arction-socket-endpoints" disabled={busy}>
      <legend>Consumer Endpoints</legend>
      {list.map((ep, i) => (
        <ServiceEndpointRow
          key={i}
          label={`Consumer ${i + 1}`}
          draft={ep}
          nodes={nodes}
          allowDynamic={true}
          isSomeip={isSomeip}
          busy={busy}
          onChange={(next) => save(list.map((item, idx) => (idx === i ? next : item)))}
          onRemove={() => save(list.filter((_, idx) => idx !== i))}
        />
      ))}
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
        disabled={busy}
        onClick={() =>
          save([
            ...list,
            { node: nodes[0]?.id ?? "", ip: "", l4_port: "dynamic", l4_protocol: "udp", major_version: "" },
          ])
        }
      >
        + Add Consumer Endpoint
      </button>
    </fieldset>
  );
}
