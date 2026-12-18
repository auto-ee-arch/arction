import { isNativeArchitectureSchema } from '../lib/schemaVersion';
import { list, records } from './authoring';
import type { Data, Row } from './model';
import type { Diagram } from './diagram';

export const ethernet = 'AUTOMOTIVE_ETHERNET';
type Hop = { next: string; link?: string };
type Domain = {
  members: string[];
  physical: Set<string>;
  logical: Set<string>;
  mapped: boolean;
  physicalStage: boolean;
};
const terminal = (ecu: string, port: string) => JSON.stringify([ecu, port]);

// Drafts may have no compiled graph. Walk individual ports so an ordinary
// multi-homed ECU can never silently take the place of an embedded switch.
function forwarding(rows: Row[], vlan?: number, excluded: ReadonlySet<string> = new Set()) {
  const edges = new Map<string, Hop[]>();
  const owners = new Map<string, string>();
  const allows = (entry: Data) =>
    !vlan || !list(entry.vlan_ids).length || entry.vlan_ids.includes(vlan);
  function join(a: string, b: string, link?: string) {
    if (!edges.has(a) || !edges.has(b)) return;
    edges.get(a)!.push({ next: b, link });
    edges.get(b)!.push({ next: a, link });
  }
  for (const { id, data } of records(rows, 'ecus')) {
    for (const port of list(data.ethernet_ports)) {
      if (!port?.name || !allows(port)) continue;
      const key = terminal(id, port.name);
      owners.set(key, id);
      edges.set(key, []);
    }
    for (const sw of list(data.ethernet_switches)) {
      if (!sw?.name || !allows(sw)) continue;
      const center = terminal(id, '@' + sw.name);
      edges.set(center, []);
      for (const port of list(sw.ports)) join(center, terminal(id, port));
    }
  }
  for (const {
    id,
    data: { a, b },
  } of records(rows, 'ethernet_links'))
    if (a && b && !excluded.has(id)) join(terminal(a.ecu_ref, a.port), terminal(b.ecu_ref, b.port), id);
  return { edges, owners };
}

export function physicalMembers(
  rows: Row[],
  members: string[],
  vlan?: number,
  excluded: ReadonlySet<string> = new Set(),
) {
  const { edges, owners } = forwarding(rows, vlan, excluded);
  const target = new Set(members);
  const visited = new Set<string>();
  for (const [root, ecu] of owners) {
    if (!target.has(ecu) || visited.has(root)) continue;
    const queue = [root];
    const previous = new Map<string, Hop>();
    const ends = new Map<string, string>();
    visited.add(root);
    for (const key of queue) {
      const owner = owners.get(key);
      if (owner && target.has(owner) && !ends.has(owner)) ends.set(owner, key);
      for (const { next, link } of edges.get(key) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        previous.set(next, { next: key, link });
        queue.push(next);
      }
    }
    if (ends.size !== target.size) continue;
    // Keep only paths needed for the membership, excluding unrelated branches.
    const path = new Set(members);
    for (let node of ends.values()) {
      while (previous.has(node)) {
        const hop = previous.get(node)!;
        if (hop.link) path.add(hop.link);
        const owner = owners.get(node);
        if (owner) path.add(owner);
        node = hop.next;
      }
    }
    return path;
  }
  return null;
}

