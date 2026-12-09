import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeSemanticDiff } from '../lib/diffEngine';
import { prepareSearchIndex, searchPreparedIndex } from '../lib/search';
import { traceEntityBidirectional } from '../lib/traceability';
import type { GraphPayload } from '../types/graph';

function loadScaleSnapshot(variant: 'standard_ev' | 'performance_ev'): GraphPayload {
  const fullPath = path.resolve(
    __dirname,
    `../../public/data/full_vehicle_50ecu/main/${variant}.json`,
  );
  return JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as GraphPayload;
}

describe('50+ ECU / 1,000+ Signal Scale & Performance Benchmarks (full_vehicle_50ecu)', () => {
  const standardEv = loadScaleSnapshot('standard_ev');
  const performanceEv = loadScaleSnapshot('performance_ev');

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

    expect(diff.addedIds.length).toBe(138);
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
    expect(flBus!.deltaPct).toBeCloseTo(13.6528 - 11.3284, 3);
    expect(rrBus).toBeDefined();
    expect(rrBus!.deltaPct).toBeCloseTo(8.4562 - 6.9066, 3);

    console.info(
      `[ScalePerf] Diff (+${diff.addedIds.length}/~${diff.modifiedIds.length}/-${diff.removedIds.length}): ${elapsedMs.toFixed(2)} ms`,
    );
    expect(elapsedMs).toBeLessThan(100);
  });
});
