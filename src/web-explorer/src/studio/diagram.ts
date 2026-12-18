import { type Data, type Draft, type Row, type State, type View, newRow } from './model';

export type Part = {
  id: string;
  owner: Row;
  kind: string;
  title: string;
  value: Data;
  ports?: Part[];
};
export type Link = {
  sourcePort?: string;
  targetPort?: string;
  protocol?: string;
  id: string;
  source: string;
  target: string;
  owner: Row;
  field?: string;
  index?: number;
  label: string;
};
export type Diagram = { nodes: Part[]; edges: Link[] };

const pin = (ecu: string, conn: string, p: string) => [ecu, conn, p].join('/');
function endpoint(data: Data = {}) {
  return data.kind === 'ecu_pin'
    ? pin(data.ecu_ref, data.connector_id, data.pin)
    : data.kind === 'inline'
      ? data.inline_ref + '/' + data.cavity
      : (data.splice_ref ?? data.fuse_ref);
}

function items(value: unknown): any[] {
  return Array.isArray(value) ? value.filter((v) => v != null) : [];
}

export function diagram(view: View, rows: Row[], parent = '', includeAllFunctions = false): Diagram {
  const nodes: Part[] = [];
  const edges: Link[] = [];
  const ports = new Map<string, Part>();
  const functions = rows.filter((r) => r.kind === 'functions');
  const functionIds = new Set(functions.map((r) => r.id));
  const scope = includeAllFunctions ? undefined : functions.find((r) => r.id === parent);
  const local = includeAllFunctions
    ? functions
    : functions.filter((r) =>
        scope ? r.data.parent_ref === scope.id : !functionIds.has(r.data.parent_ref),
      );
  const localIds = new Set(local.map((r) => r.id));
  const visible = new Set(
    [...local, ...(scope ? [scope] : [])].flatMap((r) => items(r.data.component_refs)),
  );
  for (const owner of rows) {
    const { id, kind, data: d } = owner;
    function node(key = id, type = kind, title = d.name || id, value = d) {
      nodes.push({ id: key, owner, kind: type, title, value });
    }
    function link(source: string, target: string, label: string, field?: string, index?: number) {
      edges.push({
        source,
        target,
        label,
        owner,
        field,
        index,
        id: JSON.stringify([id, field, index, source, target]),
      });
    }
    if (view === 'Topology') {
      if (kind === 'ecus') node();
      if (kind === 'networks' && d.bus_type !== 'AUTOMOTIVE_ETHERNET') {
        node();
        const repeated = new Set<string>();
        if (Array.isArray(d.nodes))
          d.nodes.forEach((ecu: string, index: number) => {
            if (typeof ecu !== 'string' || repeated.has(ecu)) return;
            repeated.add(ecu);
            edges.push({
              id: JSON.stringify([id, ecu]),
              source: ecu,
              target: id,
              owner,
              field: 'nodes',
              index,
              label: d.bus_type,
              protocol: d.bus_type,
              sourcePort:
                d.controller_names?.[ecu] ?? String(d.bus_type ?? 'Bus').replace('_', ' '),
            });
          });
      }
      if (kind === 'ethernet_links') {
        edges.push({
          id,
          source: d.a?.ecu_ref,
          target: d.b?.ecu_ref,
          sourcePort: d.a?.port,
          targetPort: d.b?.port,
          protocol: 'AUTOMOTIVE_ETHERNET',
          owner,
          label: d.speed_mbps ? String(d.speed_mbps) + ' Mb/s' : 'Ethernet',
        });
      }
    } else if (view === 'Deployment') {
      if (kind === 'ecus' || kind === 'logical_components') node();
      if (kind === 'software_allocations')
        link(d.component_ref, d.ecu_ref, d.partition || 'Deployed');
    } else if (view === 'Functions' || view === 'Interfaces') {
      if (
        view === 'Functions' &&
        kind === 'functions' &&
        (localIds.has(id) || scope === owner)
      ) {
        node();
        if (includeAllFunctions && d.parent_ref && functionIds.has(d.parent_ref)) {
          link(d.parent_ref, id, 'Decomposes', 'parent_ref');
        } else if (scope && owner !== scope) {
          link(scope.id, id, 'Decomposes', 'parent_ref');
        }
        items(d.component_refs).forEach((ref, i) =>
          link(id, ref, 'Implements', 'component_refs', i),
        );
      }
      if (kind === 'logical_components') {
        if (view === 'Functions' && !includeAllFunctions && functions.length && !visible.has(id)) continue;
        const sockets: Part[] = [];
        for (const side of ['inputs', 'outputs']) {
          const input = side === 'inputs';
          for (const p of items(d[side])) {
            if (typeof p.name !== 'string' || !p.name) continue;
            const key = id + (input ? '.in.' : '.out.') + p.name;
            if (ports.has(key)) continue;
            const port = { id: key, owner, kind: input ? 'input' : 'output', title: p.name, value: p };
            ports.set(key, port);
            sockets.push(port);
          }
        }
        nodes.push({ id, kind, owner, title: d.name || id, value: d, ports: sockets });
      }
      if (kind === 'functional_chains')
        items(d.steps).forEach((s: Data, i: number) =>
          link(s.from ?? s.from_port, s.to ?? s.to_port, d.name, 'steps', i),
        );
    } else if (view === 'Network') {
      if (['signals', 'services', 'frames', 'pdus', 'service_instances', 'service_endpoints', 'ecus'].includes(kind)) node();
      if (kind === 'networks') {
        node(id, kind, String(d.name || id) + (d.vlan_id ? ' · VLAN ' + d.vlan_id : ''));
        if (Array.isArray(d.nodes))
          d.nodes.forEach((member: string, i: number) => link(id, member, 'Member', 'nodes', i));
      }
      if (kind === 'pdus')
        items(d.signal_refs).forEach((sigRef: string, i: number) =>
          link(sigRef, id, 'Packs', 'signal_refs', i),
        );
      if (kind === 'frames') {
        items(d.signals).forEach((s: Data, i: number) =>
          link(s.signal_ref, id, 'Bit ' + s.start_bit, 'signals', i),
        );
        items(d.pdu_refs).forEach((pduRef: string, i: number) =>
          link(pduRef, id, 'PDU', 'pdu_refs', i),
        );
      }
      if (kind === 'service_endpoints') {
        if (d.ecu_ref) link(d.ecu_ref, id, `${d.protocol ?? 'UDP'}:${d.port ?? ''}`);
        if (d.bus_ref) link(id, d.bus_ref, `VLAN ${d.vlan_id ?? '—'}`);
      }
      if (kind === 'service_instances') {
        if (d.service_ref) link(d.service_ref, id, `Inst ${d.instance_id ?? ''}`);
        if (d.provider_endpoint_ref) link(id, d.provider_endpoint_ref, 'Provider EP');
        for (const sub of items(d.consumers)) {
          if (sub.consumer_endpoint_ref) link(id, sub.consumer_endpoint_ref, 'Consumer EP');
          else if (sub.consumer_ecu_ref) link(id, sub.consumer_ecu_ref, 'Consumer');
        }
      }
      if (kind === 'communication_bindings') {
        const b = d.frame_binding ?? d.service_binding;
        if (b) {
          const contract = b.frame_ref ?? b.service_ref;
          link(contract, b.bus_ref, b.frame_ref ? 'Carries' : 'VLAN ' + (b.vlan_id ?? '—'));
          link(b.tx_ecu_ref ?? b.provider_ecu_ref, contract, b.frame_ref ? 'Sender' : 'Provider');
          for (const receiver of items(b.rx_ecu_refs ?? b.consumer_ecu_refs))
            link(contract, receiver, b.frame_ref ? 'Receiver' : 'Consumer');
        }
      }
      if (kind === 'signal_routings') link(d.source_bus_ref, d.target_bus_ref, d.gateway_ecu_ref);
    } else if (view === 'Power' || view === 'Harness') {
      if (kind === 'power_domains') {
        if (view === 'Power') node();
        for (const ch of items(d.channels)) {
          node(ch.id, 'fuse', ch.name, { ...ch, kind: 'fuse', fuse_ref: ch.id });
          if (view === 'Power') link(id, ch.id, ch.rated_current_a + ' A', '');
        }
      }
      if (view === 'Power' && kind === 'ecus') {
        node();
        for (const field of ['power_in', 'power_in_redundant'])
          if (d[field])
            link(d[field].source_ref, id, field === 'power_in' ? 'Primary' : 'Backup', field);
      }
      if (kind === 'harnesses' && view === 'Harness') {
        for (const spl of items(d.splices))
          node(spl.id, 'splice', spl.name, { kind: 'splice', splice_ref: spl.id });
        for (const conn of items(d.inline_connectors))
          for (const cavity of items(conn.cavities))
            node(conn.id + '/' + cavity, 'inline', conn.name + ' · ' + cavity, {
              kind: 'inline',
              inline_ref: conn.id,
              cavity,
            });
        items(d.wires).forEach((w: Data, i: number) =>
          link(
            endpoint(w.from ?? w.from_end),
            endpoint(w.to ?? w.to_end),
            w.signal_name || w.id,
            'wires',
            i,
          ),
        );
      }
    }
    if (view === 'Harness' || view === 'Pinout') {
      if (kind === 'ecus')
        for (const c of items(d.connectors))
          for (const p of items(c.pins)) {
            node(pin(id, c.id, p.pin), 'ecu_pin', (d.name || id) + ' · ' + p.pin, {
              kind: 'ecu_pin',
              ecu_ref: id,
              connector_id: c.id,
              pin: p.pin,
              role: p.role,
            });
          }
      if (view === 'Pinout') {
        if (kind === 'networks') node();
        if (kind === 'logical_components')
          for (const side of ['inputs', 'outputs'])
            for (const p of items(d[side]))
              node(id + (side === 'inputs' ? '.in.' : '.out.') + p.name, 'port', p.name, p);
        if (kind === 'pinout_mappings')
          link(pin(d.ecu_ref, d.connector_id, d.pin), d.logical_ref, d.expected_role);
      }
    }
    if (view === 'States' && kind === 'state_machines') {
      for (const s of items(d.states)) node(id + '::' + s.name, 'state', s.name, s);
      items(d.transitions).forEach((t: Data, i: number) =>
        link(
          id + '::' + (t.from ?? t.from_state),
          id + '::' + (t.to ?? t.to_state),
          t.trigger || t.guard || 'Transition',
          'transitions',
          i,
        ),
      );
    }
  }
  // Resolve chain steps after collecting the local ports. A chain can precede its
  // components in YAML and only some of its steps may be visible in this scope.
  for (const edge of edges) {
    if (edge.field !== 'steps') continue;
    const from = ports.get(edge.source);
    const to = ports.get(edge.target);
    if (from?.kind !== 'output' || to?.kind !== 'input') continue;
    edge.sourcePort = from.id;
    edge.targetPort = to.id;
    edge.source = from.owner.id;
    edge.target = to.owner.id;
  }
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)) };
}

