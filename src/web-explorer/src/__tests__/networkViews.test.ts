import { describe, expect, it } from 'vitest';
import { cableChanges, type Socket } from '../studio/CableEditor';
import { connect, diagram, disconnect } from '../studio/diagram';
import type { Data, Row, State } from '../studio/model';
import { domains, ethernet, physicalMembers, projectNetwork } from '../studio/networkViews';

const row = (kind: string, id: string, data: Data = {}): Row => ({
  kind,
  id,
  file: 'topology/test.yaml',
  data: { id, ...data },
});

function project(rows: Row[]): State {
  const definition = { items: { type: 'object', properties: {} } };
  return {
    root: '/vehicle',
    version: 1,
    rows,
    issues: [],
    dirty: [],
    files: [],
    active: {},
    undo: false,
    redo: false,
    layers: { networks: 'topology', ethernet_links: 'topology' },
    schemas: { topology: { properties: { networks: definition, ethernet_links: definition } } },
  };
}

const port = (name: string) => ({ name, phy: '100BASE-T1', speed_mbps: 100, vlan_ids: [7] });
const ecu = (id: string, ...ports: string[]) =>
  row('ecus', id, { ethernet_ports: ports.map(port) });
const cable = (id: string, a: string, left: string, b: string, right: string) =>
  row('ethernet_links', id, {
    a: { ecu_ref: a, port: left },
    b: { ecu_ref: b, port: right },
    speed_mbps: 100,
  });
const domain = () =>
  row('networks', 'bus:lighting', {
    name: 'Lighting',
    bus_type: ethernet,
    vlan_id: 7,
    nodes: ['ecu:main', 'ecu:rear'],
  });

// Two transit ECUs forward traffic on VLAN 7. The branch to the meter carries
// an independent physical cable and a shared CAN FD bus.
function vehicle() {
  const front = ecu('ecu:front', 'left', 'right', 'aux');
  const center = ecu('ecu:center', 'left', 'right');
  front.data.ethernet_switches = [{ name: 'sw', ports: ['left', 'right', 'aux'], vlan_ids: [7] }];
  center.data.ethernet_switches = [{ name: 'sw', ports: ['left', 'right'], vlan_ids: [] }];
  return [
    ecu('ecu:main', 'out'),
    front,
    center,
    ecu('ecu:rear', 'in'),
    ecu('ecu:meter', 'in'),
    cable('link:one', 'ecu:main', 'out', 'ecu:front', 'left'),
    cable('link:two', 'ecu:front', 'right', 'ecu:center', 'left'),
    cable('link:three', 'ecu:center', 'right', 'ecu:rear', 'in'),
    cable('link:spur', 'ecu:front', 'aux', 'ecu:meter', 'in'),
    domain(),
    row('networks', 'bus:fd', {
      bus_type: 'CAN_FD',
      nodes: ['ecu:front', 'ecu:meter'],
      controller_names: { 'ecu:front': 'can1', 'ecu:meter': 'can2' },
    }),
    row('services', 'svc:lamps'),
    row('communication_bindings', 'bind:lighting', {
      service_binding: {
        service_ref: 'svc:lamps',
        bus_ref: 'bus:lighting',
        vlan_id: 7,
        provider_ecu_ref: 'ecu:main',
        consumer_ecu_refs: ['ecu:rear'],
      },
    }),
    row('signals', 'sig:lux'),
    row('frames', 'frm:lux', { signals: [{ signal_ref: 'sig:lux', start_bit: 4 }] }),
    row('communication_bindings', 'bind:lux', {
      frame_binding: {
        frame_ref: 'frm:lux',
        bus_ref: 'bus:fd',
        tx_ecu_ref: 'ecu:front',
        rx_ecu_refs: ['ecu:meter'],
      },
    }),
  ];
}

const ids = (entries: { id: string }[]) => new Set(entries.map((r) => r.id));
const route = [
  'ecu:main',
  'ecu:front',
  'ecu:center',
  'ecu:rear',
  'link:one',
  'link:two',
  'link:three',
];

