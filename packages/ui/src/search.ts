import type { CheckStatus, PagesModelBundle } from "./types";

export type SearchableEntityKind =
  | "LogicalFunction"
  | "Interface"
  | "Node"
  | "ComputePartition"
  | "Network"
  | "Link"
  | "PowerRail"
  | "PowerChannel";

export interface IndexedEntity {
  id: string;
  name: string;
  kind: SearchableEntityKind;
  layer: "logical" | "physical";
  domain?: string;
  owner?: string;
  description?: string;
  status?: CheckStatus;
  parentId?: string;
  searchText: string;
}

export interface FilterCriteria {
  query: string;
  domainId: string;
  teamId: string;
}

export function buildEntityIndex(bundle: PagesModelBundle): IndexedEntity[] {
  const entries: IndexedEntity[] = [];

  const push = (entry: Omit<IndexedEntity, "searchText">) => {
    const searchText = [
      entry.id,
      entry.name,
      entry.kind,
      entry.domain ?? "",
      entry.owner ?? "",
      entry.description ?? "",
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
      owner: fn.resolved_owner ?? fn.owner ?? undefined,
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
      owner: iface.resolved_owner ?? iface.owner ?? undefined,
      description: iface.description ?? undefined,
    });
  }

  for (const node of bundle.model.nodes) {
    const computeNode = bundle.budgets.compute.nodes[node.id];
    push({
      id: node.id,
      name: node.name,
      kind: "Node",
      layer: "physical",
      domain: node.domain ?? undefined,
      owner: node.resolved_owner ?? node.owner ?? undefined,
      description: node.description ?? undefined,
      status: computeNode?.status,
    });
    for (const part of node.partitions) {
      const partUtil = computeNode?.partitions[part.id];
      push({
        id: part.id,
        name: part.name,
        kind: "ComputePartition",
        layer: "physical",
        domain: node.domain ?? undefined,
        owner: node.resolved_owner ?? node.owner ?? undefined,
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
      owner: net.resolved_owner ?? net.owner ?? undefined,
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
      owner: link.resolved_owner ?? link.owner ?? undefined,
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
      owner: rail.resolved_owner ?? rail.owner ?? undefined,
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
      owner: ch.resolved_owner ?? ch.owner ?? undefined,
      description: ch.description ?? undefined,
      status: util?.status,
    });
  }

  return entries;
}

export function filterEntities(
  index: IndexedEntity[],
  criteria: FilterCriteria,
): IndexedEntity[] {
  const normalizedQuery = criteria.query.trim().toLowerCase();
  const hasDomain = criteria.domainId.trim().length > 0;
  const hasTeam = criteria.teamId.trim().length > 0;

  return index.filter((item) => {
    if (hasDomain && item.domain !== criteria.domainId) {
      return false;
    }
    if (hasTeam && item.owner !== criteria.teamId) {
      return false;
    }
    if (normalizedQuery.length > 0 && !item.searchText.includes(normalizedQuery)) {
      return false;
    }
    return true;
  });
}