export function disconnect(edge: Link): Draft | null {
  const { owner, field, index } = edge;
  if (field === '') throw Error('Edit this collection in Properties.');
  if (!field) return null;
  const data = { ...owner.data };
  if (index == null) delete data[field];
  else data[field] = data[field].filter((_: any, i: number) => i !== index);
  if (field === 'nodes' && data.controller_names) {
    const member = owner.data.nodes[index!];
    data.controller_names = { ...data.controller_names };
    if (!data.nodes.includes(member)) delete data.controller_names[member];
  }
  return { ...owner, data, relation: true };
}

export function connect(project: State, view: View, a: Part, b: Part, container?: Row): Draft {
  const pair = a.kind + '>' + b.kind;
  const create = (kind: string, data: Data) => ({ ...newRow(project, kind, data), relation: true });
  const update = (owner: Row, data: Data) => ({
    ...owner,
    relation: true,
    data: { ...owner.data, ...data },
  });
  const append = (owner: Row, k: string, item: any) =>
    update(owner, { [k]: [...(owner.data[k] ?? []), item] });
  if (a.kind === 'ethernet_port' || b.kind === 'ethernet_port')
    throw Error(
      'Connect Ethernet ports to another ECU. Use the round ECU handle for a shared bus.',
    );
  if (pair === 'functions>functions') return update(b.owner, { parent_ref: a.id });
  if (pair === 'functions>logical_components') return append(a.owner, 'component_refs', b.id);
  if (pair === 'ecus>networks' || pair === 'networks>ecus') {
    const [ecu, bus] = a.kind === 'ecus' ? [a, b] : [b, a];
    if (view === 'Topology' && bus.value.bus_type === 'AUTOMOTIVE_ETHERNET')
      throw Error('Use Logical Network to change VLAN membership.');
    if (bus.value.nodes?.includes(ecu.id)) throw Error('This ECU is already connected.');
    return append(bus.owner, 'nodes', ecu.id);
  }
  if (pair === 'logical_components>ecus')
    return create('software_allocations', { component_ref: a.id, ecu_ref: b.id });
  if (pair === 'output>input') {
    if (a.value.interface_ref !== b.value.interface_ref)
      throw Error('Select ports with matching interfaces.');
    const step = { from: a.id, to: b.id, interface: a.value.interface_ref };
    return container
      ? append(container, 'steps', step)
      : create('functional_chains', { steps: [step] });
  }
  if (pair === 'signals>frames')
    return append(b.owner, 'signals', { signal_ref: a.id, start_bit: 0, byte_order: 'intel' });
  if (pair === 'frames>networks')
    return create('communication_bindings', {
      frame_binding: { frame_ref: a.id, bus_ref: b.id, tx_ecu_ref: '', rx_ecu_refs: [] },
    });
  if (pair === 'services>networks')
    return create('communication_bindings', {
      service_binding: {
        service_ref: a.id,
        bus_ref: b.id,
        provider_ecu_ref: '',
        vlan_id: b.value.vlan_id ?? 1,
        port: 1,
      },
    });
  if (pair === 'networks>networks' && view === 'Network')
    return create('signal_routings', {
      source_bus_ref: a.id,
      target_bus_ref: b.id,
      signal_ref: '',
    });
  if (pair === 'fuse>ecus') {
    if (b.value.power_in_redundant) throw Error('Disconnect an existing power input first.');
    return update(b.owner, {
      [b.value.power_in ? 'power_in_redundant' : 'power_in']: {
        source_ref: a.id,
        max_current_a: 1,
      },
    });
  }
  if (pair === 'ecu_pin>port' || pair === 'ecu_pin>networks') {
    const { ecu_ref, connector_id, pin, role } = a.value;
    return create('pinout_mappings', {
      ecu_ref,
      connector_id,
      pin,
      expected_role: role,
      logical_ref: b.id,
    });
  }
  if (view === 'Harness') {
    const end = (p: Part) =>
      p.kind === 'fuse'
        ? { kind: 'fuse', fuse_ref: p.id }
        : Object.fromEntries(Object.entries(p.value).filter(([k]) => k !== 'role'));
    const wire = { id: 'wire:', from: end(a), to: end(b), cross_section_mm2: 0.5 };
    return container ? append(container, 'wires', wire) : create('harnesses', { wires: [wire] });
  }
  if (pair === 'state>state' && a.owner.id === b.owner.id)
    return append(a.owner, 'transitions', { from: a.value.name, to: b.value.name });
  throw Error('Unsupported connection. Check direction and endpoint types.');
}

export const instructions: Partial<Record<View, string>> = {
  Topology: 'ECU → Bus · Ethernet port ↔ Port',
  Deployment: 'Component → ECU',
  Functions: 'Double-click to explore · Drag output → input',
  Interfaces: 'Output → Input',
  Network: 'Signal → Frame · Frame / Service → Bus · Bus → Bus',
  Power: 'Fuse → ECU',
  Pinout: 'Pin → Bus / Port',
  Harness: 'Connect two endpoints',
  States: 'State → State',
};
