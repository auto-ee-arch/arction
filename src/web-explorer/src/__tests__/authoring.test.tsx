import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wizard } from '../studio/Wizard';
import {
  ancestors,
  assistants,
  buildChanges,
  requirementTree,
  type Assistant,
} from '../studio/authoring';
import type { Data, Draft, Row, State } from '../studio/model';

const row = (kind: string, id: string, data: Data): Row => ({
  kind,
  id,
  file: kind + '/existing.yaml',
  data: { id, ...data },
});

function design(): State {
  return {
    root: '/vehicle',
    version: 3,
    schemas: {},
    active: {},
    undo: false,
    redo: false,
    dirty: [],
    files: [],
    issues: [],
    layers: {
      functional_chains: 'functional',
      software_allocations: 'deployment',
      communication_bindings: 'deployment',
    },
    rows: [
      row('requirements', 'req:lights', { title: 'Lighting', kind: 'Vehicle', asil: 'ASIL_B' }),
      row('requirements', 'req:auto', { title: 'Automatic lights', parent_ref: 'req:lights' }),
      row('functions', 'fn:control', { name: 'Control', req_refs: ['req:lights'], asil: 'ASIL_A' }),
      row('logical_components', 'comp:read', { name: 'Sensor' }),
      row('logical_components', 'comp:actuate', { name: 'Actuator' }),
      row('ecus', 'ecu:front', { name: 'Front' }),
      row('ecus', 'ecu:rear', { name: 'Rear' }),
      row('ecus', 'ecu:local', { name: 'Local' }),
      row('networks', 'bus:can', {
        name: 'Body',
        bus_type: 'CAN',
        nodes: ['ecu:front', 'ecu:rear'],
      }),
      row('networks', 'bus:fd', {
        name: 'Zone',
        bus_type: 'CAN_FD',
        nodes: ['ecu:local', 'ecu:front'],
      }),
      row('signals', 'sig:lux', { name: 'Lux' }),
      row('frames', 'frm:status', { name: 'Status', can_id: 1 }),
      row('features', 'fog', { description: 'Fog lamps', type: 'bool', default: false }),
      row('features', 'region', { type: 'enum', values: ['EU', 'JP'], default: 'EU' }),
      row('variants', 'base', { name: 'Base', features: { region: 'EU' } }),
    ],
  };
}

function launch(stage: Assistant, seed?: Data, project = design()) {
  const apply = vi.fn<(rows: Draft[]) => void>();
  const cancel = vi.fn();
  render(<Wizard project={project} launch={{ stage, seed }} apply={apply} cancel={cancel} />);
  expect(screen.getByRole('dialog', { name: assistants[stage] })).toBeVisible();
  return { apply, cancel };
}

