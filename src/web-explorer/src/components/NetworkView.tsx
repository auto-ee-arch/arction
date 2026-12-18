import { useEffect, useMemo, useState } from 'react';
import { getHealthBarColor, getHealthTextColor } from '../lib/badgeStyles';
import type { DiffResult, GraphPayload } from '../types/graph';
import {
  ArchitectureCanvas,
  type CanvasEdgeInput,
  type CanvasNodeInput,
} from './ArchitectureCanvas';
import { FrameBitMatrix } from './FrameBitMatrix';
import { NetworkAnalysis } from '../studio/NetworkAnalysis';
import { ServiceCatalog } from './ServiceCatalog';

interface NetworkViewProps {
  snapshotId: string;
  compareSnapshotId?: string | null;
  payload: GraphPayload;
  basePayload: GraphPayload | null;
  diffResult: DiffResult | null;
  selectedEntityId: string | null;
  highlightedNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  traceActive: boolean;
  focusIds?: ReadonlySet<string> | null;
  focusKey?: string;
  onSelectEntity: (entityId: string) => void;
  onJumpToEntity?: (entityId: string) => void;
}

function formatBitrate(kbps: number, dataKbps: number | null): string {
  const fmt = (k: number) =>
    k >= 1_000_000 ? `${k / 1_000_000} Gbps` : k >= 1000 ? `${k / 1000} Mbps` : `${k} kbps`;
  const base = fmt(kbps);
  if (dataKbps) {
    return `${base} / FD ${fmt(dataKbps)}`;
  }
  return base;
}

