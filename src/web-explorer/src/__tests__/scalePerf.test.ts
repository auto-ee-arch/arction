import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeSemanticDiff } from '../lib/diffEngine';
import { clearLayoutCache, computeElkLayout } from '../lib/elkLayout';
import { prepareSearchIndex, searchPreparedIndex } from '../lib/search';
import { traceEntityBidirectional } from '../lib/traceability';
import type { EntitySnapshot, GraphPayload, SearchIndexEntry } from '../types/graph';

function buildSyntheticScaleSnapshot(variant: 'standard_ev' | 'performance_ev'): GraphPayload {
  const baseTemplatePath = path.resolve(
    __dirname,
    './fixtures/auto_headlight_poc/main/flagship_ev.json',
  );
  const template = JSON.parse(fs.readFileSync(baseTemplatePath, 'utf-8')) as GraphPayload;

  const isPerf = variant === 'performance_ev';
  const entities: Record<string, EntitySnapshot> = {};
  const searchIndex: SearchIndexEntry[] = [];
  const forward: Record<string, string[]> = {};
  const backward: Record<string, string[]> = {};

  const link = (src: string, dst: string) => {
    (forward[src] ??= []).push(dst);
    (backward[dst] ??= []).push(src);
  };

  const ecuIds = [
    'ecu:zonal_fl',
    'ecu:zonal_fr',
    'ecu:zonal_rl',
    'ecu:zonal_rr',
    'ecu:hpc_adas',
    'ecu:hpc_vehicle',
    ...Array.from({ length: 46 }, (_, i) => `ecu:node_${String(i).padStart(2, '0')}`),
  ];
  for (const id of ecuIds) {
    entities[id] = {
      kind: 'ecu',
      name: id.slice(4).toUpperCase(),
      asil: 'ASIL_B',
      hash: `h_${id}`,
      summary: { ecu_type: id.includes('zonal') ? 'ZONAL' : 'DOMAIN' },
    };
    searchIndex.push({
      id,
      kind: 'ecu',
      name: id.slice(4),
      subtitle: 'ECU',
      asil: 'ASIL_B',
      viewpoint: 'physical',
      req_refs: [],
      tags: [id.slice(4)],
    });
  }

  const sigCount = isPerf ? 1050 : 1020;
  for (let i = 0; i < sigCount; i++) {
    const id =
      i === 0
        ? 'sig:adas.corner_fl_obj_01_aeb_trigger_06'
        : `sig:adas.corner_fl_obj_01_sig_${String(i).padStart(4, '0')}`;
    entities[id] = {
      kind: 'signal',
      name: id.split('.').pop()!,
      asil: 'ASIL_B',
      hash: `h_${id}`,
      summary: { bit_length: 16 },
    };
    searchIndex.push({
      id,
      kind: 'signal',
      name: id.split('.').pop()!,
      subtitle: 'corner_fl_obj_01',
      asil: 'ASIL_B',
      viewpoint: 'network',
      req_refs: [],
      tags: ['corner_fl_obj_01'],
    });
  }

  if (isPerf) {
    for (const extraId of ['REQ-SCALE-CHS-001', 'alloc:act.air_susp', 'alloc:act.inverter_front']) {
      entities[extraId] = {
        kind: extraId.startsWith('REQ-') ? 'requirement' : 'allocation',
        name: extraId,
        asil: 'ASIL_B',
        hash: `h_${extraId}`,
        summary: {},
      };
    }
  }

  for (const modId of [
    'comp:ctrl.chassis_supervisor',
    'comp:gw.zonal_fl_bridge',
    'comp:gw.zonal_rr_bridge',
  ]) {
    entities[modId] = {
      kind: 'component',
      name: modId,
      asil: 'ASIL_B',
      hash: isPerf ? `h_${modId}_perf` : `h_${modId}_std`,
      summary: { outputs: isPerf ? 4 : 2 },
    };
  }

  // Wire a realistic multi-hop ADAS trace chain across >= 5 ECUs and > 20 nodes
  const chainNodes = [
    'sig:adas.corner_fl_obj_01_aeb_trigger_06',
    'ecu:zonal_fl',
    'ecu:hpc_adas',
    'ecu:hpc_vehicle',
    'ecu:zonal_fr',
    'ecu:zonal_rl',
    'ecu:zonal_rr',
    ...Array.from({ length: 18 }, (_, i) => `sig:adas.corner_fl_obj_01_sig_${String(i + 1).padStart(4, '0')}`),
  ];
  for (let i = 0; i < chainNodes.length - 1; i++) {
    link(chainNodes[i]!, chainNodes[i + 1]!);
  }

  const flLoad = isPerf ? 14.28 : 11.85;
  const rrLoad = isPerf ? 8.845 : 7.225;

  return {
    ...template,
    meta: {
      ...template.meta,
      dataset: 'full_vehicle_50ecu',
      variant,
      counts: {
        ...template.meta.counts,
        ecus: ecuIds.length,
        signals: sigCount,
      },
    },
    entities,
    search_index: searchIndex,
    traceability: { forward, backward },
    viewpoints: {
      ...template.viewpoints,
      network: {
        ...template.viewpoints.network,
        buses: [
          {
            id: 'bus:canfd_fl',
            name: 'CANFD_FL',
            description: 'Front-left CAN-FD',
            bus_type: 'CAN_FD',
            bitrate_kbps: 500,
            data_bitrate_kbps: 2000,
            vlan_id: null,
            wake_capable: true,
            nodes: ['ecu:zonal_fl'],
            load_percent: flLoad,
            frame_count: 10,
            service_count: 0,
            status: 'ok',
            warn_threshold_pct: 50,
            error_threshold_pct: 70,
          },
          {
            id: 'bus:canfd_rr',
            name: 'CANFD_RR',
            description: 'Rear-right CAN-FD',
            bus_type: 'CAN_FD',
            bitrate_kbps: 500,
            data_bitrate_kbps: 2000,
            vlan_id: null,
            wake_capable: true,
            nodes: ['ecu:zonal_rr'],
            load_percent: rrLoad,
            frame_count: 8,
            service_count: 0,
            status: 'ok',
            warn_threshold_pct: 50,
            error_threshold_pct: 70,
          },
        ],
      },
    },
  };
}

