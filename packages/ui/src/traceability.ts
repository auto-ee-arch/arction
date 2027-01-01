import type { CheckStatus, PagesModelBundle } from "./types";

export type TraceRole =
  | "none"
  | "selected"
  | "upstream"
  | "downstream"
  | "both"
  | "related"
  | "dimmed";

export interface TraceabilityChain {
  selectedId: string;
  upstream: Set<string>;
  downstream: Set<string>;
  related: Set<string>;
  directUpstream: string[];
  directDownstream: string[];
  directRelated: string[];
}

const STATUS_RANK: Record<CheckStatus, number> = {
  ok: 0,
  warning: 1,
  error: 2,
};

export function worstStatus(
  ...statuses: Array<CheckStatus | null | undefined>
): CheckStatus {
  let result: CheckStatus = "ok";
  for (const status of statuses) {
    if (status && STATUS_RANK[status] > STATUS_RANK[result]) {
      result = status;
    }
  }
  return result;
}

const POWER_MODE_BUDGET_PROBLEM_CODES = new Set([
  "power_rail_budget_warning",
  "power_rail_budget_exceeded",
  "power_channel_budget_warning",
  "power_channel_budget_exceeded",
]);

export function getProblemStatus(
  bundle: PagesModelBundle,
  entityId: string,
  excludedCodes?: ReadonlySet<string>,
): CheckStatus {
  let status: CheckStatus = "ok";
  for (const problem of bundle.problems) {
    if (problem.entity_id === entityId && !excludedCodes?.has(problem.code)) {
      status = worstStatus(status, problem.severity === "error" ? "error" : "warning");
    }
  }
  return status;
}

/**
 * Returns problem severity for a PowerRail/PowerChannel excluding per-PowerMode
 * budget threshold problems (which are evaluated per active PowerMode from
 * `budgets.power.*.modes[activePowerMode].status`).
 */
export function getNonModePowerProblemStatus(
  bundle: PagesModelBundle,
  entityId: string,
): CheckStatus {
  let status: CheckStatus = "ok";
  for (const problem of bundle.problems) {
    if (problem.entity_id === entityId && !POWER_MODE_BUDGET_PROBLEM_CODES.has(problem.code)) {
      status = worstStatus(status, problem.severity === "error" ? "error" : "warning");
    }
  }
  return status;
}

interface AdjacencyMaps {
  upstream: Map<string, Set<string>>;
  downstream: Map<string, Set<string>>;
  related: Map<string, Set<string>>;
}

function addSetEdge(map: Map<string, Set<string>>, from: string, to: string) {
  if (from === to) {
    return;
  }
  let set = map.get(from);
  if (!set) {
    set = new Set<string>();
    map.set(from, set);
  }
  set.add(to);
}

export interface TraceabilityOptions {
  excludePower?: boolean;
}

const POWER_ENTITY_KINDS = new Set(["power_rail", "power_channel"]);

function collectPowerEntityIds(bundle: PagesModelBundle): Set<string> {
  const ids = new Set<string>();
  for (const rail of bundle.model.power_rails) {
    ids.add(rail.id);
  }
  for (const ch of bundle.model.power_channels) {
    ids.add(ch.id);
  }
  for (const [id, entry] of Object.entries(bundle.traceability)) {
    if (entry.kind !== "data_element" && POWER_ENTITY_KINDS.has(entry.kind)) {
      ids.add(id);
    }
  }
  return ids;
}

function buildAdjacencyMaps(
  bundle: PagesModelBundle,
  excludedIds?: Set<string>,
): AdjacencyMaps {
  const upstream = new Map<string, Set<string>>();
  const downstream = new Map<string, Set<string>>();
  const related = new Map<string, Set<string>>();
  const isExcluded = (id: string) => Boolean(excludedIds?.has(id));

  for (const [entityId, entry] of Object.entries(bundle.traceability)) {
    if (isExcluded(entityId)) continue;
    for (const up of entry.upstream) {
      if (!isExcluded(up)) addSetEdge(upstream, entityId, up);
    }
    for (const down of entry.downstream) {
      if (!isExcluded(down)) addSetEdge(downstream, entityId, down);
    }
    for (const rel of entry.related) {
      if (!isExcluded(rel)) addSetEdge(related, entityId, rel);
    }
  }

  // Older bundles lack nested DataElement trace entries.
  for (const signal of bundle.model.interfaces) {
    for (const element of signal.data_elements ?? []) {
      if (bundle.traceability[element.id]) continue;
      addSetEdge(upstream, signal.id, element.id);
      addSetEdge(downstream, element.id, signal.id);
    }
  }
  for (const pdu of bundle.model.pdus ?? []) {
    for (const { element } of pdu.mappings) {
      if (!element || bundle.traceability[element]) continue;
      addSetEdge(upstream, element, pdu.id);
      addSetEdge(downstream, pdu.id, element);
    }
  }

  // Augment with ComputePartition hierarchy: Node -> ComputePartition -> LogicalFunction
  for (const node of bundle.model.nodes) {
    for (const part of node.partitions) {
      if (bundle.traceability[part.id]) continue;
      addSetEdge(upstream, part.id, node.id);
      addSetEdge(downstream, node.id, part.id);
      addSetEdge(related, part.id, node.id);
      addSetEdge(related, node.id, part.id);
    }
  }

  for (const alloc of bundle.model.function_allocations) {
    if (alloc.partition && !bundle.traceability[alloc.partition]) {
      upstream.get(alloc.function)?.delete(alloc.node);
      downstream.get(alloc.node)?.delete(alloc.function);
      addSetEdge(upstream, alloc.function, alloc.partition);
      addSetEdge(downstream, alloc.partition, alloc.function);
      addSetEdge(related, alloc.partition, alloc.function);
      addSetEdge(related, alloc.function, alloc.partition);
      addSetEdge(related, alloc.partition, alloc.id);
      addSetEdge(related, alloc.id, alloc.partition);
    }
  }

  return { upstream, downstream, related };
}

