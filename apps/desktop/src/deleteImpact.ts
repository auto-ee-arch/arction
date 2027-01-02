import type {
  BundleModel,
  PagesModelBundle,
  SearchableEntityKind,
} from "@arction/ui";

export interface DeleteImpactGroup {
  label: string;
  singular: string;
  ids: string[];
}

export interface DeleteImpactSummary {
  totalReferences: number;
  groups: DeleteImpactGroup[];
  nestedPartitions: string[];
}

function addGroup(
  groups: DeleteImpactGroup[],
  label: string,
  singular: string,
  ids: string[],
) {
  const unique = [...new Set(ids)];
  if (unique.length > 0) {
    groups.push({ label, singular, ids: unique });
  }
}

type ScopedCollection = Array<{
  id: string;
  owner?: string | null;
  domain?: string | null;
}>;

function addScopedFieldMatches(
  groups: DeleteImpactGroup[],
  m: BundleModel,
  field: "owner" | "domain",
  entityId: string,
) {
  const lists: Array<[string, string, ScopedCollection]> = [
    ["LogicalFunctions", "LogicalFunction", m.functions],
    ["Interfaces", "Interface", m.interfaces],
    ["Nodes", "Node", m.nodes],
    ["Networks", "Network", m.networks],
    ["Links", "Link", m.links],
    ["PowerRails", "PowerRail", m.power_rails],
    ["PowerChannels", "PowerChannel", m.power_channels],
    ["Allocations", "Allocation", m.function_allocations],
    ["PDUs", "PDU", m.pdus ?? []],
    ["Frames", "Frame", m.frames ?? []],
    ["ScheduleTables", "ScheduleTable", m.schedule_tables ?? []],
    ["SocketConnections", "SocketConnection", m.socket_connections ?? []],
    ["ServiceBindings", "ServiceBinding", m.service_bindings ?? []],
    ["InterfaceRoutes", "InterfaceRoute", m.interface_routes],
    ["DiagnosticRoutes", "DiagnosticRoute", m.diagnostic_routes ?? []],
  ];
  for (const [label, singular, list] of lists) {
    addGroup(
      groups,
      label,
      singular,
      list.filter((item) => item[field] === entityId).map((item) => item.id),
    );
  }
}