export function NetworkView({
  snapshotId,
  compareSnapshotId,
  payload,
  basePayload,
  diffResult,
  selectedEntityId,
  highlightedNodeIds,
  highlightedEdgeIds,
  traceActive,
  focusIds,
  focusKey,
  onSelectEntity,
  onJumpToEntity,
}: NetworkViewProps) {
  const [selectedBusId, setSelectedBusId] = useState<string | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<'frames' | 'services' | 'topology' | 'analysis'>('frames');

  // Reset bus filter when switching snapshots/datasets
  useEffect(() => {
    setSelectedBusId(null);
  }, [snapshotId]);

  // Switch sub-tab automatically when jumping to a service, frame, or signal
  useEffect(() => {
    if (!selectedEntityId) {
      return;
    }
    if (selectedEntityId.startsWith('svc:')) {
      setActiveSubTab('services');
    } else if (selectedEntityId.startsWith('frm:') || selectedEntityId.startsWith('sig:')) {
      setActiveSubTab('frames');
    }
  }, [selectedEntityId]);

  const vp = payload.viewpoints.network;

  const canvasNodes: CanvasNodeInput[] = useMemo(() => {
    const map = new Map<string, CanvasNodeInput>();
    for (const n of vp.nodes) {
      map.set(n.id, {
        id: n.id,
        kind: n.kind,
        name: n.name,
        subtitle: n.kind === 'bus' ? n.bus_type : n.ecu_type,
        asil: n.asil,
        status: n.status,
        metaLine:
          n.kind === 'bus'
            ? `${n.bus_type === 'AUTOMOTIVE_ETHERNET' ? 'SOA' : `Load ${n.load_percent ?? 0}%`}${n.vlan_id !== null && n.vlan_id !== undefined ? ` · VLAN ${n.vlan_id}` : ''}`
            : n.ip_address ?? undefined,
        diffStatus: diffResult?.statusById.get(n.id),
      });
    }
    if (basePayload && diffResult) {
      for (const baseNode of basePayload.viewpoints.network.nodes) {
        if (!map.has(baseNode.id) && diffResult.statusById.get(baseNode.id) === 'removed') {
          map.set(baseNode.id, {
            id: baseNode.id,
            kind: baseNode.kind,
            name: baseNode.name,
            subtitle: baseNode.id,
            asil: baseNode.asil,
            metaLine: 'Removed in active snapshot',
            diffStatus: 'removed',
          });
        }
      }
    }
    const all = Array.from(map.values());
    return focusIds ? all.filter((n) => focusIds.has(n.id)) : all;
  }, [vp.nodes, basePayload, diffResult, focusIds]);

  const canvasEdges: CanvasEdgeInput[] = useMemo(() => {
    const edges: CanvasEdgeInput[] = vp.edges.map((e) => {
      const refId = e.frame_ref ?? e.service_ref ?? e.signal_ref;
      const diffStatus = refId ? diffResult?.statusById.get(refId) : undefined;
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        label: e.label,
        kind: e.kind,
        diffStatus,
      };
    });
    if (basePayload && diffResult) {
      const existingIds = new Set(edges.map((e) => e.id));
      for (const be of basePayload.viewpoints.network.edges) {
        const refId = be.frame_ref ?? be.service_ref ?? be.signal_ref;
        const isRemoved =
          (refId && diffResult.statusById.get(refId) === 'removed') ||
          diffResult.statusById.get(be.source) === 'removed' ||
          diffResult.statusById.get(be.target) === 'removed';
        if (isRemoved && !existingIds.has(be.id)) {
          edges.push({
            id: `removed::${be.id}`,
            source: be.source,
            target: be.target,
            label: be.label,
            kind: be.kind,
            diffStatus: 'removed',
          });
        }
      }
    }
    const visibleIds = focusIds ? new Set(canvasNodes.map((n) => n.id)) : null;
    return visibleIds
      ? edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target))
      : edges;
  }, [vp.edges, basePayload, diffResult, focusIds, canvasNodes]);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4 space-y-4">
      {/* Bus Load Heatmap */}
      <section aria-label="Bus Load Heatmap">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
            Bus Load Heatmap ({vp.buses.length} buses)
          </h2>
          {selectedBusId && (
            <button
              type="button"
              onClick={() => setSelectedBusId(null)}
              className="text-xs font-medium text-cyan-600 hover:underline dark:text-cyan-400"
            >
              Show all buses
            </button>
          )}
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          {vp.buses.map((bus) => {
            const isSelected = selectedBusId === bus.id;
            const barWidth = Math.min(100, Math.max(2, bus.load_percent));
            return (
              <button
                key={bus.id}
                type="button"
                onClick={() => {
                  const nextBus = isSelected ? null : bus.id;
                  setSelectedBusId(nextBus);
                  if (nextBus) {
                    onSelectEntity(bus.id);
                  }
                }}
                className={`rounded-lg border p-3 text-left transition ${
                  isSelected
                    ? 'border-cyan-500 bg-cyan-500/10 ring-1 ring-cyan-500/40'
                    : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {bus.name}
                  </span>
                  {bus.bus_type === 'AUTOMOTIVE_ETHERNET' ? (
                    <span className="font-mono text-[11px] font-semibold text-cyan-600 dark:text-cyan-400">
                      N/A (SOA)
                    </span>
                  ) : (
                    <span className={`font-mono text-xs font-bold ${getHealthTextColor(bus.status)}`}>
                      {bus.load_percent.toFixed(2)}%
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-1 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                  <span className="truncate">
                    {bus.bus_type} &middot; {formatBitrate(bus.bitrate_kbps, bus.data_bitrate_kbps)}
                  </span>
                  {bus.security_zone && (
                    <span className="shrink-0 rounded bg-slate-100 px-1 py-0.5 text-[9px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      {bus.security_zone}
                    </span>
                  )}
                </div>
                {bus.bus_type !== 'AUTOMOTIVE_ETHERNET' && (
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                    <div
                      className={`h-full rounded-full ${getHealthBarColor(bus.status)}`}
                      style={{ width: `${barWidth}%` }}
                    />
                  </div>
                )}
                <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-slate-500 dark:text-slate-400">
                  <span>
                    {bus.frame_count} frm &middot; {bus.service_count} svc
                  </span>
                  <span>
                    {bus.bus_type === 'AUTOMOTIVE_ETHERNET'
                      ? bus.vlan_id !== null
                        ? `VLAN ${bus.vlan_id}`
                        : 'Ethernet'
                      : `warn ${bus.warn_threshold_pct}% / err ${bus.error_threshold_pct}%`}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Sub-navigation for Frame Matrix / SOA Services / Topology Canvas */}
      <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800">
        {[
          ...(payload.network_analysis && Object.keys(payload.network_analysis).length
            ? [{ id: 'analysis' as const, label: 'Ethernet Analysis' }] : []),
          { id: 'frames' as const, label: `Frame Bit-Layout (${vp.frames.length})` },
          { id: 'services' as const, label: `SOA Service Catalog (${vp.services.length})` },
          { id: 'topology' as const, label: `Network Topology Graph (${vp.nodes.length} nodes)` },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveSubTab(tab.id)}
            className={`border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeSubTab === tab.id
                ? 'border-cyan-500 text-cyan-600 dark:border-cyan-400 dark:text-cyan-300'
                : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeSubTab === 'analysis' && (
        <div className="explorer-studio-panel rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <NetworkAnalysis
            report={payload.network_analysis}
            onTopology={onJumpToEntity ?? onSelectEntity}
          />
        </div>
      )}

      {activeSubTab === 'frames' && (
        <FrameBitMatrix
          frames={
            focusIds
              ? vp.frames.filter(
                  (f) =>
                    focusIds.has(f.id) ||
                    f.bit_layout.signals.some((s) => focusIds.has(s.signal_ref)),
                )
              : vp.frames
          }
          baseFrames={basePayload?.viewpoints.network.frames}
          diffResult={diffResult}
          selectedEntityId={selectedEntityId}
          selectedBusId={selectedBusId}
          onSelectEntity={onSelectEntity}
        />
      )}

      {activeSubTab === 'services' && (
        <ServiceCatalog
          services={focusIds ? vp.services.filter((s) => focusIds.has(s.id)) : vp.services}
          baseServices={basePayload?.viewpoints.network.services}
          diffResult={diffResult}
          selectedBusId={selectedBusId}
          onSelectEntity={onSelectEntity}
        />
      )}

      {activeSubTab === 'topology' && (
        <div className="h-[520px] min-h-[420px] overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800">
          <ArchitectureCanvas
            snapshotId={snapshotId}
            viewpoint="network"
            nodes={canvasNodes}
            edges={canvasEdges}
            selectedEntityId={selectedEntityId}
            highlightedNodeIds={highlightedNodeIds}
            highlightedEdgeIds={highlightedEdgeIds}
            traceActive={traceActive}
            cacheTag={`${compareSnapshotId ? `diff:${compareSnapshotId}` : ''}${focusKey ? `:fn:${focusKey}` : ''}`}
            onSelectNode={onSelectEntity}
          />
        </div>
      )}
    </div>
  );
}
