import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Navigate,
  Route,
  Routes,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { BehaviorView } from './components/BehaviorView';
import { DiffSummaryPanel } from './components/DiffSummaryPanel';
import { VariantsPanel } from './components/VariantsPanel';
import { FocusBar, RelatedObjectsPanel, focusFromIndex, focusHighlightIds, useFocusMode } from './components/FunctionFocus';
import { FunctionFilterBar, type FunctionFilterDepth, type FunctionFilterOption } from './components/FunctionFilterBar';
import { ExplorerCybersecurityView, ExplorerDiagnosticsView, ExplorerQosView } from './components/V08ExplorerViews';
import { FunctionalView, type FunctionalFilters } from './components/FunctionalView';
import { isNativeArchitectureSchema } from './lib/schemaVersion';
import { HeaderBar } from './components/HeaderBar';
import { InspectorDrawer } from './components/InspectorDrawer';
import { NetworkView } from './components/NetworkView';
import { OverviewView } from './components/OverviewView';
import { PhysicalView } from './components/PhysicalView';
import { PowerView } from './components/PowerView';
import { SafetyView } from './components/SafetyView';
import { SearchModal } from './components/SearchModal';
import { TraceabilityMatrix } from './components/TraceabilityMatrix';
import { ViewpointTabs } from './components/ViewpointTabs';
import { fetchManifest, fetchSnapshot } from './lib/dataLoader';
import { computeSemanticDiff } from './lib/diffEngine';
import {
  extractViewpointTraceHighlight,
  traceEntityBidirectional,
} from './lib/traceability';
import type {
  GraphPayload,
  PortalManifest,
  SearchIndexEntry,
  SnapshotMeta,
  ViewpointId,
} from './types/graph';

const VALID_VIEWPOINTS = new Set<ViewpointId>([
  'overview',
  'functional',
  'network',
  'physical',
  'power',
  'behavior',
  'safety',
  'variants',
  'qos',
  'diagnostics',
  'cybersecurity',
]);

function normalizeViewpoint(raw: string | undefined): ViewpointId {
  if (raw && VALID_VIEWPOINTS.has(raw as ViewpointId)) {
    return raw as ViewpointId;
  }
  return 'functional';
}

function getDefaultSnapshot(manifest: PortalManifest): SnapshotMeta | undefined {
  return (
    manifest.snapshots.find((s) => s.id === manifest.default_snapshot_id) ??
    manifest.snapshots.find((s) => s.is_default) ??
    manifest.snapshots[0]
  );
}

