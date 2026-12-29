import { formatCanHex, formatHexId } from "./communication/serviceFormat";
import type { CheckStatus, EntityLayer, OwnedBundleFields, PagesModelBundle } from "./types";

export type SearchableEntityKind =
  | "Team"
  | "Domain"
  | "LogicalFunction"
  | "Interface"
  | "DataElement"
  | "PDU"
  | "Frame"
  | "ScheduleTable"
  | "SocketConnection"
  | "ServiceBinding"
  | "Node"
  | "ComputePartition"
  | "Network"
  | "Link"
  | "PowerRail"
  | "PowerChannel"
  | "FunctionAllocation"
  | "InterfaceRoute"
  | "DiagnosticRoute";

export interface IndexedEntity {
  id: string;
  name: string;
  kind: SearchableEntityKind;
  layer: EntityLayer;
  domain?: string;
  owner?: string;
  description?: string;
  status?: CheckStatus;
  parentId?: string;
  searchText: string;
}

export interface ScopeCriteria {
  domainId: string;
  teamId: string;
}

export interface FilterCriteria extends ScopeCriteria {
  query: string;
}

export function resolveEntityOwner(
  entity: Pick<OwnedBundleFields, "owner" | "resolved_owner"> & { id: string },
  bundle: PagesModelBundle,
): string | undefined {
  return entity.resolved_owner ?? entity.owner ?? bundle.resolved_owners[entity.id] ?? undefined;
}

export function matchesSearchText(
  parts: Array<string | null | undefined>,
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) {
    return false;
  }
  return parts.join(" ").toLowerCase().includes(q);
}

export function matchesScope(
  domain: string | null | undefined,
  owner: string | null | undefined,
  criteria: ScopeCriteria,
): boolean {
  const domainId = criteria.domainId.trim();
  if (domainId.length > 0 && domain !== domainId) {
    return false;
  }
  const teamId = criteria.teamId.trim();
  if (teamId.length > 0 && owner !== teamId) {
    return false;
  }
  return true;
}

export function resolveSocketDomain(
  sc: { network?: string | null; pdus: string[] },
  bundle: PagesModelBundle,
): string | undefined {
  const network = sc.network ? bundle.model.networks.find((n) => n.id === sc.network) : undefined;
  const firstPdu = sc.pdus[0] ? bundle.model.pdus?.find((p) => p.id === sc.pdus[0]) : undefined;
  return network?.domain ?? firstPdu?.domain ?? undefined;
}

export function resolveServiceBindingDomain(
  sb: { interface: string },
  bundle: PagesModelBundle,
): string | undefined {
  const iface = bundle.model.interfaces.find((i) => i.id === sb.interface);
  if (!iface?.producer) return undefined;
  const producerFn = bundle.model.functions.find((f) => f.id === iface.producer);
  return producerFn?.domain ?? undefined;
}

