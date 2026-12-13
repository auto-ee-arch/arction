import { describe, expect, it } from 'vitest';
import { connect, diagram, disconnect, type Part } from '../studio/diagram';
import { type Data, type State } from '../studio/model';

const row = (kind: string, id: string, data: Data = {}) => ({
  kind,
  id,
  file: 'example.yaml',
  data: { id, ...data },
});
const part = (kind: string, id: string, data: Data = {}): Part => ({
  kind,
  id,
  owner: row(kind, id, data),
  title: id,
  value: data,
});
const kinds = [
  'software_allocations',
  'communication_bindings',
  'signal_routings',
  'pinout_mappings',
  'harnesses',
  'functional_chains',
];
const project = {
  rows: [],
  layers: Object.fromEntries(kinds.map((k) => [k, 'test'])),
  schemas: {
    test: {
      properties: Object.fromEntries(
        kinds.map((k) => [k, { items: { type: 'object', properties: {} } }]),
      ),
    },
  },
} as unknown as State;

describe('Studio editing commands', () => {
  const ecu = part('ecus', 'ecu:a');
  const bus = part('networks', 'bus:a');
  const signal = part('signals', 'sig:light');
  const frame = part('frames', 'frm:light');
  it('adds and removes a bus member without mutating its source', () => {
    const result = connect(project, 'Topology', ecu, bus);
    const layout = diagram('Topology', [result, ecu.owner]);
    expect(layout.edges).toHaveLength(1);
    expect(disconnect(layout.edges[0]!)?.data.nodes).toEqual([]);
    expect(bus.owner.data.nodes).toBeUndefined();
    expect(connect(project, 'Deployment', part('logical_components', 'comp:a'), ecu).data).toMatchObject(
      { component_ref: 'comp:a', ecu_ref: 'ecu:a' },
    );
  });
  it('maps signals, frame & service bindings and gateway routes', () => {
    expect(connect(project, 'Network', signal, frame).data.signals[0].signal_ref).toBe(signal.id);
    expect(connect(project, 'Network', frame, bus).data.frame_binding.bus_ref).toBe(bus.id);
    expect(
      connect(project, 'Network', part('services', 'svc:a'), bus).data.service_binding.service_ref,
    ).toBe('svc:a');
    expect(connect(project, 'Network', bus, part('networks', 'bus:b')).data.target_bus_ref).toBe(
      'bus:b',
    );
  });
  it('distinguishes power inputs, physical wires and pinout assignments', () => {
    const fuse = part('fuse', 'pwr:f');
    const pin = part('ecu_pin', 'a', {
      kind: 'ecu_pin',
      ecu_ref: 'ecu:a',
      connector_id: 'conn:a',
      pin: '1',
      role: 'CAN_H',
    });
    expect(connect(project, 'Power', fuse, ecu).data.power_in.source_ref).toBe(fuse.id);
    expect(connect(project, 'Pinout', pin, bus).data.expected_role).toBe('CAN_H');
    const wire = connect(project, 'Harness', pin, fuse).data.wires[0];
    expect(wire.from.role).toBeUndefined();
    expect(wire.to.fuse_ref).toBe(fuse.id);
  });
  it('uses matching functional ports and state-machine scoped names', () => {
    const out = part('output', 'comp:a.out.x', { interface_ref: signal.id });
    const input = part('input', 'comp:b.in.y', { interface_ref: signal.id });
    expect(connect(project, 'Functions', out, input).data.steps[0]).toEqual({
      from: out.id,
      to: input.id,
      interface: signal.id,
    });
    expect(() => connect(project, 'Functions', out, part('input', 'wrong'))).toThrow();
    const sm = row('state_machines', 'sm:a', { states: [{ name: 'idle' }, { name: 'run' }] });
    const states = diagram('States', [sm]);
    expect(connect(project, 'States', states.nodes[0]!, states.nodes[1]!).data.transitions).toEqual([
      { from: 'idle', to: 'run' },
    ]);
  });
});