describe('Physical and logical network projections', () => {
  it('draws port pairs and shared buses physically while keeping logical membership separate', () => {
    const rows = vehicle();
    const physical = diagram('Topology', rows);
    expect(ids(physical.nodes)).toEqual(
      new Set(['ecu:main', 'ecu:front', 'ecu:center', 'ecu:rear', 'ecu:meter', 'bus:fd']),
    );
    expect(physical.edges.find((e) => e.id === 'link:two')).toMatchObject({
      protocol: ethernet,
      source: 'ecu:front',
      sourcePort: 'right',
      target: 'ecu:center',
      targetPort: 'left',
    });
    const logical = diagram('Network', rows);
    const vlan = logical.nodes.find((n) => n.id === 'bus:lighting')!;
    expect(vlan.title).toContain('VLAN 7');
    expect(logical.edges.some((e) => e.owner.kind === 'ethernet_links')).toBe(false);
    const members = logical.edges.filter((e) => e.source === vlan.id && e.label === 'Member');
    expect(members.map((e) => e.target)).toEqual(['ecu:main', 'ecu:rear']);
    const meter = physical.nodes.find((n) => n.id === 'ecu:meter')!;
    expect(() => connect(project(rows), 'Topology', meter, vlan)).toThrow(/Logical Network/);
    expect(connect(project(rows), 'Network', meter, vlan).data.nodes).toEqual([
      'ecu:main',
      'ecu:rear',
      'ecu:meter',
    ]);
  });

  it.each(['Topology', 'Network'] as const)(
    'removes only the disconnected controller in %s',
    (view) => {
      const drawing = diagram(view, vehicle());
      const edge = drawing.edges.find((e) => e.owner.id === 'bus:fd' && e.index === 0)!;
      if (view === 'Topology') expect(edge.sourcePort).toBe('can1');
      const changed = disconnect(edge);
      expect(changed?.data.nodes).toEqual(['ecu:meter']);
      expect(changed?.data.controller_names).toEqual({ 'ecu:meter': 'can2' });
      expect(edge.owner.data.nodes).toEqual(['ecu:front', 'ecu:meter']);
      expect(edge.owner.data.controller_names['ecu:front']).toBe('can1');
    },
  );

  it('retains the controller until the last duplicate membership is removed from a draft', () => {
    const rows = vehicle();
    const bus = rows.find((r) => r.id === 'bus:fd')!;
    bus.data.nodes.push('ecu:front');
    const edges = diagram('Topology', rows).edges.filter((e) => e.owner.id === bus.id);
    expect(edges).toHaveLength(2);
    expect(disconnect(edges[0]!)?.data.controller_names).toEqual(bus.data.controller_names);
  });

  it('includes transit switches in either direction and excludes an unrelated branch', () => {
    const rows = vehicle();
    const members = ['ecu:main', 'ecu:rear'];
    expect(physicalMembers(rows, members, 7)).toEqual(new Set(route));
    expect(physicalMembers([...rows].reverse(), [...members].reverse(), 7)).toEqual(new Set(route));
    const index = domains(rows);
    const filtered = projectNetwork(diagram('Topology', rows), rows, true, index, {
      protocol: ethernet,
      network: 'bus:lighting',
    })('bus:lighting');
    expect(new Set(filtered.highlight)).toEqual(new Set(route));
    expect(ids(filtered.drawing.edges)).toEqual(new Set(['link:one', 'link:two', 'link:three']));
    expect(ids(filtered.drawing.nodes)).toEqual(
      new Set(route.filter((id) => id.startsWith('ecu:'))),
    );
  });

  it.each(['host only', 'unbridged port', 'port VLAN', 'switch VLAN'])(
    'blocks forwarding for %s',
    (reason) => {
      const rows = vehicle();
      const host = rows.find((r) => r.id === 'ecu:center')!.data;
      if (reason === 'host only') delete host.ethernet_switches;
      if (reason === 'unbridged port') host.ethernet_switches[0].ports = ['left'];
      if (reason === 'port VLAN') host.ethernet_ports[1].vlan_ids = [8];
      if (reason === 'switch VLAN') host.ethernet_switches[0].vlan_ids = [8];
      const scope = domains(rows).get('bus:lighting')!;
      expect(scope.mapped).toBe(false);
      expect(scope.physical).toEqual(new Set(['ecu:main', 'ecu:rear']));
      expect(scope.logical.has('svc:lamps')).toBe(true);
    },
  );

  it('never infers a cable from a legacy list of Ethernet members', () => {
    const rows = [ecu('ecu:main'), ecu('ecu:rear'), domain()];
    const map = domains(rows);
    expect(map.get('bus:lighting')!.mapped).toBe(false);
    expect(diagram('Network', rows).edges).toHaveLength(2);
    expect(diagram('Topology', rows).edges).toHaveLength(0);
  });

  it('keeps unassigned cables under the Ethernet protocol and excludes CAN controllers', () => {
    const rows = vehicle();
    const filtered = projectNetwork(diagram('Topology', rows), rows, true, domains(rows), {
      protocol: ethernet,
      network: '',
    })('link:two');
    expect(ids(filtered.drawing.edges)).toEqual(
      new Set(['link:one', 'link:two', 'link:three', 'link:spur']),
    );
    expect(ids(filtered.related)).toEqual(new Set(['bus:lighting']));
    expect(ids(filtered.matching)).toEqual(new Set(['bus:lighting']));
  });

  it('keeps network associations visible when switching tabs with a service or cable selected', () => {
    const rows = vehicle();
    const id = 'bus:lighting';
    const filters = { protocol: '', network: '' };
    const index = domains(rows);
    const logical = projectNetwork(
      diagram('Network', rows),
      rows,
      false,
      index,
      filters,
    )('link:two');
    const physical = projectNetwork(
      diagram('Topology', rows),
      rows,
      true,
      index,
      filters,
    )('svc:lamps');
    expect(logical.highlight).toEqual(expect.arrayContaining([id, 'svc:lamps']));
    expect(new Set(physical.highlight)).toEqual(new Set(route));
    expect(physical.related.map((r) => r.id)).toEqual([id]);
  });

  it('shows the service cable on a domain that has parallel isolated host ports', () => {
    const rows = vehicle();
    const network = rows.find((r) => r.id === 'bus:lighting')!;
    delete network.data.vlan_id;
    for (const id of network.data.nodes) {
      rows.find((r) => r.id === id)!.data.ethernet_ports.push({ ...port('aux'), vlan_ids: [8] });
    }
    rows.push(cable('link:aux', 'ecu:main', 'aux', 'ecu:rear', 'aux'));
    rows.find((r) => r.id === 'bind:lighting')!.data.service_binding.vlan_id = 8;
    expect(domains(rows).get(network.id)?.physical.has('link:aux')).toBe(true);
  });

  it('reuses the filtered drawing across selection changes', () => {
    const rows = vehicle();
    const focus = projectNetwork(diagram('Network', rows), rows, false, domains(rows), {
      protocol: ethernet,
      network: '',
    });
    expect(focus('bus:lighting').drawing).toBe(focus('svc:lamps').drawing);
    expect(focus('ecu:front').related).toHaveLength(0);
  });

  it('keeps service roles distinct from signal and frame roles when filtering', () => {
    const rows = vehicle();
    function logical(protocol: string, selected: string) {
      return projectNetwork(diagram('Network', rows), rows, false, domains(rows), {
        protocol,
        network: '',
      })(selected);
    }
    const eth = logical(ethernet, 'svc:lamps');
    expect(ids(eth.drawing.nodes)).toEqual(
      new Set(['bus:lighting', 'ecu:main', 'ecu:rear', 'svc:lamps']),
    );
    expect(eth.drawing.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'ecu:main', target: 'svc:lamps', label: 'Provider' }),
        expect.objectContaining({ source: 'svc:lamps', target: 'ecu:rear', label: 'Consumer' }),
        expect.objectContaining({ source: 'svc:lamps', target: 'bus:lighting', label: 'VLAN 7' }),
      ]),
    );
    const fd = logical('CAN_FD', 'sig:lux');
    expect(ids(fd.related)).toEqual(new Set(['bus:fd']));
    expect(ids(fd.drawing.nodes)).toEqual(
      new Set(['bus:fd', 'ecu:front', 'ecu:meter', 'frm:lux', 'sig:lux']),
    );
    expect(fd.drawing.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'sig:lux', target: 'frm:lux', label: 'Bit 4' }),
        expect.objectContaining({ source: 'ecu:front', target: 'frm:lux', label: 'Sender' }),
        expect.objectContaining({ source: 'frm:lux', target: 'ecu:meter', label: 'Receiver' }),
        expect.objectContaining({ source: 'frm:lux', target: 'bus:fd', label: 'Carries' }),
      ]),
    );
  });
});

