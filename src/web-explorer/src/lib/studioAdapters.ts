import type { Diagram, Link, Part } from '../studio/diagram';
import type { Data, Row, View } from '../studio/model';
import type { GraphPayload, ViewpointId } from '../types/graph';

function makeRow(kind: string, id: string, data: Data): Row {
  return { id, kind, file: '', data };
}

/**
 * Adapt a static GraphPayload into Studio `Row[]` objects so `ArchitectureOverview`
 * computes domain counts and progress identically between Desktop Studio and Web Explorer.
 */
export function buildOverviewRowsFromPayload(payload: GraphPayload): Row[] {
  const rows: Row[] = [];
  const counts = payload.meta.counts;

  const matrix = payload.traceability.requirements_matrix ?? [];
  if (matrix.length > 0) {
    for (const req of matrix) {
      rows.push(makeRow('requirements', req.req_id, { id: req.req_id, title: req.title, asil: req.asil }));
    }
  } else {
    for (let i = 0; i < (counts.requirements ?? 0); i++) {
      rows.push(makeRow('requirements', `req:${i}`, { id: `req:${i}` }));
    }
  }

  const functions = payload.viewpoints.functional.functions ?? [];
  for (const fn of functions) {
    rows.push(makeRow('functions', fn.id, fn as unknown as Data));
  }
  for (const chain of payload.viewpoints.functional.chains) {
    rows.push(makeRow('functional_chains', chain.id, chain as unknown as Data));
  }

  let allocCount = 0;
  for (const comp of payload.viewpoints.functional.nodes) {
    for (const alloc of comp.allocations) {
      allocCount += 1;
      rows.push(makeRow('software_allocations', alloc.id, alloc as unknown as Data));
    }
  }
  if (allocCount === 0 && (counts.allocations ?? 0) > 0) {
    for (let i = 0; i < counts.allocations; i++) {
      rows.push(makeRow('software_allocations', `alloc:sw_${i}`, { id: `alloc:sw_${i}` }));
    }
  }

  for (const ecu of payload.viewpoints.physical.ecus) {
    rows.push(makeRow('ecus', ecu.id, ecu as unknown as Data));
  }
  for (const bus of payload.viewpoints.network.buses) {
    rows.push(makeRow('networks', bus.id, bus as unknown as Data));
  }
  for (const link of payload.viewpoints.physical.ethernet_links ?? []) {
    rows.push(makeRow('ethernet_links', link.id, link as unknown as Data));
  }
  for (const domain of payload.viewpoints.power.power_domains) {
    rows.push(makeRow('power_domains', domain.id, domain as unknown as Data));
  }
  for (const io of payload.viewpoints.physical.io_allocations ?? []) {
    rows.push(makeRow('io_allocations', io.id, io as unknown as Data));
  }

  return rows;
}

/**
 * Adapt `payload.viewpoints.physical` into the Studio `Diagram` consumed by `PhysicalCanvas`,
 * enabling shared ECU port sockets, embedded switch badges, shared-bus rails, and orthogonal routing.
 */
export function buildPhysicalDiagramFromPayload(payload: GraphPayload): Diagram {
  const vp = payload.viewpoints.physical;
  const nodes: Part[] = [];
  const edges: Link[] = [];

  for (const ecu of vp.ecus) {
    const data: Data = {
      id: ecu.id,
      name: ecu.name,
      ecu_type: ecu.ecu_type,
      asil_capability: ecu.asil_capability,
      os_platform: ecu.os_platform,
      wake_capable: ecu.wake_capable,
      ethernet_ports: ecu.ethernet_ports ?? [],
      ethernet_switches: ecu.ethernet_switches ?? [],
    };
    const owner = makeRow('ecus', ecu.id, data);
    nodes.push({ id: ecu.id, owner, kind: 'ecus', title: ecu.name || ecu.id, value: data });
  }

  for (const bus of vp.buses) {
    if (bus.bus_type === 'AUTOMOTIVE_ETHERNET') continue;
    const data: Data = {
      id: bus.id,
      name: bus.name,
      bus_type: bus.bus_type,
      bitrate_kbps: bus.bitrate_kbps,
      data_bitrate_kbps: bus.data_bitrate_kbps,
      vlan_id: bus.vlan_id,
      nodes: bus.nodes,
      controller_names: bus.controller_names ?? {},
    };
    const owner = makeRow('networks', bus.id, data);
    nodes.push({ id: bus.id, owner, kind: 'networks', title: bus.name || bus.id, value: data });

    const seen = new Set<string>();
    bus.nodes.forEach((ecuId, index) => {
      if (!ecuId || seen.has(ecuId)) return;
      seen.add(ecuId);
      edges.push({
        id: JSON.stringify([bus.id, ecuId]),
        source: ecuId,
        target: bus.id,
        owner,
        field: 'nodes',
        index,
        label: bus.bus_type,
        protocol: bus.bus_type,
        sourcePort:
          bus.controller_names?.[ecuId] ?? String(bus.bus_type ?? 'Bus').replaceAll('_', ' '),
      });
    });
  }

  for (const link of vp.ethernet_links ?? []) {
    const data: Data = {
      id: link.id,
      name: link.name,
      speed_mbps: link.speed_mbps,
      a: link.a,
      b: link.b,
    };
    const owner = makeRow('ethernet_links', link.id, data);
    edges.push({
      id: link.id,
      source: link.a.ecu_ref,
      target: link.b.ecu_ref,
      sourcePort: link.a.port,
      targetPort: link.b.port,
      protocol: 'AUTOMOTIVE_ETHERNET',
      owner,
      label: link.speed_mbps ? `${link.speed_mbps} Mb/s` : 'Ethernet',
    });
  }

  const nodeIds = new Set(nodes.map((n) => n.id));
  return {
    nodes,
    edges: edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target)),
  };
}

/**
 * Map Studio `ArchitectureOverview` domain navigation targets to Web Explorer viewpoints/modals.
 */
export function mapStudioViewToExplorer(view: View): ViewpointId | 'traceability' {
  switch (view) {
    case 'Requirements':
    case 'Traceability':
      return 'traceability';
    case 'Functions':
    case 'Interfaces':
    case 'Deployment':
      return 'functional';
    case 'Network':
    case 'Network Analysis':
    case 'Matrix':
      return 'network';
    case 'Topology':
    case 'Hardware I/O':
    case 'Pinout':
    case 'Harness':
      return 'physical';
    case 'Power':
      return 'power';
    case 'States':
    case 'Timing':
      return 'behavior';
    case 'Variants':
      return 'variants';
    case 'Safety':
      return 'safety';
    default:
      return 'overview';
  }
}