export function buildEntityIndex(bundle: PagesModelBundle): IndexedEntity[] {
  const entries: IndexedEntity[] = [];

  const push = (
    entry: Omit<IndexedEntity, "searchText">,
    extraTokens: Array<string | null | undefined> = [],
  ) => {
    const searchText = [
      entry.id,
      entry.name,
      entry.kind,
      entry.layer,
      entry.domain ?? "",
      entry.owner ?? "",
      entry.description ?? "",
      ...extraTokens.map((t) => t ?? ""),
    ]
      .join(" ")
      .toLowerCase();
    entries.push({ ...entry, searchText });
  };

  for (const fn of bundle.model.functions) {
    push({
      id: fn.id,
      name: fn.name,
      kind: "LogicalFunction",
      layer: "logical",
      domain: fn.domain ?? undefined,
      owner: resolveEntityOwner(fn, bundle),
      description: fn.description ?? undefined,
    });
  }

  for (const iface of bundle.model.interfaces) {
    push({
      id: iface.id,
      name: iface.name,
      kind: "Interface",
      layer: "logical",
      domain: iface.domain ?? undefined,
      owner: resolveEntityOwner(iface, bundle),
      description: iface.description ?? undefined,
    });
    for (const element of iface.data_elements ?? []) {
      push({
        id: element.id, name: element.name, kind: "DataElement", layer: "logical",
        parentId: iface.id, owner: resolveEntityOwner(iface, bundle), domain: iface.domain ?? undefined,
      }, [iface.id, element.type, element.unit]);
    }
  }

  for (const pdu of bundle.model.pdus ?? []) {
    push({
      id: pdu.id, name: pdu.name, kind: "PDU", layer: "communication",
      domain: pdu.domain ?? undefined, owner: resolveEntityOwner(pdu, bundle),
    }, [pdu.length_kind, ...pdu.mappings.map(m => m.element ?? m.interface)]);
  }

  for (const item of [...bundle.model.frames ?? [], ...bundle.model.schedule_tables ?? []]) {
    const network = bundle.model.networks.find(n => n.id === item.network);
    push({
      id: item.id, name: item.name, kind: "slots" in item ? "ScheduleTable" : "Frame",
      layer: "communication", domain: network?.domain ?? undefined, owner: resolveEntityOwner(item, bundle),
    }, [item.network, network?.name, ...("slots" in item ? item.slots.map(s => s.frame)
      : [item.pdu, "can_id" in item ? item.transmitter : item.publisher])]);
  }
  for (const sc of bundle.model.socket_connections ?? []) {
    const network = sc.network ? bundle.model.networks.find(n => n.id === sc.network) : undefined;
    const domain = resolveSocketDomain(sc, bundle);
    const endpoints = [sc.provider, ...sc.consumers];
    push(
      {
        id: sc.id,
        name: sc.name,
        kind: "SocketConnection",
        layer: "communication",
        domain,
        owner: resolveEntityOwner(sc, bundle),
      },
      [
        sc.protocol,
        sc.network,
        network?.name,
        sc.vlan_id != null ? `vlan ${sc.vlan_id}` : undefined,
        sc.tcp?.role,
        sc.tcp?.connection,
        ...sc.pdus,
        ...endpoints.flatMap((ep) => [ep.node, ep.ip, String(ep.l4_port)]),
      ],
    );
  }
  for (const sb of bundle.model.service_bindings ?? []) {
    const network = sb.network ? bundle.model.networks.find((n) => n.id === sb.network) : undefined;
    const domain = resolveServiceBindingDomain(sb, bundle);
    const endpoints = [sb.provider, ...sb.consumers];
    const extra: Array<string | null | undefined> = [
      sb.protocol,
      sb.interface,
      sb.network,
      network?.name,
      sb.vlan_id != null ? `vlan ${sb.vlan_id}` : undefined,
      ...endpoints.flatMap((ep) => [ep.node, ep.ip, String(ep.l4_port), ep.l4_protocol]),
    ];
    if (sb.someip) {
      extra.push(
        `0x${sb.someip.service_id.toString(16)}`,
        `0x${sb.someip.instance_id.toString(16)}`,
        sb.someip.transport,
        ...(sb.someip.methods ?? []).map((m) => m.name),
        ...(sb.someip.events ?? []).map((e) => e.name),
        ...(sb.someip.fields ?? []).map((f) => f.name),
        ...(sb.someip.eventgroups ?? []).map((eg) => eg.name),
      );
    }
    if (sb.dds) {
      extra.push(
        `domain ${sb.dds.domain_id}`,
        ...sb.dds.topics.flatMap((t) => [t.name, t.type_name, t.qos.reliability, t.qos.durability]),
      );
    }
    push(
      {
        id: sb.id,
        name: sb.name,
        kind: "ServiceBinding",
        layer: "communication",
        domain,
        owner: resolveEntityOwner(sb, bundle),
      },
      extra,
    );
  }
  for (const node of bundle.model.nodes) {
    const owner = resolveEntityOwner(node, bundle);
    const computeNode = bundle.budgets.compute.nodes[node.id];
    const portTokens = (node.ports ?? []).flatMap((p) => [
      p.id,
      p.name,
      p.phy,
      p.technology,
    ]);
    const diag = node.diagnostics;
    const diagTokens: Array<string | null | undefined> = diag
      ? [
          diag.role,
          diag.doip ? formatHexId(diag.doip.logical_address) : undefined,
          ...(diag.doip?.routing_activation ?? []),
          diag.cantp?.physical_request_id != null
            ? formatCanHex(diag.cantp.physical_request_id)
            : undefined,
          diag.cantp?.functional_request_id != null
            ? formatCanHex(diag.cantp.functional_request_id)
            : undefined,
          diag.cantp?.response_id != null
            ? formatCanHex(diag.cantp.response_id)
            : undefined,
          ...(diag.uds?.services ?? []),
          ...(diag.uds?.sessions ?? []),
          ...(diag.uds?.security_levels ?? []),
        ]
      : [];
    push(
      {
        id: node.id,
        name: node.name,
        kind: "Node",
        layer: "physical",
        domain: node.domain ?? undefined,
        owner,
        description: node.description ?? undefined,
        status: computeNode?.status,
        parentId: node.parent_node ?? undefined,
      },
      [node.kind, node.parent_node, ...portTokens, ...diagTokens],
    );
    for (const part of node.partitions) {
      const partUtil = computeNode?.partitions[part.id];
      push({
        id: part.id,
        name: part.name,
        kind: "ComputePartition",
        layer: "physical",
        domain: node.domain ?? undefined,
        owner,
        description: part.description ?? undefined,
        status: partUtil?.status,
        parentId: node.id,
      });
    }
  }

  for (const net of bundle.model.networks) {
    const util = bundle.budgets.network.networks[net.id];
    push({
      id: net.id,
      name: net.name,
      kind: "Network",
      layer: "physical",
      domain: net.domain ?? undefined,
      owner: resolveEntityOwner(net, bundle),
      description: net.description ?? undefined,
      status: util?.status,
    });
  }

  for (const link of bundle.model.links) {
    const util = bundle.budgets.network.links[link.id];
    push({
      id: link.id,
      name: link.name,
      kind: "Link",
      layer: "physical",
      domain: link.domain ?? undefined,
      owner: resolveEntityOwner(link, bundle),
      description: link.description ?? undefined,
      status: util?.status,
    });
  }

  for (const rail of bundle.model.power_rails) {
    const util = bundle.budgets.power.rails[rail.id];
    push({
      id: rail.id,
      name: rail.name,
      kind: "PowerRail",
      layer: "physical",
      domain: rail.domain ?? undefined,
      owner: resolveEntityOwner(rail, bundle),
      description: rail.description ?? undefined,
      status: util?.status,
    });
  }

  for (const ch of bundle.model.power_channels) {
    const util = bundle.budgets.power.channels[ch.id];
    push({
      id: ch.id,
      name: ch.name,
      kind: "PowerChannel",
      layer: "physical",
      domain: ch.domain ?? undefined,
      owner: resolveEntityOwner(ch, bundle),
      description: ch.description ?? undefined,
      status: util?.status,
    });
  }

  for (const alloc of bundle.model.function_allocations) {
    const target = alloc.partition ? `${alloc.node}/${alloc.partition}` : alloc.node;
    push(
      {
        id: alloc.id,
        name: `${alloc.function} -> ${target}`,
        kind: "FunctionAllocation",
        layer: "allocation",
        domain: alloc.domain ?? undefined,
        owner: resolveEntityOwner(alloc, bundle),
      },
      [alloc.function, alloc.node, alloc.partition],
    );
  }

  for (const route of bundle.model.interface_routes) {
    push(
      {
        id: route.id,
        name: `${route.interface} (${route.path.join(" -> ")})`,
        kind: "InterfaceRoute",
        layer: "allocation",
        domain: route.domain ?? undefined,
        owner: resolveEntityOwner(route, bundle),
      },
      [route.interface, ...route.path],
    );
  }

  for (const droute of bundle.model.diagnostic_routes ?? []) {
    const targetNode = bundle.model.nodes.find((n) => n.id === droute.target);
    push(
      {
        id: droute.id,
        name: `${droute.tester} -> ${droute.target}`,
        kind: "DiagnosticRoute",
        layer: "allocation",
        domain: droute.domain ?? targetNode?.domain ?? undefined,
        owner: resolveEntityOwner(droute, bundle),
      },
      [droute.tester, droute.target, ...droute.path],
    );
  }

  for (const team of bundle.model.teams) {
    push({ id: team.id, name: team.name, kind: "Team", layer: "governance",
      owner: team.id, description: team.description ?? undefined }, [team.github_team, team.email]);
  }
  for (const domain of bundle.model.domains) {
    push({ id: domain.id, name: domain.name, kind: "Domain", layer: "governance",
      domain: domain.id, owner: domain.default_owner ?? undefined, description: domain.description ?? undefined });
  }
  return entries;
}

export function filterEntities(
  index: IndexedEntity[],
  criteria: FilterCriteria,
): IndexedEntity[] {
  const normalizedQuery = criteria.query.trim().toLowerCase();

  return index.filter((item) => {
    if (!matchesScope(item.domain, item.owner, criteria)) {
      return false;
    }
    if (normalizedQuery.length > 0 && !item.searchText.includes(normalizedQuery)) {
      return false;
    }
    return true;
  });
}
