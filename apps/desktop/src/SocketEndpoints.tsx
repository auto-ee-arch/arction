import {
  parseIp,
  type NodeEntity,
  type PagesModelBundle,
  type SocketEndpoint,
} from "@arction/ui";
import {
  checkEndpointAddressing,
  collectAddressingIndex,
  resolveEffectiveSocketVlan,
  resolveVlanNetwork,
  type AddressingLiveHints,
} from "./addressingHints";

export type SocketLiveHints = AddressingLiveHints;
export { resolveEffectiveSocketVlan };

export interface SocketEndpointDraft {
  node: string;
  ip: string;
  l4_port: string;
}

export function encodeEndpoint(ep?: SocketEndpoint | null): string {
  return JSON.stringify({
    node: ep?.node ?? "",
    ip: ep?.ip ?? "",
    l4_port: ep?.l4_port != null ? String(ep.l4_port) : "",
  });
}

export function encodeConsumers(consumers?: SocketEndpoint[] | null): string {
  return JSON.stringify(
    (consumers ?? []).map((ep) => ({
      node: ep.node ?? "",
      ip: ep.ip ?? "",
      l4_port: ep.l4_port != null ? String(ep.l4_port) : "",
    })),
  );
}

function parseDraftEndpoint(raw: string): SocketEndpointDraft {
  try {
    const parsed = JSON.parse(raw || "{}") as Partial<SocketEndpointDraft>;
    return {
      node: String(parsed.node ?? ""),
      ip: String(parsed.ip ?? ""),
      l4_port: String(parsed.l4_port ?? ""),
    };
  } catch {
    return { node: "", ip: "", l4_port: "" };
  }
}

function parseDraftConsumers(raw: string): SocketEndpointDraft[] {
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item: Partial<SocketEndpointDraft>) => ({
      node: String(item?.node ?? ""),
      ip: String(item?.ip ?? ""),
      l4_port: String(item?.l4_port ?? ""),
    }));
  } catch {
    return [];
  }
}

export function parseL4PortValue(
  raw: string,
  label: string,
  allowDynamic: boolean,
): number | "dynamic" {
  const text = raw.trim();
  if (!text) throw new Error(`${label} L4 port is required.`);
  if (text === "dynamic") {
    if (!allowDynamic) {
      throw new Error(`${label} is a server/listen endpoint and must declare a fixed L4 port.`);
    }
    return "dynamic";
  }
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} L4 port must be an integer 1–65535${allowDynamic ? " or 'dynamic'" : ""}.`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} L4 port must be in 1–65535.`);
  }
  return port;
}

function validateSocketEndpointDraft(
  draft: SocketEndpointDraft,
  label: string,
  allowDynamic: boolean,
): SocketEndpoint {
  const node = draft.node.trim();
  const ip = draft.ip.trim();
  if (!node) throw new Error(`${label} Node is required.`);
  if (!ip) throw new Error(`${label} IP address is required.`);
  if (!parseIp(ip)) throw new Error(`${label} IP '${ip}' is not a valid IPv4 address.`);
  const l4_port = parseL4PortValue(draft.l4_port, label, allowDynamic);
  return { node, ip, l4_port };
}

export function parseSocketEndpoint(
  raw: string,
  label: string,
  allowDynamic: boolean,
): SocketEndpoint {
  return validateSocketEndpointDraft(parseDraftEndpoint(raw), label, allowDynamic);
}

export function parseSocketConsumers(
  raw: string,
  allowDynamic: boolean,
): SocketEndpoint[] {
  const list = parseDraftConsumers(raw);
  if (!list.length) throw new Error("Add at least one consumer endpoint.");
  return list.map((draft, i) =>
    validateSocketEndpointDraft(draft, `Consumer ${i + 1}`, allowDynamic),
  );
}

export function socketPortPermissions(protocol: string, tcpRole?: string): {
  providerDynamic: boolean;
  consumerDynamic: boolean;
} {
  if (protocol === "udp") {
    return { providerDynamic: true, consumerDynamic: false };
  }
  if (tcpRole === "client") {
    return { providerDynamic: true, consumerDynamic: false };
  }
  return { providerDynamic: false, consumerDynamic: true };
}

