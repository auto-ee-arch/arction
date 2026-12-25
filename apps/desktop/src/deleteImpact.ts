import type { PagesModelBundle, SearchableEntityKind } from "@arction/ui";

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
  if (ids.length > 0) {
    groups.push({ label, singular, ids });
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
      break;
    }

    case "Network": {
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
      const ownedLists: Array<[string, string, Array<{ id: string; owner?: string | null }>]> = [
        ["LogicalFunctions", "LogicalFunction", m.functions],
        ["Interfaces", "Interface", m.interfaces],
        ["Nodes", "Node", m.nodes],
        ["Networks", "Network", m.networks],
        ["Links", "Link", m.links],
        ["PowerRails", "PowerRail", m.power_rails],
        ["PowerChannels", "PowerChannel", m.power_channels],
        ["Allocations", "Allocation", m.function_allocations],
        ["InterfaceRoutes", "InterfaceRoute", m.interface_routes],
      ];
      for (const [label, singular, list] of ownedLists) {
        addGroup(
          groups,
          label,
          singular,
          list.filter((item) => item.owner === entityId).map((item) => item.id),
        );
      }
      break;
    }

    case "Domain": {
      const domainLists: Array<[string, string, Array<{ id: string; domain?: string | null }>]> = [
        ["LogicalFunctions", "LogicalFunction", m.functions],
        ["Interfaces", "Interface", m.interfaces],
        ["Nodes", "Node", m.nodes],
        ["Networks", "Network", m.networks],
        ["Links", "Link", m.links],
        ["PowerRails", "PowerRail", m.power_rails],
        ["PowerChannels", "PowerChannel", m.power_channels],
        ["Allocations", "Allocation", m.function_allocations],
        ["InterfaceRoutes", "InterfaceRoute", m.interface_routes],
      ];
      for (const [label, singular, list] of domainLists) {
        addGroup(
          groups,
          label,
          singular,
          list
            .filter((item) => item.domain === entityId)
            .map((item) => item.id),
        );
      }
      break;
    }

    default:
      break;
  }

  const totalReferences = groups.reduce((acc, g) => acc + g.ids.length, 0);
  return { totalReferences, groups, nestedPartitions };
}

export function formatImpactIds(ids: string[], maxShown = 4): string {
  if (ids.length <= maxShown) return ids.join(", ");
  return `${ids.slice(0, maxShown).join(", ")} +${ids.length - maxShown} more`;
}
