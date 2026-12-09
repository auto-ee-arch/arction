import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Navigate,
  Route,
  Routes,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { DiffSummaryPanel } from './components/DiffSummaryPanel';
import { FunctionalView } from './components/FunctionalView';
import { HeaderBar } from './components/HeaderBar';
import { InspectorDrawer } from './components/InspectorDrawer';
import { NetworkView } from './components/NetworkView';
import { PhysicalView } from './components/PhysicalView';
import { PowerView } from './components/PowerView';
import { SearchModal } from './components/SearchModal';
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

const VALID_VIEWPOINTS = new Set<ViewpointId>(['functional', 'network', 'physical', 'power']);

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

  const activeDataset = params.dataset ?? fallbackSnap?.dataset ?? '';
  const activeRelease = params.release ?? fallbackSnap?.release ?? '';
  const activeVariant = params.variant ?? fallbackSnap?.variant ?? '';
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

  const [payload, setPayload] = useState<GraphPayload | null>(null);
  const [basePayload, setBasePayload] = useState<GraphPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [tracedRootId, setTracedRootId] = useState<string | null>(null);
  const [activeChainId, setActiveChainId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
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
          setPayload(data);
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
      return;
    }
    let cancelled = false;
    fetchSnapshot(compareSnapshot.path)
      .then((data) => {
        if (!cancelled) {
          setBasePayload(data);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBasePayload(null);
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
    if (!payload || !tracedRootId) {
      return new Set<string>();
    }
    return traceEntityBidirectional(payload.traceability, tracedRootId).visitedIds;
  }, [payload, tracedRootId]);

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
      activeViewpoint === 'functional' ? activeChainId : null,
    );
  }, [payload, activeViewpoint, traceIds, activeChainId]);

  const traceActive = Boolean(tracedRootId) || Boolean(activeViewpoint === 'functional' && activeChainId);

  const navigateToSnapshot = useCallback(
    (dataset: string, release: string, variant: string, viewpoint: ViewpointId) => {
      const qs = searchParams.toString();
      const target = `/${dataset}/${release}/${variant}/${viewpoint}${qs ? `?${qs}` : ''}`;
      navigate(target);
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
    navigateToSnapshot(nextDataset, nextRelease, nextVariant, activeViewpoint);
  };

  const handleReleaseChange = (nextRelease: string) => {
    const snap = manifest.snapshots.find(
      (s) => s.dataset === activeDataset && s.release === nextRelease && s.variant === activeVariant,
    ) ??
      manifest.snapshots.find((s) => s.dataset === activeDataset && s.release === nextRelease);
    setSelectedEntityId(null);
    setTracedRootId(null);
    setActiveChainId(null);
    navigateToSnapshot(
      activeDataset,
      nextRelease,
      snap?.variant ?? activeVariant,
      activeViewpoint,
    );
  };

  const handleVariantChange = (nextVariant: string) => {
    setSelectedEntityId(null);
    setTracedRootId(null);
    setActiveChainId(null);
    navigateToSnapshot(activeDataset, activeRelease, nextVariant, activeViewpoint);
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
          : activeViewpoint;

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
      setActiveChainId(searchMatch?.kind === 'chain' ? entityId : null);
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
        theme={theme}
        onDatasetChange={handleDatasetChange}
        onReleaseChange={handleReleaseChange}
        onVariantChange={handleVariantChange}
        onCompareChange={handleCompareChange}
        onOpenSearch={() => setSearchOpen(true)}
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
      />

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
              {activeViewpoint === 'functional' && (
                <FunctionalView
                  snapshotId={currentSnapshot.id}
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
                />
              )}
              {activeViewpoint === 'network' && (
                <NetworkView
                  snapshotId={currentSnapshot.id}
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
              {activeViewpoint === 'physical' && (
                <PhysicalView
                  snapshotId={currentSnapshot.id}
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
            </div>

            {selectedEntityId && (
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
      <div className="flex h-screen items-center justify-center bg-slate-950 p-6 text-sm text-rose-400">
        {error}
      </div>
    );
  }

  if (!manifest) {
    return (
      <div className="flex h-screen items-center justify-center bg-slate-950 p-6 text-xs text-slate-400">
        Loading Arction Architecture Portal...
      </div>
    );
  }

  const defaultSnap = getDefaultSnapshot(manifest);
  const defaultRoute = defaultSnap
    ? `/${defaultSnap.dataset}/${defaultSnap.release}/${defaultSnap.variant}/functional`
    : '/';

  return (
    <Routes>
      <Route path="/:dataset/:release/:variant/:viewpoint" element={<ExplorerShell manifest={manifest} />} />
      <Route path="/" element={<Navigate to={defaultRoute} replace />} />
      <Route path="*" element={<Navigate to={defaultRoute} replace />} />
    </Routes>
  );
}

export default App;
