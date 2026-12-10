import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeSemanticDiff } from '../lib/diffEngine';
import type { GraphPayload } from '../types/graph';

function loadSnapshot(relPath: string): GraphPayload {
  const fullPath = path.resolve(__dirname, './fixtures', relPath);
  return JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as GraphPayload;
}

describe('diffEngine (auto_headlight_poc base_ev vs flagship_ev)', () => {
  const baseEv = loadSnapshot('auto_headlight_poc/main/base_ev.json');
  const flagshipEv = loadSnapshot('auto_headlight_poc/main/flagship_ev.json');

  it('detects added matrix_zone_mask, modified lighting_cmd_01, field diffs, and exact busLoadDeltas', () => {
    const diff = computeSemanticDiff(baseEv, flagshipEv);

    expect(diff.addedIds).toEqual(['sig:body.matrix_zone_mask']);
    expect(diff.removedIds).toEqual([]);
    expect(diff.modifiedIds).toEqual([
      'comp:actuator.headlight_driver',
      'comp:gateway.front_light_bridge',
      'fc:lighting.auto_headlight',
      'frm:front_can.lighting_cmd_01',
      'seq:lighting.auto_headlight_flow',
    ]);

    expect(diff.statusById.get('sig:body.matrix_zone_mask')).toBe('added');
    expect(diff.statusById.get('frm:front_can.lighting_cmd_01')).toBe('modified');
    expect(diff.statusById.get('comp:sensor.ambient_light')).toBe('unchanged');

    const allUniqueEntityIds = new Set([
      ...Object.keys(baseEv.entities),
      ...Object.keys(flagshipEv.entities),
    ]);
    expect(
      diff.addedIds.length +
        diff.removedIds.length +
        diff.modifiedIds.length +
        diff.unchangedCount,
    ).toBe(allUniqueEntityIds.size);

    // Field-level diff checks
    expect(diff.fieldDiffs['frm:front_can.lighting_cmd_01']).toEqual([
      { field: 'summary.signal_count', before: '3', after: '4' },
    ]);
    expect(diff.fieldDiffs['comp:actuator.headlight_driver']).toEqual([
      { field: 'summary.inputs', before: '1', after: '2' },
    ]);
    expect(diff.fieldDiffs['comp:gateway.front_light_bridge']).toEqual([
      { field: 'summary.outputs', before: '1', after: '2' },
    ]);
    expect(diff.fieldDiffs['fc:lighting.auto_headlight']).toEqual([
      { field: 'summary.steps', before: '3', after: '4' },
    ]);

    // matrix_zone_mask packs inside the existing 8-byte DLC=8 LightingCmd_01 frame,
    // so front_can bus load stays unchanged at 1.7544% (deltaPct === 0).
    const frontCanDelta = diff.busLoadDeltas.find((b) => b.busId === 'bus:front_can');
    expect(frontCanDelta).toBeDefined();
    expect(frontCanDelta).toEqual({
      busId: 'bus:front_can',
      busName: 'FrontCANFD',
      busType: 'CAN_FD',
      basePct: 1.7544,
      headPct: 1.7544,
      deltaPct: 0,
    });

    const rearCanDelta = diff.busLoadDeltas.find((b) => b.busId === 'bus:rear_can');
    expect(rearCanDelta).toEqual({
      busId: 'bus:rear_can',
      busName: 'RearCAN',
      busType: 'CAN',
      basePct: 1.332,
      headPct: 1.332,
      deltaPct: 0,
    });
  });

  it('symmetrically detects sig:body.matrix_zone_mask in removedIds when diffing flagship -> base', () => {
    const reverseDiff = computeSemanticDiff(flagshipEv, baseEv);

    expect(reverseDiff.addedIds).toEqual([]);
    expect(reverseDiff.removedIds).toEqual(['sig:body.matrix_zone_mask']);
    expect(reverseDiff.modifiedIds).toEqual([
      'comp:actuator.headlight_driver',
      'comp:gateway.front_light_bridge',
      'fc:lighting.auto_headlight',
      'frm:front_can.lighting_cmd_01',
      'seq:lighting.auto_headlight_flow',
    ]);
    expect(reverseDiff.statusById.get('sig:body.matrix_zone_mask')).toBe('removed');
    expect(reverseDiff.fieldDiffs['frm:front_can.lighting_cmd_01']).toEqual([
      { field: 'summary.signal_count', before: '4', after: '3' },
    ]);
  });
});