function change(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

async function commitPreview() {
  click('Preview');
  fireEvent.click(await screen.findByRole('button', { name: 'Apply changes' }));
}

afterEach(() => vi.unstubAllGlobals());

describe('Hierarchy navigation', () => {
  it('lists every requirement once even with missing parents, cycles and arbitrary source order', () => {
    const rows = [
      row('requirements', 'req:b', { parent_ref: 'req:a' }),
      row('requirements', 'req:c', { parent_ref: 'req:b' }),
      row('requirements', 'req:a', {}),
      row('requirements', 'req:d', { parent_ref: 'req:unknown' }),
      row('requirements', 'req:e', { parent_ref: 'req:f' }),
      row('requirements', 'req:f', { parent_ref: 'req:e' }),
    ];
    expect(requirementTree(rows).map(({ row: r, depth }) => [r.id, depth])).toEqual([
      ['req:a', 0],
      ['req:b', 1],
      ['req:c', 2],
      ['req:d', 0],
      ['req:e', 0],
      ['req:f', 1],
    ]);
    expect(ancestors(rows, 'req:c').map((r) => r.id)).toEqual(['req:a', 'req:b', 'req:c']);
    expect(ancestors(rows, 'req:e')).toHaveLength(2);
  });
});

describe('Guided authoring', () => {
  it('previews custom child requirements, reserves unique IDs and applies one batch', async () => {
    const project = design();
    const before = structuredClone(project);
    const { apply } = launch('Requirements', { parent: 'req:lights' }, project);
    expect(screen.getByLabelText(/Type ·/)).toHaveValue('System');
    expect(screen.getByLabelText('Safety level')).toHaveValue('ASIL_B');
    change(/Type ·/, 'Customer');
    change(/Names ·/, 'Auto\nAuto\n');
    click('Preview');
    expect(apply).not.toHaveBeenCalled();
    click('Back');
    expect(screen.getByLabelText(/Names ·/)).toHaveValue('Auto\nAuto\n');
    change(/Names ·/, 'Auto\nAuto\nAuto');
    await commitPreview();
    expect(project).toEqual(before);
    expect(apply).toHaveBeenCalledTimes(1);
    const batch = apply.mock.calls[0]![0];
    expect(batch.map((r) => r.data.id)).toEqual(['req:auto_2', 'req:auto_3', 'req:auto_4']);
    expect(batch[0]).toMatchObject({
      kind: 'requirements',
      create: true,
      file: 'requirements/existing.yaml',
      data: { title: 'Auto', kind: 'Customer', parent_ref: 'req:lights', asil: 'ASIL_B' },
    });
  });

  it('links an existing function and clears the old selection when switching to new functions', async () => {
    const project = design();
    const [existing] = buildChanges(project, 'Functions', {
      requirement: 'req:auto',
      existing: 'fn:control',
    });
    expect(existing?.data.req_refs).toEqual(['req:lights', 'req:auto']);
    const { apply } = launch('Functions', { requirement: 'req:auto' }, project);
    change('Implementation link', 'fn:control');
    expect(screen.queryByLabelText(/Names ·/)).toBeNull();
    change('Requirement', '');
    change('Parent function', 'fn:control');
    change(/Names ·/, 'Filter');
    await commitPreview();
    expect(apply.mock.calls[0]![0][0]).toMatchObject({
      create: true,
      kind: 'functions',
      data: { parent_ref: 'fn:control', name: 'Filter', req_refs: [] },
    });
  });

  it('creates implementations or links existing components without modifying the source', async () => {
    const project = design();
    const changes = buildChanges(project, 'Implementation', {
      fn: 'fn:control',
      names: 'Fuse\nFilter',
    });
    expect(changes[0]?.data.asil).toBe('ASIL_A');
    expect(changes[2]?.data.component_refs).toEqual(['comp:fuse', 'comp:filter']);
    const { apply } = launch('Implementation', { fn: 'fn:control' }, project);
    change('Component', 'comp:read');
    await commitPreview();
    expect(apply.mock.calls[0]![0][0]?.data.component_refs).toEqual(['comp:read']);
    expect(project.rows.find((r) => r.id === 'fn:control')?.data.component_refs).toBeUndefined();
  });

  it('creates a consistent interface, typed ports, and chain after correcting a self connection', async () => {
    const { apply } = launch('Interfaces');
    change('Producer', 'comp:read');
    change('Consumer', 'comp:read');
    change('Data name', 'Lux');
    change('Data type', 'bool');
    click('Preview');
    expect(await screen.findByRole('alert')).toHaveTextContent(/different components/i);
    change('Consumer', 'comp:actuate');
    await commitPreview();
    const batch = apply.mock.calls[0]![0];
    expect(batch[0]?.data).toMatchObject({ id: 'sig:lux_2', bit_length: 1, datatype: 'bool' });
    expect(batch[1]?.data.outputs[0]).toEqual({ name: 'lux_2', interface_ref: 'sig:lux_2' });
    expect(batch[2]?.data.inputs[0]).toEqual({ name: 'lux_2', interface_ref: 'sig:lux_2' });
    expect(batch[3]?.data.steps[0]).toEqual({
      from: 'comp:read.out.lux_2',
      to: 'comp:actuate.in.lux_2',
      interface: 'sig:lux_2',
    });
  });

  it('requests a topology preview from the engine and cancels without applying anything', async () => {
    const request = vi.fn().mockResolvedValue({
      ecus: [{ id: 'ecu:new', name: 'New' }],
      networks: [{ id: 'bus:new', name: 'New bus', nodes: ['ecu:new'] }],
    });
    vi.stubGlobal('studio', { request });
    const { apply, cancel } = launch('Topology');
    change('Architecture', 'distributed');
    expect(screen.queryByLabelText('Central computers')).toBeNull();
    change('Controllers', '3');
    change('Requirement', 'req:auto');
    click('Preview');
    expect(await screen.findByRole('button', { name: 'Apply changes' })).toBeVisible();
    expect(request).toHaveBeenCalledWith(
      'topology.preview',
      expect.objectContaining({
        version: 3,
        zones: 3,
        architecture: 'distributed',
        req_refs: ['req:auto'],
      }),
    );
    click('Cancel');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it('deploys only assigned components in one batch', async () => {
    const { apply } = launch('Deployment');
    click('Preview');
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least one/i);
    change('Sensor', 'ecu:front');
    await commitPreview();
    const changes = apply.mock.calls[0]![0];
    expect(changes).toHaveLength(1);
    expect(changes[0]?.data).toMatchObject({ component_ref: 'comp:read', ecu_ref: 'ecu:front' });
  });

  it('restricts sender and receiver to the chosen bus and binds the generated frame', async () => {
    const { apply } = launch('Network');
    change('Signal', 'sig:lux');
    change('Sender', 'ecu:front');
    change('Receiver', 'ecu:rear');
    change('Bus', 'bus:fd');
    expect(screen.getByLabelText('Sender')).toHaveValue('');
    expect(within(screen.getByLabelText('Receiver')).queryByText('Rear')).toBeNull();
    change('Sender', 'ecu:local');
    change('Receiver', 'ecu:front');
    await commitPreview();
    const [frame, binding] = apply.mock.calls[0]![0];
    expect(frame?.data).toMatchObject({ bus_type: 'CAN_FD', can_id: 2, is_fd: true });
    expect(binding?.data.frame_binding).toEqual({
      bus_ref: 'bus:fd',
      tx_ecu_ref: 'ecu:local',
      rx_ecu_refs: ['ecu:front'],
      frame_ref: frame?.data.id,
    });
  });

  it('keeps Boolean and enum feature types in a variant', async () => {
    const { apply } = launch('Variants');
    change('Variant name', 'Base');
    change('Fog lamps', 'true');
    change('region', 'JP');
    await commitPreview();
    expect(apply.mock.calls[0]![0][0]?.data).toMatchObject({
      id: 'base_2',
      features: { fog: true, region: 'JP' },
    });
  });

  it('adds a feature, updates selected variants and scopes the chosen design object', async () => {
    const { apply } = launch('Feature');
    change('Feature name', 'Automatic');
    fireEvent.click(screen.getByLabelText('Base'));
    change('Replace applicability of', 'fn:control');
    await commitPreview();
    const [feature, variant, fn] = apply.mock.calls[0]![0];
    expect(feature?.data).toMatchObject({ id: 'automatic', default: false, type: 'bool' });
    expect(variant?.data.features).toEqual({ region: 'EU', automatic: true });
    expect(fn?.data.variants).toBe('automatic');
  });
});
