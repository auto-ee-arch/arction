import type {
  BusLoadDelta,
  DiffResult,
  DiffStatus,
  EntityFieldDiff,
  EntitySnapshot,
  GraphPayload,
} from '../types/graph';

function formatSummaryValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function computeEntityFieldDiffs(
  baseEnt: EntitySnapshot,
  headEnt: EntitySnapshot,
): EntityFieldDiff[] {
  const diffs: EntityFieldDiff[] = [];

  if (baseEnt.name !== headEnt.name) {
    diffs.push({ field: 'name', before: baseEnt.name, after: headEnt.name });
  }
  if (baseEnt.asil !== headEnt.asil) {
    diffs.push({ field: 'asil', before: formatSummaryValue(baseEnt.asil), after: formatSummaryValue(headEnt.asil) });
  }
  if (baseEnt.kind !== headEnt.kind) {
    diffs.push({ field: 'kind', before: baseEnt.kind, after: headEnt.kind });
  }

  const summaryKeys = Array.from(
    new Set([...Object.keys(baseEnt.summary ?? {}), ...Object.keys(headEnt.summary ?? {})]),
  ).sort();

  for (const key of summaryKeys) {
    const beforeVal = formatSummaryValue(baseEnt.summary?.[key]);
    const afterVal = formatSummaryValue(headEnt.summary?.[key]);
    if (beforeVal !== afterVal) {
      diffs.push({
        field: `summary.${key}`,
        before: beforeVal,
        after: afterVal,
      });
    }
  }

  if (diffs.length === 0 && baseEnt.hash !== headEnt.hash) {
    diffs.push({
      field: 'content_hash',
      before: baseEnt.hash.slice(0, 12),
      after: headEnt.hash.slice(0, 12),
    });
  }

  return diffs;
}

/**
 * Compute deterministic client-side semantic diff between `basePayload` and `headPayload`.
 * Uses O(N) entity hash & summary comparisons so 52-ECU / 1,328-signal snapshots diff in < 20ms.
 */
export function computeSemanticDiff(
  basePayload: GraphPayload,
  headPayload: GraphPayload,
): DiffResult {
  const baseEntities = basePayload.entities;
  const headEntities = headPayload.entities;

  const allIds = Array.from(
    new Set([...Object.keys(baseEntities), ...Object.keys(headEntities)]),
  ).sort();

  const addedIds: string[] = [];
  const removedIds: string[] = [];
  const modifiedIds: string[] = [];
  const fieldDiffs: Record<string, EntityFieldDiff[]> = {};
  const statusById = new Map<string, DiffStatus>();
  let unchangedCount = 0;

  for (let i = 0; i < allIds.length; i++) {
    const id = allIds[i];
    if (!id) {
      continue;
    }
    const baseEnt = baseEntities[id];
    const headEnt = headEntities[id];

    if (!baseEnt && headEnt) {
      addedIds.push(id);
      statusById.set(id, 'added');
    } else if (baseEnt && !headEnt) {
      removedIds.push(id);
      statusById.set(id, 'removed');
    } else if (baseEnt && headEnt) {
      if (baseEnt.hash !== headEnt.hash) {
        modifiedIds.push(id);
        statusById.set(id, 'modified');
        fieldDiffs[id] = computeEntityFieldDiffs(baseEnt, headEnt);
      } else {
        unchangedCount += 1;
        statusById.set(id, 'unchanged');
      }
    }
  }

  const baseBusMap = new Map(basePayload.viewpoints.network.buses.map((b) => [b.id, b]));
  const headBusMap = new Map(headPayload.viewpoints.network.buses.map((b) => [b.id, b]));
  const busIds = Array.from(new Set([...baseBusMap.keys(), ...headBusMap.keys()])).sort();

  const busLoadDeltas: BusLoadDelta[] = busIds.map((busId) => {
    const baseBus = baseBusMap.get(busId);
    const headBus = headBusMap.get(busId);
    const basePct = baseBus?.load_percent ?? 0;
    const headPct = headBus?.load_percent ?? 0;
    return {
      busId,
      busName: headBus?.name ?? baseBus?.name ?? busId,
      busType: headBus?.bus_type ?? baseBus?.bus_type ?? 'UNKNOWN',
      basePct,
      headPct,
      deltaPct: Number((headPct - basePct).toFixed(4)),
    };
  });

  return {
    addedIds,
    removedIds,
    modifiedIds,
    unchangedCount,
    fieldDiffs,
    busLoadDeltas,
    statusById,
  };
}
