import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractViewpointTraceHighlight, traceEntityBidirectional } from '../lib/traceability';
import type { GraphPayload } from '../types/graph';

function loadFlagship(): GraphPayload {
  const fullPath = path.resolve(
    __dirname,
    '../../public/data/auto_headlight_poc/main/flagship_ev.json',
  );
  return JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as GraphPayload;
}

describe('traceability (auto_headlight_poc flagship_ev)', () => {
  const payload = loadFlagship();

  it('traverses upstream and downstream from sig:body.ambient_light_lux across ECUs, buses, frames, and chains', () => {
    const trace = traceEntityBidirectional(payload.traceability, 'sig:body.ambient_light_lux');

    expect(trace.startId).toBe('sig:body.ambient_light_lux');
    expect(trace.visitedIds.has('sig:body.ambient_light_lux')).toBe(true);

    // Upstream: sensor component, chain, and linked requirements
    expect(trace.upstreamIds.has('comp:sensor.ambient_light')).toBe(true);
    expect(trace.upstreamIds.has('fc:lighting.auto_headlight')).toBe(true);
    expect(trace.upstreamIds.has('REQ-EXT-LIGHT-012')).toBe(true);
    expect(trace.upstreamIds.has('REQ-SAF-LIGHT-001')).toBe(true);

    // Downstream: logic component, CAN frame, buses, zonal & central & actuator ECUs
    for (const expectedId of [
      'comp:logic.lighting_ctrl',
      'frm:front_can.sensor_cluster_01',
      'bus:front_can',
      'ecu:zonal_front',
      'ecu:central_compute',
      'ecu:actuator_matrix_headlight',
      'comp:gateway.front_light_bridge',
      'comp:actuator.headlight_driver',
      'frm:front_can.lighting_cmd_01',
      'svc:lighting.set_beam_state',
    ]) {
      expect(trace.downstreamIds.has(expectedId)).toBe(true);
      expect(trace.visitedIds.has(expectedId)).toBe(true);
    }

    // All required path nodes present in combined visitedIds
    expect(trace.visitedIds.has('fc:lighting.auto_headlight')).toBe(true);
    expect(trace.orderedIds[0]).toBe('sig:body.ambient_light_lux');
    expect(new Set(trace.orderedIds).size).toBe(trace.orderedIds.length);
  });

  it('traverses bidirectionally when starting from comp:sensor.ambient_light', () => {
    const trace = traceEntityBidirectional(payload.traceability, 'comp:sensor.ambient_light');

    expect(trace.downstreamIds.has('ecu:sensor_ambient_light')).toBe(true);
    expect(trace.downstreamIds.has('sig:body.ambient_light_lux')).toBe(true);
    expect(trace.downstreamIds.has('comp:logic.lighting_ctrl')).toBe(true);
    expect(trace.downstreamIds.has('ecu:zonal_front')).toBe(true);
    expect(trace.downstreamIds.has('ecu:central_compute')).toBe(true);
    expect(trace.downstreamIds.has('ecu:actuator_matrix_headlight')).toBe(true);
    expect(trace.upstreamIds.has('fc:lighting.auto_headlight')).toBe(true);
    expect(trace.upstreamIds.has('REQ-EXT-LIGHT-012')).toBe(true);
  });

  it('handles empty startId cleanly', () => {
    const emptyTrace = traceEntityBidirectional(payload.traceability, '');
    expect(emptyTrace.visitedIds.size).toBe(0);
    expect(emptyTrace.upstreamIds.size).toBe(0);
    expect(emptyTrace.downstreamIds.size).toBe(0);
    expect(emptyTrace.orderedIds).toEqual([]);
  });

  it('maps trace results accurately to active nodes and edges across all 4 viewpoints', () => {
    const trace = traceEntityBidirectional(payload.traceability, 'sig:body.ambient_light_lux');

    // Functional viewpoint
    const fnHighlight = extractViewpointTraceHighlight(payload, 'functional', trace.visitedIds);
    expect(fnHighlight.highlightedNodeIds.has('comp:sensor.ambient_light')).toBe(true);
    expect(fnHighlight.highlightedNodeIds.has('comp:logic.lighting_ctrl')).toBe(true);
    expect(fnHighlight.highlightedNodeIds.has('comp:gateway.front_light_bridge')).toBe(true);
    expect(fnHighlight.highlightedNodeIds.has('comp:actuator.headlight_driver')).toBe(true);
    expect(fnHighlight.highlightedEdgeIds.size).toBeGreaterThanOrEqual(4);

    // Functional viewpoint scoped to a specific chain
    const chainHighlight = extractViewpointTraceHighlight(
      payload,
      'functional',
      new Set(),
      'fc:lighting.auto_headlight',
    );
    expect(chainHighlight.highlightedNodeIds.has('comp:sensor.ambient_light')).toBe(true);
    expect(chainHighlight.highlightedNodeIds.has('comp:actuator.headlight_driver')).toBe(true);
    expect(chainHighlight.highlightedNodeIds.has('comp:actuator.tail_light_driver')).toBe(false);
    expect(chainHighlight.highlightedEdgeIds.size).toBe(4);

    // Network viewpoint
    const netHighlight = extractViewpointTraceHighlight(payload, 'network', trace.visitedIds);
    expect(netHighlight.highlightedNodeIds.has('ecu:zonal_front')).toBe(true);
    expect(netHighlight.highlightedNodeIds.has('bus:front_can')).toBe(true);
    expect(netHighlight.highlightedNodeIds.has('ecu:central_compute')).toBe(true);
    expect(netHighlight.highlightedNodeIds.has('ecu:actuator_matrix_headlight')).toBe(true);
    const highlightedNetEdgeRefs = payload.viewpoints.network.edges
      .filter((e) => netHighlight.highlightedEdgeIds.has(e.id))
      .map((e) => e.frame_ref ?? e.service_ref ?? e.signal_ref);
    expect(highlightedNetEdgeRefs).toContain('frm:front_can.sensor_cluster_01');
    expect(highlightedNetEdgeRefs).toContain('frm:front_can.lighting_cmd_01');

    // Physical viewpoint
    const physHighlight = extractViewpointTraceHighlight(payload, 'physical', trace.visitedIds);
    expect(physHighlight.highlightedNodeIds.has('ecu:zonal_front')).toBe(true);
    expect(physHighlight.highlightedNodeIds.has('bus:front_can')).toBe(true);
    expect(physHighlight.highlightedNodeIds.has('ecu:actuator_matrix_headlight')).toBe(true);
    expect(physHighlight.highlightedEdgeIds.size).toBeGreaterThan(0);

    // Power viewpoint
    const powerHighlight = extractViewpointTraceHighlight(payload, 'power', trace.visitedIds);
    expect(powerHighlight.highlightedNodeIds.has('ecu:zonal_front')).toBe(true);
    expect(powerHighlight.highlightedNodeIds.has('ecu:central_compute')).toBe(true);
    expect(powerHighlight.highlightedNodeIds.has('ecu:actuator_matrix_headlight')).toBe(true);
  });
});
