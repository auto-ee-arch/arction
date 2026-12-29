import {
  cidrContainsIp,
  isMulticastIp,
  parseCidr,
  parseIp,
  type NodeEntity,
  type PagesModelBundle,
  type SocketEndpoint,
} from "@arction/ui";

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

export interface SocketLiveHints {
  errors: string[];
  notes: string[];
}

function resolveVlanNetwork(
  bundle: PagesModelBundle,
  networkId: string | undefined,
  vlanId: number | undefined,
) {
  if (networkId) {
    return bundle.model.networks.find((n) => n.id === networkId);
  }
  if (vlanId != null) {
    const matches = bundle.model.networks.filter((n) =>
      n.ethernet?.vlans.some((v) => v.id === vlanId),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

function parseDraftPduIds(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function resolveEffectiveSocketVlan(
  bundle: PagesModelBundle,
  explicitVlan: number | undefined,
  pduIds: string[],
): number | undefined {
  if (explicitVlan != null) return explicitVlan;
  const pduById = new Map((bundle.model.pdus ?? []).map((p) => [p.id, p]));
  const ifaceById = new Map(bundle.model.interfaces.map((i) => [i.id, i]));
  const elementToIface = new Map(
    bundle.model.interfaces.flatMap((i) => (i.data_elements ?? []).map((de) => [de.id, i] as const)),
  );
  const vlans = new Set<number>();
  for (const pduId of pduIds) {
    const pdu = pduById.get(pduId);
    for (const m of pdu?.mappings ?? []) {
      const iface = m.element ? elementToIface.get(m.element) : m.interface ? ifaceById.get(m.interface) : undefined;
      if (iface?.vlan_id != null) {
        vlans.add(iface.vlan_id);
      }
    }
  }
  return vlans.size === 1 ? [...vlans][0] : undefined;
}

export function computeSocketLiveHints(
  bundle: PagesModelBundle,
  values: Record<string, string>,
  creating: boolean,
): SocketLiveHints {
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

  const existingNodeIps = new Map<string, { ip: string; entity: string }>();
  const existingProviders = new Map<string, string>();
  for (const sc of bundle.model.socket_connections ?? []) {
    if (!creating && sc.id === values.id) continue;
    const scVlan = resolveEffectiveSocketVlan(bundle, sc.vlan_id ?? undefined, sc.pdus);
    const scNet = resolveVlanNetwork(bundle, sc.network ?? undefined, scVlan)?.id ?? sc.network ?? undefined;
    for (const ep of [sc.provider, ...sc.consumers]) {
      const parsed = parseIp(ep.ip);
      if (parsed && !isMulticastIp(ep.ip)) {
        const key = `${ep.node}|${scNet ?? ""}|${scVlan ?? ""}`;
        if (!existingNodeIps.has(key)) {
          existingNodeIps.set(key, { ip: parsed.normalized, entity: sc.id });
        }
      }
    }
    if (typeof sc.provider.l4_port === "number") {
      const parsed = parseIp(sc.provider.ip);
      if (parsed) {
        existingProviders.set(
          `${parsed.normalized}|${sc.provider.l4_port}|${sc.protocol}`,
          sc.id,
        );
      }
    }
  }
  for (const sb of bundle.model.service_bindings ?? []) {
    const sbIface = bundle.model.interfaces.find((i) => i.id === sb.interface);
    const sbVlan = sb.vlan_id ?? sbIface?.vlan_id;
    const sbNet = resolveVlanNetwork(bundle, sb.network ?? undefined, sbVlan)?.id ?? sb.network ?? undefined;
    for (const ep of [sb.provider, ...sb.consumers]) {
      const parsed = parseIp(ep.ip);
      if (parsed && !isMulticastIp(ep.ip)) {
        const key = `${ep.node}|${sbNet ?? ""}|${sbVlan ?? ""}`;
        if (!existingNodeIps.has(key)) {
          existingNodeIps.set(key, { ip: parsed.normalized, entity: sb.id });
        }
      }
    }
    if (typeof sb.provider.l4_port === "number") {
      const parsed = parseIp(sb.provider.ip);
      if (parsed) {
        existingProviders.set(
          `${parsed.normalized}|${sb.provider.l4_port}|${sb.provider.l4_protocol}`,
          sb.id,
        );
      }
    }
  }

  const draftNodeIps = new Map<string, string>();
  const checkEndpoint = (
    ep: SocketEndpointDraft,
    label: string,
    isProvider: boolean,
    allowDynamic: boolean,
  ) => {
    const ipText = ep.ip.trim();
    const portText = ep.l4_port.trim();
    if (portText === "dynamic" && !allowDynamic) {
      errors.push(`${label} is a server/listen endpoint and requires a fixed L4 port.`);
    }
    if (!ipText) return;
    const parsedIp = parseIp(ipText);
    if (!parsedIp) {
      errors.push(`${label} IP '${ipText}' is not a valid IP address.`);
      return;
    }
    const multicast = isMulticastIp(ipText);
    if (multicast) {
      if (protocol === "tcp") {
        errors.push(`${label} multicast IP '${ipText}' is forbidden on TCP (UDP only).`);
      } else {
        notes.push(`${label} uses UDP multicast (${ipText}) — requires VLAN reachability.`);
      }
    } else {
      if (subnet && parseCidr(subnet)) {
        const inside = cidrContainsIp(subnet, ipText);
        if (inside === false) {
          errors.push(
            `${label} IP '${ipText}' is outside VLAN ${vlanId} subnet ${subnet}.`,
          );
        }
      }
      if (ep.node) {
        const key = `${ep.node}|${resolvedNetId ?? ""}|${vlanId ?? ""}`;
        const existing = existingNodeIps.get(key);
        if (existing && existing.ip !== parsedIp.normalized) {
          errors.push(
            `Node '${ep.node}' already uses IP ${existing.ip} in this VLAN (${existing.entity}).`,
          );
        } else {
          const prev = draftNodeIps.get(key);
          if (prev && prev !== parsedIp.normalized) {
            errors.push(
              `Node '${ep.node}' cannot declare multiple unicast IPs (${prev} and ${parsedIp.normalized}) in the same VLAN.`,
            );
          } else {
            draftNodeIps.set(key, parsedIp.normalized);
          }
        }
      }
    }

    if (isProvider && portText && portText !== "dynamic" && /^\d+$/.test(portText)) {
      const tupleKey = `${parsedIp.normalized}|${Number(portText)}|${protocol}`;
      const owner = existingProviders.get(tupleKey);
      if (owner) {
        errors.push(
          `Provider (${ipText}, ${portText}, ${protocol}) conflicts with ${owner}.`,
        );
      }
    }
  };

  checkEndpoint(provider, "Provider", true, providerDynamic);
  consumers.forEach((c, i) =>
    checkEndpoint(c, `Consumer ${i + 1}`, false, consumerDynamic),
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