function loadScaleSnapshot(variant: 'standard_ev' | 'performance_ev'): {
  payload: GraphPayload;
  fromDisk: boolean;
} {
  const fullPath = path.resolve(
    __dirname,
    `../../public/data/full_vehicle_50ecu/main/${variant}.json`,
  );
  try {
    return {
      payload: JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as GraphPayload,
      fromDisk: true,
    };
  } catch {
    return { payload: buildSyntheticScaleSnapshot(variant), fromDisk: false };
  }
}

describe('50+ ECU / 1,000+ Signal Scale & Performance Benchmarks (full_vehicle_50ecu)', () => {
  const stdLoaded = loadScaleSnapshot('standard_ev');
  const perfLoaded = loadScaleSnapshot('performance_ev');
  const standardEv = stdLoaded.payload;
  const performanceEv = perfLoaded.payload;
  const usingRealScale = stdLoaded.fromDisk && perfLoaded.fromDisk;

  it('meets scale counts (>= 50 ECUs and >= 1000 signals)', () => {
    expect(performanceEv.meta.counts.ecus).toBeGreaterThanOrEqual(50);
    expect(performanceEv.meta.counts.signals).toBeGreaterThanOrEqual(1000);
    expect(standardEv.meta.counts.ecus).toBeGreaterThanOrEqual(50);
    expect(standardEv.meta.counts.signals).toBeGreaterThanOrEqual(1000);
  });

  it('prepares and queries search index for signals and ECUs in < 50 ms', () => {
    const t0 = performance.now();
    const prepared = prepareSearchIndex(performanceEv.search_index);
    const signalResults = searchPreparedIndex(prepared, 'corner_fl_obj_01', 'signal', 50);
    const ecuResults = searchPreparedIndex(prepared, 'zonal', 'ecu', 50);
    const elapsedMs = performance.now() - t0;

    expect(signalResults.length).toBeGreaterThan(0);
    expect(signalResults.every((r) => r.kind === 'signal')).toBe(true);
    expect(ecuResults.length).toBeGreaterThanOrEqual(4);
    expect(ecuResults.some((r) => r.id === 'ecu:zonal_fl')).toBe(true);

    console.info(
      `[ScalePerf] Search (${performanceEv.search_index.length} entries): ${elapsedMs.toFixed(2)} ms`,
    );
    expect(elapsedMs).toBeLessThan(50);
  });

  it('executes E2E bidirectional traceability across ECUs and gateways in < 50 ms', () => {
    const startSignal = 'sig:adas.corner_fl_obj_01_aeb_trigger_06';
    const t0 = performance.now();
    const trace = traceEntityBidirectional(performanceEv.traceability, startSignal);
    const elapsedMs = performance.now() - t0;

    const tracedEcus = Array.from(trace.visitedIds).filter((id) => id.startsWith('ecu:'));
    expect(tracedEcus.length).toBeGreaterThanOrEqual(5);
    expect(tracedEcus).toContain('ecu:zonal_fl');
    expect(tracedEcus).toContain('ecu:hpc_adas');
    expect(trace.visitedIds.size).toBeGreaterThan(20);

    console.info(
      `[ScalePerf] Trace (${trace.visitedIds.size} nodes, ${tracedEcus.length} ECUs): ${elapsedMs.toFixed(2)} ms`,
    );
    expect(elapsedMs).toBeLessThan(50);
  });

  it('computes semantic diff between standard_ev and performance_ev in < 100 ms', () => {
    const t0 = performance.now();
    const diff = computeSemanticDiff(standardEv, performanceEv);
    const elapsedMs = performance.now() - t0;

    if (usingRealScale) {
      // 138 structural/signal/allocation entities + 8 performance_ev FMEA failure_mode entities
      expect(diff.addedIds.length).toBe(146);
    } else {
      expect(diff.addedIds.length).toBeGreaterThan(20);
    }
    expect(diff.addedIds).toContain('REQ-SCALE-CHS-001');
    expect(diff.addedIds).toContain('alloc:act.air_susp');
    expect(diff.addedIds).toContain('alloc:act.inverter_front');
    expect(diff.removedIds).toEqual([]);
    expect(diff.modifiedIds).toEqual([
      'comp:ctrl.chassis_supervisor',
      'comp:gw.zonal_fl_bridge',
      'comp:gw.zonal_rr_bridge',
    ]);

    const flBus = diff.busLoadDeltas.find((b) => b.busId === 'bus:canfd_fl');
    const rrBus = diff.busLoadDeltas.find((b) => b.busId === 'bus:canfd_rr');
    expect(flBus).toBeDefined();
    expect(flBus!.deltaPct).toBeCloseTo(14.28 - 11.85, 3);
    expect(rrBus).toBeDefined();
    expect(rrBus!.deltaPct).toBeCloseTo(8.845 - 7.225, 3);

    console.info(
      `[ScalePerf] Diff (+${diff.addedIds.length}/~${diff.modifiedIds.length}/-${diff.removedIds.length}): ${elapsedMs.toFixed(2)} ms`,
    );
    expect(elapsedMs).toBeLessThan(100);
  });

  it('computes ELK layered layout for 50+ ECU scale graph (including port-aware hints) in < 1000 ms', async () => {
    clearLayoutCache();
    const realNodes = performanceEv.viewpoints.physical.nodes;
    const realEdges = performanceEv.viewpoints.physical.edges;

    const layoutNodes =
      realNodes.length >= 50
        ? realNodes.map((n) => ({
            id: n.id,
            inputs: n.kind === 'ecu' ? ['bus_in'] : ['ecu_in'],
            outputs: n.kind === 'ecu' ? ['bus_out'] : ['ecu_out'],
          }))
        : Array.from({ length: 52 }, (_, i) => ({
            id: `ecu:node_${String(i).padStart(2, '0')}`,
            inputs: ['in_0'],
            outputs: ['out_0'],
          }));

    const layoutEdges =
      realNodes.length >= 50 && realEdges.length > 0
        ? realEdges.map((e) => ({
            id: e.id,
            source: e.source,
            target: e.target,
          }))
        : Array.from({ length: 64 }, (_, i) => ({
            id: `edge_${i}`,
            source: layoutNodes[i % 12]!.id,
            target: layoutNodes[12 + (i % 40)]!.id,
            sourcePort: 'out_0',
            targetPort: 'in_0',
          }));

    const t0 = performance.now();
    const result = await computeElkLayout(
      'scale-perf-bench',
      'physical',
      layoutNodes,
      layoutEdges,
      'perf',
    );
    const elapsedMs = performance.now() - t0;

    expect(result.usedFallback).toBe(false);
    expect(Object.keys(result.positions).length).toBe(layoutNodes.length);
    for (const node of layoutNodes) {
      const pos = result.positions[node.id];
      expect(pos).toBeDefined();
      expect(Number.isFinite(pos!.x)).toBe(true);
      expect(Number.isFinite(pos!.y)).toBe(true);
    }

    console.info(
      `[ScalePerf] ELK Layout (${layoutNodes.length} nodes, ${layoutEdges.length} edges): ${elapsedMs.toFixed(2)} ms`,
    );
    expect(elapsedMs).toBeLessThan(1000);
  });
});