const socket = (ecu: string, port = '', bridge = '', join: string[] = []): Socket => ({
  ecu,
  port,
  bridge,
  join,
});
const options = { speed: 100, domain: '', vlan: '7', harness: '' };

describe('Ethernet cable previews', () => {
  it('creates a cable, host ports, a new switch and a VLAN in one immutable preview', () => {
    const rows = [ecu('ecu:a', 'eth1'), ecu('ecu:b'), row('harnesses', 'hrn:pair')];
    const before = structuredClone(rows);
    const changes = cableChanges(project(rows), {
      ...options,
      speed: 1000,
      domain: '+',
      harness: 'hrn:pair',
      a: socket('ecu:a', '', '+', ['eth1']),
      b: socket('ecu:b'),
    });
    expect(rows).toEqual(before);
    expect(changes).toHaveLength(4);
    const link = changes.find((r) => r.kind === 'ethernet_links')!;
    expect(link.create).toBe(true);
    expect(link.data).toMatchObject({
      id: expect.stringMatching(/^link:/),
      speed_mbps: 1000,
      harness_ref: 'hrn:pair',
      a: { ecu_ref: 'ecu:a', port: 'eth1_2' },
      b: { ecu_ref: 'ecu:b', port: 'eth1' },
    });
    const a = changes.find((r) => r.id === 'ecu:a')!.data;
    expect(a.ethernet_ports[1]).toMatchObject({
      name: 'eth1_2',
      phy: '1000BASE-T1',
      speed_mbps: 1000,
      vlan_ids: [7],
    });
    expect(a.ethernet_switches[0]).toMatchObject({ ports: ['eth1_2', 'eth1'], vlan_ids: [7] });
    expect(changes.find((r) => r.kind === 'networks')?.data).toMatchObject({
      bus_type: ethernet,
      nodes: ['ecu:a', 'ecu:b'],
      bitrate_kbps: 1000000,
      vlan_id: 7,
    });
  });

  it('reserves one ECU-local namespace for generated ports and switches', () => {
    const host = ecu('ecu:a', 'switch1');
    host.data.ethernet_switches = [{ name: 'eth1', ports: ['switch1'] }];
    const changes = cableChanges(project([host, ecu('ecu:b')]), {
      ...options,
      a: socket(host.id, '', '+'),
      b: socket('ecu:b'),
    });
    const updated = changes.find((r) => r.id === host.id)!.data;
    const names = [...updated.ethernet_ports, ...updated.ethernet_switches].map(
      (item) => item.name,
    );
    expect(new Set(names).size).toBe(4);
    const link = changes.find((r) => r.kind === 'ethernet_links')!.data;
    expect(updated.ethernet_switches[1].ports).toEqual([link.a.port]);
    expect(link.b.port).toBe('eth1');
  });

  it('reuses free ports without changing their properties', () => {
    const rows = [ecu('ecu:a', 'left'), ecu('ecu:b', 'right')];
    const changes = cableChanges(project(rows), {
      ...options,
      a: socket('ecu:a', 'left'),
      b: socket('ecu:b', 'right'),
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]?.data).toMatchObject({
      a: { ecu_ref: 'ecu:a', port: 'left' },
      b: { ecu_ref: 'ecu:b', port: 'right' },
    });
  });

  it('rejects occupied ports at either end and disallows self-links', () => {
    const state = project(vehicle());
    for (const a of [socket('ecu:main', 'out'), socket('ecu:front', 'left')]) {
      expect(() => cableChanges(state, { ...options, a, b: socket('ecu:rear') })).toThrow(
        /occupied/,
      );
    }
    expect(() =>
      cableChanges(state, {
        ...options,
        a: socket('ecu:main', 'out'),
        b: socket('ecu:main'),
      }),
    ).toThrow(/different ECUs/);
  });

  it('joins an existing embedded switch and extends its domain without duplicate members', () => {
    const hub = ecu('ecu:main', 'uplink', 'spare');
    hub.data.ethernet_switches = [{ name: 'sw', ports: ['uplink'], vlan_ids: [7] }];
    const changes = cableChanges(project([hub, ecu('ecu:meter'), domain()]), {
      ...options,
      a: socket('ecu:main', 'spare', 'sw'),
      b: socket('ecu:meter'),
      domain: 'bus:lighting',
    });
    expect(changes.find((r) => r.id === hub.id)?.data.ethernet_switches[0].ports).toEqual([
      'uplink',
      'spare',
    ]);
    expect(changes.find((r) => r.id === 'ecu:meter')?.data.ethernet_ports[0].vlan_ids).toEqual([7]);
    expect(changes.find((r) => r.id === 'bus:lighting')?.data.nodes).toEqual([
      'ecu:main',
      'ecu:rear',
      'ecu:meter',
    ]);
    expect(hub.data.ethernet_switches[0].ports).toEqual(['uplink']);
  });
});