function collectTransitive(
  startId: string,
  adjacency: Map<string, Set<string>>,
): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const neighbor of adjacency.get(startId) ?? []) {
    if (neighbor !== startId && !visited.has(neighbor)) {
      visited.add(neighbor);
      queue.push(neighbor);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (next !== startId && !visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return visited;
}

export function computeTraceabilityChain(
  bundle: PagesModelBundle,
  selectedEntityId: string | null | undefined,
  options?: TraceabilityOptions,
): TraceabilityChain | null {
  if (!selectedEntityId) {
    return null;
  }

  let excludedIds: Set<string> | undefined;
  if (options?.excludePower) {
    const powerIds = collectPowerEntityIds(bundle);
    if (!powerIds.has(selectedEntityId)) {
      excludedIds = powerIds;
    }
  }

  const maps = buildAdjacencyMaps(bundle, excludedIds);
  const directUpSet = maps.upstream.get(selectedEntityId) ?? new Set<string>();
  const directDownSet = maps.downstream.get(selectedEntityId) ?? new Set<string>();
  const directRelSet = maps.related.get(selectedEntityId) ?? new Set<string>();

  const upstream = collectTransitive(selectedEntityId, maps.upstream);
  const downstream = collectTransitive(selectedEntityId, maps.downstream);

  // Related excludes direct/transitive upstream & downstream so related captures
  // non-directed physical adjacency (e.g., Network <-> Link <-> Node) cleanly
  const related = new Set<string>();
  for (const relId of directRelSet) {
    if (relId !== selectedEntityId && !upstream.has(relId) && !downstream.has(relId)) {
      related.add(relId);
    }
  }

  return {
    selectedId: selectedEntityId,
    upstream,
    downstream,
    related,
    directUpstream: Array.from(directUpSet).sort(),
    directDownstream: Array.from(directDownSet).sort(),
    directRelated: Array.from(related).sort(),
  };
}

export function getEntityTraceRole(
  entityId: string,
  chain: TraceabilityChain | null | undefined,
): TraceRole {
  if (!chain) {
    return "none";
  }
  if (entityId === chain.selectedId) {
    return "selected";
  }
  const isUp = chain.upstream.has(entityId);
  const isDown = chain.downstream.has(entityId);
  if (isUp && isDown) {
    return "both";
  }
  if (isUp) {
    return "upstream";
  }
  if (isDown) {
    return "downstream";
  }
  if (chain.related.has(entityId)) {
    return "related";
  }
  return "dimmed";
}

export function getEdgeTraceRole(
  entityId: string,
  sourceId: string,
  targetId: string,
  chain: TraceabilityChain | null | undefined,
): TraceRole {
  if (!chain) {
    return "none";
  }
  const directRole = getEntityTraceRole(entityId, chain);
  if (directRole !== "dimmed") {
    return directRole;
  }

  const srcRole = getEntityTraceRole(sourceId, chain);
  const tgtRole = getEntityTraceRole(targetId, chain);
  if (srcRole === "dimmed" || tgtRole === "dimmed") {
    return "dimmed";
  }
  if (
    (srcRole === "upstream" || srcRole === "both") &&
    (tgtRole === "selected" || tgtRole === "upstream" || tgtRole === "both")
  ) {
    return "upstream";
  }
  if (
    (srcRole === "selected" || srcRole === "downstream" || srcRole === "both") &&
    (tgtRole === "downstream" || tgtRole === "both")
  ) {
    return "downstream";
  }
  if (srcRole === "related" || tgtRole === "related") {
    return "related";
  }
  return "dimmed";
}

export function isActiveTraceRole(role: TraceRole): boolean {
  return (
    role === "selected" ||
    role === "upstream" ||
    role === "downstream" ||
    role === "both" ||
    role === "related"
  );
}

export function traceStrokeColor(role: TraceRole, fallback: string): string {
  switch (role) {
    case "selected":
      return "#38bdf8";
    case "upstream":
      return "#22d3ee";
    case "downstream":
      return "#c084fc";
    case "both":
      return "#fb7185";
    case "related":
      return "#60a5fa";
    case "dimmed":
    case "none":
      return fallback;
  }
}
