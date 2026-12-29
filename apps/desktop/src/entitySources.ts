import type { BundleModel, PagesModelBundle, SearchableEntityKind } from "@arction/ui";

const kinds = {
  teams: "Team", domains: "Domain", functions: "LogicalFunction", interfaces: "Interface", pdus: "PDU",
  frames: "Frame", schedule_tables: "ScheduleTable", socket_connections: "SocketConnection", service_bindings: "ServiceBinding",
  nodes: "Node", networks: "Network", links: "Link", power_rails: "PowerRail",
  power_channels: "PowerChannel", function_allocations: "FunctionAllocation", interface_routes: "InterfaceRoute",
  diagnostic_routes: "DiagnosticRoute",
} as const satisfies Record<keyof BundleModel, SearchableEntityKind>;

export function allEntityLists(bundle: PagesModelBundle) {
  return (Object.keys(kinds) as Array<keyof BundleModel>).map(key => ({
    kind: kinds[key], items: bundle.model[key] ?? [],
  }));
}

export function findEntity(bundle: PagesModelBundle, id: string) {
  for (const { kind, items } of allEntityLists(bundle)) {
    const item = items.find(entity => entity.id === id);
    if (item) return { kind, item };
  }
  for (const signal of bundle.model.interfaces) {
    const item = signal.data_elements?.find(e => e.id === id);
    if (item) return {kind: "DataElement" as const, item, signal};
  }
  for (const node of bundle.model.nodes) {
    const item = node.partitions.find(part => part.id === id);
    if (item) return { kind: "ComputePartition" as const, item, node };
  }
  return null;
}

export function collectEntityIds(
  bundle: PagesModelBundle,
  excludePartitionsOfNodeId?: string,
): Set<string> {
  const ids = new Set<string>();
  for (const signal of bundle.model.interfaces) {
    for (const element of signal.data_elements ?? []) ids.add(element.id);
  }
  for (const { items } of allEntityLists(bundle)) {
    for (const item of items) {
      ids.add(item.id);
    }
  }
  for (const node of bundle.model.nodes) {
    if (excludePartitionsOfNodeId && node.id === excludePartitionsOfNodeId) {
      continue;
    }
    for (const part of node.partitions) {
      ids.add(part.id);
    }
  }
  return ids;
}