function safeDecode(raw: string | undefined): string {
  if (!raw) {
    return '';
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function inferViewpointFromEntityId(entityId: string): ViewpointId | null {
  if (entityId.startsWith('fm:')) return 'safety';
  if (entityId.startsWith('sm:') || entityId.startsWith('seq:') || entityId.startsWith('tc:')) {
    return 'behavior';
  }
  if (
    entityId.startsWith('bind:') ||
    entityId.startsWith('route:') ||
    entityId.startsWith('frm:') ||
    entityId.startsWith('sig:') ||
    entityId.startsWith('svc:') ||
    entityId.startsWith('bus:')
  ) {
    return 'network';
  }
  if (
    entityId.startsWith('alloc:') ||
    entityId.startsWith('comp:') ||
    entityId.startsWith('fn:') ||
    entityId.startsWith('req:') ||
    entityId.startsWith('fc:')
  ) {
    return 'functional';
  }
  if (
    entityId.startsWith('link:') ||
    entityId.startsWith('pin:') ||
    entityId.startsWith('pinout:') ||
    entityId.startsWith('hrn:') ||
    entityId.startsWith('wire:') ||
    entityId.startsWith('ecu:')
  ) {
    return 'physical';
  }
  if (entityId.startsWith('pwr:')) return 'power';
  return null;
}

function buildSnapshotRoute(
  dataset: string,
  release: string,
  variant: string,
  viewpoint: ViewpointId,
  qs = '',
): string {
  const path = `/${encodeURIComponent(dataset)}/${encodeURIComponent(release)}/${encodeURIComponent(variant)}/${viewpoint}`;
  return qs ? `${path}?${qs}` : path;
}

function ExplorerShell({ manifest }: { manifest: PortalManifest }) {
  const params = useParams<{
    dataset: string;
    release: string;
    variant: string;
    viewpoint: string;
  }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const fallbackSnap = getDefaultSnapshot(manifest);

  const activeDataset = safeDecode(params.dataset) || fallbackSnap?.dataset || '';
  const activeRelease = safeDecode(params.release) || fallbackSnap?.release || '';
  const activeVariant = safeDecode(params.variant) || fallbackSnap?.variant || '';
  const activeViewpoint = normalizeViewpoint(params.viewpoint);

  const currentSnapshot = useMemo(() => {
    const exact = manifest.snapshots.find(
      (s) =>
        s.dataset === activeDataset &&
        s.release === activeRelease &&
        s.variant === activeVariant,
    );
    if (exact) {
      return exact;
    }
    const dsMatch = manifest.snapshots.find((s) => s.dataset === activeDataset);
    return dsMatch ?? fallbackSnap;
  }, [manifest.snapshots, activeDataset, activeRelease, activeVariant, fallbackSnap]);

  const compareSnapshotId = searchParams.get('compare');
  const compareSnapshot = useMemo(
    () =>
      compareSnapshotId
        ? manifest.snapshots.find((s) => s.id === compareSnapshotId) ?? null
        : null,
    [manifest.snapshots, compareSnapshotId],
  );

  const [loadedPayload, setLoadedPayload] = useState<{
    snapshotId: string;
    data: GraphPayload;
  } | null>(null);
  const [basePayload, setBasePayload] = useState<GraphPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);

  const payload =
    loadedPayload && currentSnapshot && loadedPayload.snapshotId === currentSnapshot.id
      ? loadedPayload.data
      : null;

  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [tracedRootId, setTracedRootId] = useState<string | null>(null);
  const [activeChainId, setActiveChainId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [traceMatrixOpen, setTraceMatrixOpen] = useState(false);
  const [highlightedVariant, setHighlightedVariant] = useState<string | null>(null);
  const [filters, setFilters] = useState<FunctionalFilters>({ query: '', tab: 'chains' });
  const [focusId, setFocusId] = useState<string | null>(null);
  const [focusDepth, setFocusDepth] = useState<FunctionFilterDepth>('all');
  const [followSelection, setFollowSelection] = useState(false);
  const [panelId, setPanelId] = useState<string | null>(null);
  const { enter, exit } = useFocusMode<{
    filters: FunctionalFilters; selectedEntityId: string | null; tracedRootId: string | null;
    activeChainId: string | null; panelId: string | null; highlightedVariant: string | null;
  }>();
  useEffect(() => {
    exit();
    setPanelId(null);
    setFocusId(null);
    setFilters({ query: '', tab: 'chains' });
    setHighlightedVariant(null);
  }, [currentSnapshot?.id, exit]);
  const lookup = useMemo(() => {
    const index = new Map(payload?.search_index.map((e) => [e.id, e]));
    return (id: string) => index.get(id);
  }, [payload]);
  const focusModel = useMemo(() => focusId
    ? focusFromIndex(payload?.architecture_views, focusId, lookup) : null, [focusId, payload, lookup]);
  const panelModel = useMemo(() => panelId
    ? focusFromIndex(payload?.architecture_views, panelId, lookup) : null, [panelId, payload, lookup]);
  const explorerFocusOptions = useMemo<FunctionFilterOption[]>(() => {
    const idx = payload?.architecture_views?.related_objects;
    if (!idx) return [];
    const opts: FunctionFilterOption[] = [];
    for (const id of Object.keys(idx.functions)) {
      opts.push({ id, name: lookup(id)?.name ?? id, kind: 'function' });
    }
    for (const id of Object.keys(idx.chains)) {
      opts.push({ id, name: lookup(id)?.name ?? id, kind: 'chain' });
    }
    return opts.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }, [payload, lookup]);
  const explorerFocusIds = useMemo<ReadonlySet<string> | null>(() => {
    if (!focusModel) return null;
    if (focusDepth === 'direct') {
      return new Set([focusModel.entityId, ...focusModel.groups.direct.map((i) => i.id)]);
    }
    return new Set(focusHighlightIds(focusModel));
  }, [focusModel, focusDepth]);
  useEffect(() => {
    if (!followSelection || !selectedEntityId) return;
    if (explorerFocusOptions.some((o) => o.id === selectedEntityId) && selectedEntityId !== focusId) {
      setFocusId(selectedEntityId);
    }
  }, [followSelection, selectedEntityId, explorerFocusOptions, focusId]);

  const [theme, setTheme] = useState<'dark' | 'light'>('dark');

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!currentSnapshot) {
      return;
    }
    let cancelled = false;
    setLoadError(null);
    fetchSnapshot(currentSnapshot.path)
      .then((data) => {
        if (!cancelled) {
          setLoadedPayload({ snapshotId: currentSnapshot.id, data });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentSnapshot]);

  useEffect(() => {
    if (!compareSnapshot) {
      setBasePayload(null);
      setCompareError(null);
      return;
    }
    let cancelled = false;
    setCompareError(null);
    fetchSnapshot(compareSnapshot.path)
      .then((data) => {
        if (!cancelled) {
          setBasePayload(data);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setBasePayload(null);
          setCompareError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [compareSnapshot]);

  const diffResult = useMemo(() => {
    if (!basePayload || !payload || compareSnapshot?.id === currentSnapshot?.id) {
      return null;
    }
    return computeSemanticDiff(basePayload, payload);
  }, [basePayload, payload, compareSnapshot?.id, currentSnapshot?.id]);

  const traceIds = useMemo(() => {
    if (focusModel) return new Set(focusHighlightIds(focusModel));
    if (!payload || !tracedRootId) {
      return new Set<string>();
    }
    const inHead = Boolean(payload.entities[tracedRootId]);
    const traceIndex =
      inHead || !basePayload ? payload.traceability : basePayload.traceability;
    return traceEntityBidirectional(traceIndex, tracedRootId).visitedIds;
  }, [payload, basePayload, tracedRootId, focusModel]);

  const { highlightedNodeIds, highlightedEdgeIds } = useMemo(() => {
    if (!payload) {
      return {
        highlightedNodeIds: new Set<string>(),
        highlightedEdgeIds: new Set<string>(),
      };
    }
    return extractViewpointTraceHighlight(
      payload,
      activeViewpoint,
      traceIds,
      activeViewpoint === 'functional' && !focusModel ? activeChainId : null,
    );
  }, [payload, activeViewpoint, traceIds, activeChainId, focusModel]);

  const traceActive =
    (Boolean(focusModel) || Boolean(tracedRootId) || Boolean(activeViewpoint === 'functional' && activeChainId)) &&
    (highlightedNodeIds.size > 0 || highlightedEdgeIds.size > 0);

  const navigateToSnapshot = useCallback(
    (
      dataset: string,
      release: string,
      variant: string,
      viewpoint: ViewpointId,
      preserveQuery = true,
    ) => {
      const qs = preserveQuery ? searchParams.toString() : '';
      navigate(buildSnapshotRoute(dataset, release, variant, viewpoint, qs));
    },
    [navigate, searchParams],
  );

  const handleDatasetChange = (nextDataset: string) => {
    const ds = manifest.datasets.find((d) => d.id === nextDataset);
    const nextRelease = ds?.releases[0] ?? 'main';
    const nextVariant =
      manifest.snapshots.find((s) => s.dataset === nextDataset && s.release === nextRelease)
        ?.variant ??
      ds?.variants[0] ??
      'default';
    setSelectedEntityId(null);
    setTracedRootId(null);
    setActiveChainId(null);
    // Drop ?compare= when switching datasets to avoid unintended cross-dataset diffs
    navigateToSnapshot(nextDataset, nextRelease, nextVariant, activeViewpoint, false);
  };

  const handleReleaseChange = (nextRelease: string) => {
    const resolvedDs = currentSnapshot?.dataset ?? activeDataset;
    const resolvedVar = currentSnapshot?.variant ?? activeVariant;
    const snap =
      manifest.snapshots.find(
        (s) => s.dataset === resolvedDs && s.release === nextRelease && s.variant === resolvedVar,
      ) ?? manifest.snapshots.find((s) => s.dataset === resolvedDs && s.release === nextRelease);
    setSelectedEntityId(null);
    setTracedRootId(null);
    setActiveChainId(null);
    navigateToSnapshot(resolvedDs, nextRelease, snap?.variant ?? resolvedVar, activeViewpoint);
  };

  const handleVariantChange = (nextVariant: string) => {
    const resolvedDs = currentSnapshot?.dataset ?? activeDataset;
    const resolvedRel = currentSnapshot?.release ?? activeRelease;
    setSelectedEntityId(null);
    setTracedRootId(null);
    setActiveChainId(null);
    navigateToSnapshot(resolvedDs, resolvedRel, nextVariant, activeViewpoint);
  };

  const handleCompareChange = (nextCompareId: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (nextCompareId) {
      next.set('compare', nextCompareId);
    } else {
      next.delete('compare');
    }
    setSearchParams(next);
  };

  const handleSelectEntity = useCallback((entityId: string) => {
    setSelectedEntityId(entityId);
    setTracedRootId(entityId);
    setActiveChainId(null);
  }, []);

  const handleSelectChain = useCallback((chainId: string | null) => {
    setActiveChainId(chainId);
    if (chainId) {
      setSelectedEntityId(chainId);
      setTracedRootId(null);
    } else {
      setTracedRootId(null);
    }
  }, []);

  const handleJumpToEntity = useCallback(
    (entityId: string) => {
      if (!payload || !currentSnapshot) {
        return;
      }
      const searchMatch =
        payload.search_index.find((e) => e.id === entityId) ??
        basePayload?.search_index.find((e) => e.id === entityId);

      const targetVp: ViewpointId =
        searchMatch && searchMatch.viewpoint !== 'requirements'
          ? searchMatch.viewpoint
          : searchMatch
            ? activeViewpoint
            : (inferViewpointFromEntityId(entityId) ?? activeViewpoint);

      if (targetVp !== activeViewpoint) {
        navigateToSnapshot(
          currentSnapshot.dataset,
          currentSnapshot.release,
          currentSnapshot.variant,
          targetVp,
        );
      }
      setSelectedEntityId(entityId);
      setTracedRootId(entityId);
      setActiveChainId(
        searchMatch?.kind === 'chain' || entityId.startsWith('fc:') ? entityId : null,
      );
    },
    [payload, basePayload, currentSnapshot, activeViewpoint, navigateToSnapshot],
  );

  const handleSelectSearchEntry = useCallback(
    (entry: SearchIndexEntry) => {
      handleJumpToEntity(entry.id);
    },
    [handleJumpToEntity],
  );

  if (!currentSnapshot) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-rose-500">
        No architecture snapshots available in manifest.json.
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--arction-bg)] text-[var(--arction-text)]">
      <HeaderBar
        datasets={manifest.datasets}
        snapshots={manifest.snapshots}
        activeDataset={currentSnapshot.dataset}
        activeRelease={currentSnapshot.release}
        activeVariant={currentSnapshot.variant}
        compareSnapshotId={compareSnapshot?.id ?? null}
        drcSummary={payload?.drc_summary ?? null}
        schemaVersion={payload?.meta.schema_version ?? manifest.schema_version}
        projectSchemaVersion={payload?.meta.project_schema_version}
        theme={theme}
        onDatasetChange={handleDatasetChange}
        onReleaseChange={handleReleaseChange}
        onVariantChange={handleVariantChange}
        onCompareChange={handleCompareChange}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenTraceability={() => setTraceMatrixOpen(true)}
        onOpenOverview={() =>
          navigateToSnapshot(
            currentSnapshot.dataset,
            currentSnapshot.release,
            currentSnapshot.variant,
            'overview',
          )
        }
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
      />

      <ViewpointTabs
        activeViewpoint={activeViewpoint}
        onSelectViewpoint={(vp) =>
          navigateToSnapshot(
            currentSnapshot.dataset,
            currentSnapshot.release,
            currentSnapshot.variant,
            vp,
          )
        }
        counts={payload?.meta.counts}
        isSchema12={isNativeArchitectureSchema(payload?.meta.project_schema_version)}
        projectSchemaVersion={payload?.meta.project_schema_version}
        variantCount={payload?.variants?.variants.length}
        blockerCount={payload?.readiness?.release_blockers.length}
      />

      {compareError && (
        <div
          role="alert"
          className="flex items-center justify-between border-b border-rose-500/30 bg-rose-500/10 px-4 py-1.5 text-xs text-rose-600 dark:text-rose-300"
        >
          <span>Compare baseline failed to load: {compareError}</span>
          <button
            type="button"
            onClick={() => handleCompareChange(null)}
            className="font-medium underline"
          >
            Clear
          </button>
        </div>
      )}

      {diffResult && payload && basePayload && compareSnapshot && (
        <DiffSummaryPanel
          diffResult={diffResult}
          baseLabel={`${compareSnapshot.release}/${compareSnapshot.variant}`}
          headLabel={`${currentSnapshot.release}/${currentSnapshot.variant}`}
          payload={payload}
          basePayload={basePayload}
          onFocusEntity={handleJumpToEntity}
          onClearDiff={() => handleCompareChange(null)}
        />
      )}

      {payload &&
        ['functional', 'network', 'physical'].includes(activeViewpoint) &&
        explorerFocusOptions.length > 0 && (() => {
          const vpNodes =
            activeViewpoint === 'functional'
              ? payload.viewpoints.functional.nodes
              : activeViewpoint === 'network'
                ? payload.viewpoints.network.nodes
                : payload.viewpoints.physical.nodes;
          const vpEdges =
            activeViewpoint === 'functional'
              ? payload.viewpoints.functional.edges
              : activeViewpoint === 'network'
                ? payload.viewpoints.network.edges
                : payload.viewpoints.physical.edges;
          const shownN = explorerFocusIds
            ? vpNodes.filter((n) => explorerFocusIds.has(n.id)).length
            : vpNodes.length;
          const shownE = explorerFocusIds
            ? vpEdges.filter((e) => explorerFocusIds.has(e.source) && explorerFocusIds.has(e.target)).length
            : vpEdges.length;
          return (
            <FunctionFilterBar
              variant="explorer"
              options={explorerFocusOptions}
              value={focusId ?? ''}
              onChange={(nextId) => setFocusId(nextId || null)}
              followSelection={followSelection}
              onFollowChange={setFollowSelection}
              depth={focusDepth}
              onDepthChange={setFocusDepth}
              shownNodes={shownN}
              totalNodes={vpNodes.length}
              shownEdges={shownE}
              totalEdges={vpEdges.length}
              onReset={() => {
                setFocusId(null);
                setPanelId(null);
                setFollowSelection(false);
                setFocusDepth('all');
              }}
            />
          );
        })()}

      {focusId && payload && (
        <FocusBar model={focusModel} entityId={focusId} panelOpen={panelId === focusId}
          error={focusModel ? undefined : 'No related-object data in this snapshot.'}
          onTogglePanel={() => setPanelId(panelId === focusId ? null : focusId)}
          onExit={() => {
            const saved = exit();
            setFocusId(null);
            if (!saved) return;
            setFilters(saved.filters);
            setPanelId(saved.panelId);
            setSelectedEntityId(saved.selectedEntityId);
            setTracedRootId(saved.tracedRootId);
            setActiveChainId(saved.activeChainId);
            setHighlightedVariant(saved.highlightedVariant);
            navigateToSnapshot(currentSnapshot.dataset, currentSnapshot.release, currentSnapshot.variant, 'functional');
          }}
        />
      )}

      <main className="relative flex min-h-0 flex-1 overflow-hidden">
        {loadError ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-rose-500">
            {loadError}
          </div>
        ) : !payload ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-slate-500">
            Loading architecture snapshot...
          </div>
        ) : (
          <>
            <div className="min-w-0 flex-1 overflow-hidden">
              {activeViewpoint === 'overview' && (
                <OverviewView
                  payload={payload}
                  onNavigateViewpoint={(vp) =>
                    navigateToSnapshot(
                      currentSnapshot.dataset,
                      currentSnapshot.release,
                      currentSnapshot.variant,
                      vp,
                    )
                  }
                  onOpenTraceability={() => setTraceMatrixOpen(true)}
                  onJumpToEntity={handleJumpToEntity}
                />
              )}
              {activeViewpoint === 'functional' && (
                <FunctionalView
                  focusId={focusModel?.entityId}
                  snapshotId={currentSnapshot.id}
                  compareSnapshotId={compareSnapshot?.id ?? null}
                  payload={payload}
                  basePayload={basePayload}
                  diffResult={diffResult}
                  selectedEntityId={selectedEntityId}
                  activeChainId={activeChainId}
                  highlightedNodeIds={highlightedNodeIds}
                  highlightedEdgeIds={highlightedEdgeIds}
                  traceActive={traceActive}
                  onSelectEntity={handleSelectEntity}
                  onSelectChain={handleSelectChain}
                  filters={filters}
                  onFilters={setFilters}
                  onShowRelated={setPanelId}
                  onFocus={(id) => {
                    enter(() => ({ filters, selectedEntityId, tracedRootId, activeChainId, panelId, highlightedVariant }));
                    setFilters({ ...filters, query: '' });
                    setFocusId(id);
                    setPanelId(id);
                  }}
                />
              )}
              {activeViewpoint === 'network' && (
                <NetworkView
                  snapshotId={currentSnapshot.id}
                  compareSnapshotId={compareSnapshot?.id ?? null}
                  payload={payload}
                  basePayload={basePayload}
                  diffResult={diffResult}
                  selectedEntityId={selectedEntityId}
                  highlightedNodeIds={highlightedNodeIds}
                  highlightedEdgeIds={highlightedEdgeIds}
                  traceActive={traceActive}
                  focusIds={explorerFocusIds}
                  focusKey={focusId ? `${focusId}:${focusDepth}` : ''}
                  onSelectEntity={handleSelectEntity}
                  onJumpToEntity={handleJumpToEntity}
                />
              )}
              {activeViewpoint === 'physical' && (
                <PhysicalView
                  focusId={focusModel?.entityId}
                  snapshotId={currentSnapshot.id}
                  compareSnapshotId={compareSnapshot?.id ?? null}
                  payload={payload}
                  basePayload={basePayload}
                  diffResult={diffResult}
                  selectedEntityId={selectedEntityId}
                  highlightedNodeIds={highlightedNodeIds}
                  highlightedEdgeIds={highlightedEdgeIds}
                  traceActive={traceActive}
                  onSelectEntity={handleSelectEntity}
                />
              )}
              {activeViewpoint === 'power' && (
                <PowerView
                  snapshotId={currentSnapshot.id}
                  compareSnapshotId={compareSnapshot?.id ?? null}
                  payload={payload}
                  basePayload={basePayload}
                  diffResult={diffResult}
                  selectedEntityId={selectedEntityId}
                  highlightedNodeIds={highlightedNodeIds}
                  highlightedEdgeIds={highlightedEdgeIds}
                  traceActive={traceActive}
                  onSelectEntity={handleSelectEntity}
                />
              )}
              {activeViewpoint === 'behavior' && (
                <BehaviorView
                  snapshotId={currentSnapshot.id}
                  payload={payload}
                  selectedEntityId={selectedEntityId}
                  diffResult={diffResult}
                  onJumpToEntity={handleJumpToEntity}
                />
              )}
              {activeViewpoint === 'variants' && (
                <VariantsPanel payload={payload.variants} selectedVariant={highlightedVariant}
                  onSelectVariant={setHighlightedVariant} onSelectEntity={handleJumpToEntity} />
              )}
              {activeViewpoint === 'safety' && (
                <SafetyView
                  snapshotId={currentSnapshot.id}
                  payload={payload}
                  selectedEntityId={selectedEntityId}
                  diffResult={diffResult}
                  onHighlightImpact={handleJumpToEntity}
                />
              )}
              {activeViewpoint === 'qos' && <ExplorerQosView data={payload.v08_views} />}
              {activeViewpoint === 'diagnostics' && <ExplorerDiagnosticsView data={payload.v08_views} />}
              {activeViewpoint === 'cybersecurity' && (
                <ExplorerCybersecurityView data={payload.v08_views} v09Data={payload.v09_views} />
              )}
            </div>

            {panelId && (
              <RelatedObjectsPanel className="m-2 w-80 shrink-0" model={panelModel}
                error={panelModel ? undefined : 'No related-object data in this snapshot.'}
                onNavigate={(id) => { setPanelId(null); handleJumpToEntity(id); }}
                onClose={() => setPanelId(null)} />
            )}
            {!panelId && selectedEntityId && (
              <InspectorDrawer
                entityId={selectedEntityId}
                payload={payload}
                basePayload={basePayload}
                diffResult={diffResult}
                traceActive={traceActive}
                onHighlightTrace={(id) => {
                  setTracedRootId(id);
                  setActiveChainId(null);
                }}
                onClearTrace={() => {
                  setTracedRootId(null);
                  setActiveChainId(null);
                }}
                onSelectEntity={handleJumpToEntity}
                onClose={() => {
                  setSelectedEntityId(null);
                  setTracedRootId(null);
                  setActiveChainId(null);
                }}
              />
            )}
          </>
        )}
      </main>

      <SearchModal
        open={searchOpen}
        entries={payload?.search_index ?? []}
        onClose={() => setSearchOpen(false)}
        onSelectEntry={handleSelectSearchEntry}
      />

      {traceMatrixOpen && payload && (
        <TraceabilityMatrix
          payload={payload}
          onClose={() => setTraceMatrixOpen(false)}
          onJumpToEntity={handleJumpToEntity}
        />
      )}
    </div>
  );
}

export function App() {
  const [manifest, setManifest] = useState<PortalManifest | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchManifest()
      .then((data) => {
        if (!cancelled) {
          setManifest(data);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return (
      <div className="flex h-screen items-center justify-center bg-[var(--arction-bg)] p-6 text-sm text-rose-500">
        {error}
      </div>
    );
  }

  if (!manifest) {
    return (
      <div className="flex h-screen items-center justify-center bg-[var(--arction-bg)] p-6 text-xs text-slate-500">
        Loading Arction Architecture Portal...
      </div>
    );
  }

  const defaultSnap = getDefaultSnapshot(manifest);
  if (!defaultSnap) {
    return (
      <div className="flex h-screen items-center justify-center bg-[var(--arction-bg)] p-8 text-sm text-rose-500">
        No architecture snapshots available in manifest.json.
      </div>
    );
  }

  const defaultRoute = buildSnapshotRoute(
    defaultSnap.dataset,
    defaultSnap.release,
    defaultSnap.variant,
    'functional',
  );

  return (
    <Routes>
      <Route path="/:dataset/:release/:variant/:viewpoint" element={<ExplorerShell manifest={manifest} />} />
      <Route path="/" element={<Navigate to={defaultRoute} replace />} />
      <Route path="*" element={<Navigate to={defaultRoute} replace />} />
    </Routes>
  );
}

export default App;