export function collectDeleteImpact(
  bundle: PagesModelBundle,
  entityId: string,
  kind: SearchableEntityKind,
): DeleteImpactSummary {
  const m = bundle.model;
  const groups: DeleteImpactGroup[] = [];
  let nestedPartitions: string[] = [];

  switch (kind) {
    case "Node": {
      const node = m.nodes.find((n) => n.id === entityId);
      nestedPartitions = node ? node.partitions.map((p) => p.id) : [];
      const partIds = new Set(nestedPartitions);
      addGroup(
        groups,
        "Hosted Switches",
        "Hosted Switch",
        m.nodes.filter((n) => n.parent_node === entityId).map((n) => n.id),
      );
      addGroup(
        groups,
        "Links",
        "Link",
        m.links
          .filter((l) => l.from_node === entityId || l.to_node === entityId)
          .map((l) => l.id),
      );
      addGroup(
        groups,
        "PowerChannels",
        "PowerChannel",
        m.power_channels
          .filter(
            (c) => c.source === entityId || c.targets.includes(entityId),
          )
          .map((c) => c.id),
      );
      addGroup(
        groups,
        "Allocations",
        "Allocation",
        m.function_allocations
          .filter(
            (a) =>
              a.node === entityId ||
              (a.partition != null && partIds.has(a.partition)),
          )
          .map((a) => a.id),
      );
      addGroup(
        groups,
        "Networks",
        "Network",
        m.networks
          .filter((n) => n.ethernet?.gptp?.grandmaster_node === entityId)
          .map((n) => n.id),
      );
      addGroup(
        groups,
        "InterfaceRoutes",
        "InterfaceRoute",
        m.interface_routes
          .filter(
            (r) =>
              Boolean(r.shared_points?.includes(entityId)) ||
              r.frer?.replication_node === entityId ||
              r.frer?.elimination_node === entityId,
          )
          .map((r) => r.id),
      );
      addGroup(
        groups,
        "DiagnosticRoutes",
        "DiagnosticRoute",
        (m.diagnostic_routes ?? [])
          .filter((r) => r.tester === entityId || r.target === entityId)
          .map((r) => r.id),
      );
      break;
    }

    case "Network": {
      addGroup(groups, "Nodes", "Node", m.nodes
        .filter(node => node.ports?.some(port => port.ethernet?.vlan_network === entityId))
        .map(node => node.id));
      addGroup(
        groups,
        "Links",
        "Link",
        m.links.filter((l) => l.network === entityId).map((l) => l.id),
      );
      addGroup(
        groups,
        "InterfaceRoutes",
        "InterfaceRoute",
        m.interface_routes
          .filter(
            (r) =>
              r.path.includes(entityId) ||
              Boolean(r.redundant_paths?.some((p) => p.includes(entityId))),
          )
          .map((r) => r.id),
      );
      addGroup(
        groups,
        "DiagnosticRoutes",
        "DiagnosticRoute",
        (m.diagnostic_routes ?? [])
          .filter((r) => r.path.includes(entityId))
          .map((r) => r.id),
      );
      break;
    }

    case "Link": {
      addGroup(
        groups,
        "InterfaceRoutes",
        "InterfaceRoute",
        m.interface_routes
          .filter(
            (r) =>
              r.path.includes(entityId) ||
              Boolean(r.redundant_paths?.some((p) => p.includes(entityId))) ||
              Boolean(r.shared_points?.includes(entityId)),
          )
          .map((r) => r.id),
      );
      addGroup(
        groups,
        "DiagnosticRoutes",
        "DiagnosticRoute",
        (m.diagnostic_routes ?? [])
          .filter((r) => r.path.includes(entityId))
          .map((r) => r.id),
      );
      break;
    }

    case "PowerRail": {
      addGroup(
        groups,
        "PowerChannels",
        "PowerChannel",
        m.power_channels
          .filter((c) => c.source === entityId)
          .map((c) => c.id),
      );
      break;
    }

    case "LogicalFunction": {
      addGroup(
        groups,
        "Interfaces",
        "Interface",
        m.interfaces
          .filter(
            (i) => i.producer === entityId || i.consumers.includes(entityId),
          )
          .map((i) => i.id),
      );
      addGroup(
        groups,
        "Allocations",
        "Allocation",
        m.function_allocations
          .filter((a) => a.function === entityId)
          .map((a) => a.id),
      );
      break;
    }

    case "Interface": {
      const elements = m.interfaces.find(i => i.id === entityId)?.data_elements ?? [];
      addGroup(groups, "PDUs", "PDU", (m.pdus ?? []).filter(p => p.mappings.some(mapping =>
        mapping.interface === entityId || elements.some(e => e.id === mapping.element))).map(p => p.id));
      addGroup(
        groups,
        "InterfaceRoutes",
        "InterfaceRoute",
        m.interface_routes
          .filter((r) => r.interface === entityId)
          .map((r) => r.id),
      );
      break;
    }

    case "Team": {
      addGroup(
        groups,
        "Domains",
        "Domain",
        m.domains
          .filter((d) => d.default_owner === entityId)
          .map((d) => d.id),
      );
      addScopedFieldMatches(groups, m, "owner", entityId);
      break;
    }

    case "Domain": {
      addScopedFieldMatches(groups, m, "domain", entityId);
      break;
    }

    default:
      break;
  }

  if (kind === "Network" || kind === "PDU" || kind === "Node") {
    const frames = (m.frames ?? []).filter(f => {
      if (kind === "Network") return f.network === entityId;
      if (kind === "PDU") return f.pdu === entityId;
      return ("publisher" in f ? f.publisher : f.transmitter) === entityId;
    });
    addGroup(groups, "Frames", "Frame", frames.map(f => f.id));
  }
  if (kind === "Network" || kind === "Frame") {
    const tables = (m.schedule_tables ?? []).filter(t => kind === "Network"
      ? t.network === entityId : t.slots.some(s => s.frame === entityId));
    addGroup(groups, "ScheduleTables", "ScheduleTable", tables.map(t => t.id));
  }
  if (kind === "Network" || kind === "PDU" || kind === "Node") {
    const sockets = (m.socket_connections ?? []).filter((sc) => {
      if (kind === "Network") return sc.network === entityId;
      if (kind === "PDU") return sc.pdus.includes(entityId);
      return sc.provider.node === entityId || sc.consumers.some((c) => c.node === entityId);
    });
    addGroup(groups, "SocketConnections", "SocketConnection", sockets.map((sc) => sc.id));
  }
  if (kind === "Network" || kind === "Interface" || kind === "Node") {
    const bindings = (m.service_bindings ?? []).filter((sb) => {
      if (kind === "Network") return sb.network === entityId;
      if (kind === "Interface") return sb.interface === entityId;
      return sb.provider.node === entityId || sb.consumers.some((c) => c.node === entityId);
    });
    addGroup(groups, "ServiceBindings", "ServiceBinding", bindings.map((sb) => sb.id));
  }

  const totalReferences = groups.reduce((acc, g) => acc + g.ids.length, 0);
  return { totalReferences, groups, nestedPartitions };
}

export function formatImpactIds(ids: string[], maxShown = 4): string {
  if (ids.length <= maxShown) return ids.join(", ");
  return `${ids.slice(0, maxShown).join(", ")} +${ids.length - maxShown} more`;
}