export function domains(
  rows: Row[],
  nativeSchema = isNativeArchitectureSchema(rows[0]?.data.schema_version),
) {
  const result = new Map<string, Domain>();
  const bindings = records(rows, 'communication_bindings');
  const frames = new Map(records(rows, 'frames').map((row) => [row.id, row]));
  for (const { id, data } of records(rows, 'networks')) {
    const members = list(data.nodes).filter((v) => typeof v === 'string');
    const logical = new Set<string>([id, ...members]);
    const standby = new Set<string>(
      list(data.standby_link_refs).filter((v): v is string => typeof v === 'string'),
    );
    // Schema 1.2 requires an explicit physical stage, even when cables already exist.
    const physicalStage = data.modeling_stage === 'physical' ||
      (!nativeSchema && data.modeling_stage == null);
    const physical =
      data.bus_type === ethernet
        ? physicalStage ? physicalMembers(rows, members, data.vlan_id, standby) : null
        : new Set([id, ...members]);
    for (const row of bindings) {
      const binding = row.data.frame_binding ?? row.data.service_binding;
      if (binding?.bus_ref !== id) continue;
      logical.add(row.id);
      // Keep participants inspectable while an incomplete binding is repaired.
      for (const ref of [
        binding.provider_ecu_ref,
        binding.tx_ecu_ref,
        ...list(binding.consumer_ecu_refs),
        ...list(binding.rx_ecu_refs),
      ]) {
        if (typeof ref === 'string') logical.add(ref);
      }
      if (binding.service_ref) {
        logical.add(binding.service_ref);
        // Domains without a fixed VLAN can carry several services over
        // different port pairs. Include each mapped service's own VLAN.
        if (physical && data.bus_type === ethernet && !data.vlan_id && binding.provider_ecu_ref) {
          for (const consumer of list(binding.consumer_ecu_refs)) {
            const path = physicalMembers(
              rows,
              [binding.provider_ecu_ref, consumer],
              binding.vlan_id,
              standby,
            );
            for (const hop of path ?? []) physical.add(hop);
          }
        }
      }
      if (binding.frame_ref) {
        logical.add(binding.frame_ref);
        for (const item of list(frames.get(binding.frame_ref)?.data.signals))
          if (item?.signal_ref) logical.add(item.signal_ref);
      }
    }
    for (const route of records(rows, 'signal_routings')) {
      const { source_bus_ref, target_bus_ref, gateway_ecu_ref } = route.data;
      if ([source_bus_ref, target_bus_ref].includes(id)) {
        logical.add(route.id);
        logical.add(source_bus_ref);
        logical.add(target_bus_ref);
        if (gateway_ecu_ref) logical.add(gateway_ecu_ref);
        for (const key of ['signal_ref', 'frame_ref', 'target_frame_ref'])
          if (route.data[key]) logical.add(route.data[key]);
      }
    }
    result.set(id, {
      members,
      physical: physical ?? new Set(members),
      mapped: !!physical,
      physicalStage,
      logical,
    });
  }
  return result;
}

export type Filters = { protocol: string; network: string };
export const allNetworks: Filters = { protocol: '', network: '' };

export function projectNetwork(
  drawing: Diagram,
  rows: Row[],
  physical: boolean,
  index: ReturnType<typeof domains>,
  filters: Filters,
) {
  const networks = records(rows, 'networks');
  const cables = records(rows, 'ethernet_links');
  const matching = networks.filter(
    (r) => !filters.protocol || r.data.bus_type === filters.protocol,
  );
  const active = matching.find((r) => r.id === filters.network);
  const visible = new Set<string>();
  const subset = active ? [active] : matching;
  for (const domain of subset) {
    const entry = index.get(domain.id)!;
    for (const id of physical ? entry.physical : entry.logical) visible.add(id);
  }
  if (physical && !active && filters.protocol === ethernet) {
    for (const row of rows)
      if (list(row.data.ethernet_ports).length || row.kind === 'ethernet_links')
        visible.add(row.id);
    for (const e of drawing.edges)
      if (e.protocol === ethernet) {
        visible.add(e.source);
        visible.add(e.target);
      }
  }
  const filtered = !!(active || filters.protocol);
  const nodes = filtered ? drawing.nodes.filter((n) => visible.has(n.id)) : drawing.nodes;
  const edges = filtered
    ? drawing.edges.filter(
        (e) => visible.has(e.owner.id) && visible.has(e.source) && visible.has(e.target),
      )
    : drawing.edges;
  const scoped = filtered ? { nodes, edges } : drawing;
  // Selecting a wire should preserve the current viewport and node positions.
  return (selected: string) => {
    const kind = rows.find((row) => row.id === selected)?.kind;
    const cable = kind === 'ethernet_links';
    const logicalOnly = [
      'communication_bindings',
      'signals',
      'services',
      'frames',
      'signal_routings',
    ].includes(kind ?? '');
    const crossView = physical ? logicalOnly : cable;
    const related = matching.filter((r) => {
      const entry = index.get(r.id)!;
      const associations = cable || (physical && !logicalOnly) ? entry.physical : entry.logical;
      return r.id === selected || associations.has(selected);
    });
    const focus = related.length ? index.get(selected) : undefined;
    const highlight = new Set<string>();
    if (crossView) {
      for (const domain of related) {
        if (active && domain.id !== active.id) continue;
        const entry = index.get(domain.id)!;
        for (const id of physical ? entry.physical : entry.logical) highlight.add(id);
      }
    } else if (focus) {
      for (const id of physical ? focus.physical : focus.logical) highlight.add(id);
    } else {
      for (const edge of edges) {
        if ([edge.source, edge.target, edge.owner.id].includes(selected)) {
          highlight.add(edge.source);
          highlight.add(edge.target);
          highlight.add(edge.owner.id);
        }
      }
    }
    return { drawing: scoped, highlight: [...highlight], matching, active, related, cables };
  };
}

export type NetworkProjection = ReturnType<ReturnType<typeof projectNetwork>>;
