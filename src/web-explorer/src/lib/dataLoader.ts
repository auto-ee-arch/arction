import type { BehaviorViewpoint, GraphPayload, PortalManifest, SafetyViewpoint } from '../types/graph';

const EMPTY_BEHAVIOR: BehaviorViewpoint = {
  state_machines: [],
  sequences: [],
  timing_constraints: [],
  timing: {
    latency_model: 'wcrt',
    can_stuffing: 'iso_11898_1',
    chains: [],
    can_rta: [],
  },
};

const EMPTY_SAFETY: SafetyViewpoint = {
  fmea: [],
  fault_trees: [],
  single_point_faults: [],
};

/**
 * Normalize v2.0 / v2.1 graph snapshots so v2.0 datasets load seamlessly without crashing.
 */
export function normalizeGraphPayload(raw: GraphPayload): GraphPayload {
  return {
    ...raw,
    viewpoints: {
      ...raw.viewpoints,
      physical: {
        ...raw.viewpoints.physical,
        harnesses: raw.viewpoints.physical.harnesses ?? [],
      },
      behavior: raw.viewpoints.behavior ?? EMPTY_BEHAVIOR,
      safety: raw.viewpoints.safety ?? EMPTY_SAFETY,
    },
    traceability: {
      ...raw.traceability,
      requirements_matrix: raw.traceability.requirements_matrix ?? [],
      artifacts: raw.traceability.artifacts ?? {},
      artifact_hashes: raw.traceability.artifact_hashes ?? {},
    },
  };
}

let manifestCache: Promise<PortalManifest> | null = null;
const snapshotCache = new Map<string, Promise<GraphPayload>>();

/**
 * Resolve Vite BASE_URL cleanly with a guaranteed trailing slash.
 */
export function resolveDataBaseUrl(): string {
  const base = import.meta.env.BASE_URL || '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/**
 * Fetch and cache `${BASE_URL}data/manifest.json`.
 */
export async function fetchManifest(): Promise<PortalManifest> {
  if (manifestCache) {
    return manifestCache;
  }
  const url = `${resolveDataBaseUrl()}data/manifest.json`;
  const promise = fetch(url)
    .then(async (res) => {
      if (!res.ok) {
        throw new Error(`Failed to load manifest (${res.status} ${res.statusText}) from ${url}`);
      }
      return (await res.json()) as PortalManifest;
    })
    .catch((err) => {
      manifestCache = null;
      throw err;
    });
  manifestCache = promise;
  return promise;
}

/**
 * Fetch and cache a normalized graph snapshot JSON payload by relative manifest path.
 */
export async function fetchSnapshot(path: string): Promise<GraphPayload> {
  const normalizedPath = path.replace(/^\/+/, '');
  const cached = snapshotCache.get(normalizedPath);
  if (cached) {
    return cached;
  }
  const url = `${resolveDataBaseUrl()}data/${normalizedPath}`;
  const promise = fetch(url)
    .then(async (res) => {
      if (!res.ok) {
        throw new Error(
          `Failed to load snapshot '${normalizedPath}' (${res.status} ${res.statusText})`,
        );
      }
      return normalizeGraphPayload((await res.json()) as GraphPayload);
    })
    .catch((err) => {
      snapshotCache.delete(normalizedPath);
      throw err;
    });
  snapshotCache.set(normalizedPath, promise);
  return promise;
}

/**
 * Clear in-memory manifest and snapshot caches (intended for tests or forced reloads).
 */
export function clearDataCache(): void {
  manifestCache = null;
  snapshotCache.clear();
}