function parseDraftPduIds(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

export function computeSocketLiveHints(
  bundle: PagesModelBundle,
  values: Record<string, string>,
  creating: boolean,
): AddressingLiveHints {
  const errors: string[] = [];
  const notes: string[] = [];
  const protocol = values.protocol === "tcp" ? "tcp" : "udp";
  const { providerDynamic, consumerDynamic } = socketPortPermissions(
    protocol,
    values["tcp.role"],
  );
  const explicitVlanId = values.vlan_id?.trim() ? Number(values.vlan_id) : undefined;
  const vlanId = resolveEffectiveSocketVlan(bundle, explicitVlanId, parseDraftPduIds(values.pdus));
  const networkId = values.network?.trim() || undefined;
  const net = resolveVlanNetwork(bundle, networkId, vlanId);
  const subnet =
    vlanId != null
      ? net?.ethernet?.vlans.find((v) => v.id === vlanId)?.subnet ?? undefined
      : undefined;
  const resolvedNetId = net?.id ?? networkId;

  const provider = parseDraftEndpoint(values.provider ?? "");
  const consumers = parseDraftConsumers(values.consumers ?? "[]");
  const index = collectAddressingIndex(bundle, creating ? undefined : values.id);
  const ctx = {
    index,
    draftNodeIps: new Map<string, string>(),
    resolvedNetId,
    vlanId,
    subnet,
    errors,
    notes,
  };

  checkEndpointAddressing(ctx, { ...provider, l4_protocol: protocol }, "Provider", true, providerDynamic);
  consumers.forEach((c, i) =>
    checkEndpointAddressing(ctx, { ...c, l4_protocol: protocol }, `Consumer ${i + 1}`, false, consumerDynamic),
  );

  return { errors, notes };
}

function EndpointInputs({
  label,
  draft,
  nodes,
  allowDynamic,
  busy,
  onChange,
  onRemove,
}: {
  label: string;
  draft: SocketEndpointDraft;
  nodes: NodeEntity[];
  allowDynamic: boolean;
  busy: boolean;
  onChange: (next: SocketEndpointDraft) => void;
  onRemove?: () => void;
}) {
  return (
    <div className="arction-socket-ep-row">
      <label>
        {label} Node
        <select
          value={draft.node}
          disabled={busy}
          onChange={(e) => onChange({ ...draft, node: e.target.value })}
        >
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
        <input
          type="text"
          disabled={busy}
          placeholder="10.10.0.10"
          value={draft.ip}
          onChange={(e) => onChange({ ...draft, ip: e.target.value })}
        />
      </label>
      <label>
        {label} Port
        <input
          type="text"
          disabled={busy}
          placeholder={allowDynamic ? "30500 or dynamic" : "30500"}
          value={draft.l4_port}
          onChange={(e) => onChange({ ...draft, l4_port: e.target.value })}
        />
      </label>
      {(allowDynamic || onRemove) && (
        <div className="arction-socket-ep-row__actions">
          {allowDynamic && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              disabled={busy}
              onClick={() =>
                onChange({
                  ...draft,
                  l4_port: draft.l4_port.trim() === "dynamic" ? "" : "dynamic",
                })
              }
            >
              {draft.l4_port.trim() === "dynamic" ? "Fixed" : "Dynamic"}
            </button>
          )}
          {onRemove && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--sm"
              aria-label={`Remove ${label}`}
              disabled={busy}
              onClick={onRemove}
            >
              ×
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function SocketProviderField({
  value,
  nodes,
  allowDynamic,
  busy,
  hints,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  allowDynamic: boolean;
  busy: boolean;
  hints?: SocketLiveHints;
  onChange: (raw: string) => void;
}) {
  const draft = parseDraftEndpoint(value);
  return (
    <fieldset className="arction-subitems arction-socket-endpoints" disabled={busy}>
      <legend>Provider Endpoint</legend>
      <EndpointInputs
        label="Provider"
        draft={draft}
        nodes={nodes}
        allowDynamic={allowDynamic}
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

export function SocketConsumersField({
  value,
  nodes,
  allowDynamic,
  busy,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  allowDynamic: boolean;
  busy: boolean;
  onChange: (raw: string) => void;
}) {
  const list = parseDraftConsumers(value);
  const save = (next: SocketEndpointDraft[]) => onChange(JSON.stringify(next));
  return (
    <fieldset className="arction-subitems arction-socket-endpoints" disabled={busy}>
      <legend>Consumer Endpoints</legend>
      {list.map((ep, i) => (
        <EndpointInputs
          key={i}
          label={`Consumer ${i + 1}`}
          draft={ep}
          nodes={nodes}
          allowDynamic={allowDynamic}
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
            {
              node: nodes[0]?.id ?? "",
              ip: "",
              l4_port: allowDynamic ? "dynamic" : "5000",
            },
          ])
        }
      >
        + Add Consumer Endpoint
      </button>
    </fieldset>
  );
}
