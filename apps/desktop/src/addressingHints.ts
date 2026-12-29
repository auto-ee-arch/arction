import {
  cidrContainsIp,
  isMulticastIp,
  parseCidr,
  parseIp,
  type PagesModelBundle,
  type SocketProtocol,
} from "@arction/ui";

export interface AddressingLiveHints {
  errors: string[];
  notes: string[];
}

export interface AddressingIndex {
  existingNodeIps: Map<string, { ip: string; entity: string }>;
  existingProviders: Map<string, string>;
}

export function resolveVlanNetwork(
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

export function resolveEffectiveSocketVlan(
  bundle: PagesModelBundle,
  explicitVlan: number | undefined,
  pduIds: string[],
): number | undefined {
  if (explicitVlan != null) return explicitVlan;
  const pduById = new Map((bundle.model.pdus ?? []).map((p) => [p.id, p]));
  const ifaceById = new Map(bundle.model.interfaces.map((i) => [i.id, i]));
  const elementToIface = new Map(
    bundle.model.interfaces.flatMap((i) =>
      (i.data_elements ?? []).map((de) => [de.id, i] as const),
    ),
  );
  const vlans = new Set<number>();
  for (const pduId of pduIds) {
    const pdu = pduById.get(pduId);
    for (const m of pdu?.mappings ?? []) {
      const iface = m.element
        ? elementToIface.get(m.element)
        : m.interface
          ? ifaceById.get(m.interface)
          : undefined;
      if (iface?.vlan_id != null) {
        vlans.add(iface.vlan_id);
      }
    }
  }
  return vlans.size === 1 ? [...vlans][0] : undefined;
}

export function collectAddressingIndex(
  bundle: PagesModelBundle,
  excludeEntityId?: string,
): AddressingIndex {
  const existingNodeIps = new Map<string, { ip: string; entity: string }>();
  const existingProviders = new Map<string, string>();

  const recordEndpoint = (
    entityId: string,
    netKey: string | undefined,
    vlanKey: number | undefined,
    node: string,
    ip: string,
    port: number | "dynamic",
    l4Proto: SocketProtocol,
    isProvider: boolean,
  ) => {
    const parsed = parseIp(ip);
    if (parsed && !isMulticastIp(ip)) {
      const key = `${node}|${netKey ?? ""}|${vlanKey ?? ""}`;
      if (!existingNodeIps.has(key)) {
        existingNodeIps.set(key, { ip: parsed.normalized, entity: entityId });
      }
    }
    if (isProvider && typeof port === "number" && parsed) {
      existingProviders.set(`${parsed.normalized}|${port}|${l4Proto}`, entityId);
    }
  };

  for (const sc of bundle.model.socket_connections ?? []) {
    if (excludeEntityId && sc.id === excludeEntityId) continue;
    const scVlan = resolveEffectiveSocketVlan(bundle, sc.vlan_id ?? undefined, sc.pdus);
    const scNet =
      resolveVlanNetwork(bundle, sc.network ?? undefined, scVlan)?.id ?? sc.network ?? undefined;
    recordEndpoint(
      sc.id,
      scNet,
      scVlan,
      sc.provider.node,
      sc.provider.ip,
      sc.provider.l4_port,
      sc.protocol,
      true,
    );
    for (const c of sc.consumers) {
      recordEndpoint(sc.id, scNet, scVlan, c.node, c.ip, c.l4_port, sc.protocol, false);
    }
  }

  for (const sb of bundle.model.service_bindings ?? []) {
    if (excludeEntityId && sb.id === excludeEntityId) continue;
    const sbIface = bundle.model.interfaces.find((i) => i.id === sb.interface);
    const sbVlan = sb.vlan_id ?? sbIface?.vlan_id;
    const sbNet =
      resolveVlanNetwork(bundle, sb.network ?? undefined, sbVlan)?.id ?? sb.network ?? undefined;
    recordEndpoint(
      sb.id,
      sbNet,
      sbVlan,
      sb.provider.node,
      sb.provider.ip,
      sb.provider.l4_port,
      sb.provider.l4_protocol,
      true,
    );
    for (const c of sb.consumers) {
      recordEndpoint(sb.id, sbNet, sbVlan, c.node, c.ip, c.l4_port, c.l4_protocol, false);
    }
  }

  return { existingNodeIps, existingProviders };
}

export interface EndpointCheckContext {
  index: AddressingIndex;
  draftNodeIps: Map<string, string>;
  resolvedNetId: string | undefined;
  vlanId: number | undefined;
  subnet: string | undefined;
  errors: string[];
  notes: string[];
}

export function checkEndpointAddressing(
  ctx: EndpointCheckContext,
  ep: { node: string; ip: string; l4_port: string; l4_protocol: SocketProtocol },
  label: string,
  isProvider: boolean,
  allowDynamic: boolean,
  dynamicPortMessage?: string,
) {
  const ipText = ep.ip.trim();
  const portText = ep.l4_port.trim();
  if (portText === "dynamic" && !allowDynamic) {
    ctx.errors.push(
      dynamicPortMessage ??
        `${label} is a server/listen endpoint and requires a fixed L4 port.`,
    );
  }
  if (!ipText) return;
  const parsedIp = parseIp(ipText);
  if (!parsedIp) {
    ctx.errors.push(`${label} IP '${ipText}' is not a valid IPv4 address.`);
    return;
  }
  if (isMulticastIp(ipText)) {
    if (ep.l4_protocol === "tcp") {
      ctx.errors.push(`${label} multicast IP '${ipText}' is forbidden on TCP (UDP only).`);
    } else {
      ctx.notes.push(`${label} uses UDP multicast (${ipText}) — requires VLAN reachability.`);
    }
  } else {
    if (ctx.subnet && parseCidr(ctx.subnet) && cidrContainsIp(ctx.subnet, ipText) === false) {
      ctx.errors.push(
        `${label} IP '${ipText}' is outside VLAN ${ctx.vlanId} subnet ${ctx.subnet}.`,
      );
    }
    if (ep.node) {
      const key = `${ep.node}|${ctx.resolvedNetId ?? ""}|${ctx.vlanId ?? ""}`;
      const existing = ctx.index.existingNodeIps.get(key);
      if (existing && existing.ip !== parsedIp.normalized) {
        ctx.errors.push(
          `Node '${ep.node}' already uses IP ${existing.ip} in this VLAN (${existing.entity}).`,
        );
      } else {
        const prev = ctx.draftNodeIps.get(key);
        if (prev && prev !== parsedIp.normalized) {
          ctx.errors.push(
            `Node '${ep.node}' cannot declare multiple unicast IPs (${prev} and ${parsedIp.normalized}) in the same VLAN.`,
          );
        } else {
          ctx.draftNodeIps.set(key, parsedIp.normalized);
        }
      }
    }
  }

  if (isProvider && portText && portText !== "dynamic" && /^\d+$/.test(portText)) {
    const owner = ctx.index.existingProviders.get(
      `${parsedIp.normalized}|${Number(portText)}|${ep.l4_protocol}`,
    );
    if (owner) {
      ctx.errors.push(`Provider (${ipText}, ${portText}, ${ep.l4_protocol}) conflicts with ${owner}.`);
    }
  }
}
