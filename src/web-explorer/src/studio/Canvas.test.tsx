import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Canvas, layoutStorage, localLayout, storePosition } from './Canvas';
import { DesignBar } from './Design';
import { diagram, disconnect } from './diagram';
import type { Data, Row, State } from './model';

vi.mock('../lib/elkLayout', () => ({
  computeElkLayout: vi.fn().mockResolvedValue({ positions: {} }),
}));

const row = (kind: string, id: string, data: Data = {}): Row => ({
  kind, id, file: kind + '.yaml', data: { id, ...data },
});
const path = [
  ['radar', 'fusion', 'objects'],
  ['fusion', 'decision', 'tracks'],
  ['decision', 'actuation', 'demand'],
] as const;
const components = ['radar', 'fusion', 'decision', 'actuation'].map((name) =>
  row('logical_components', 'comp:' + name, {
    name,
    inputs: path.filter(([, end]) => name === end)
      .map(([, , port]) => ({ name: port, interface_ref: 'sig:' + port })),
    outputs: path.filter(([start]) => name === start)
      .map(([, , port]) => ({ name: port, interface_ref: 'sig:' + port })),
  }),
);
const rows = [
  row('project', '@project', { schema_version: '1.4' }),
  row('functions', 'fn:adas', { name: 'ADAS' }),
  row('functions', 'fn:aeb', {
    name: 'AEB', parent_ref: 'fn:adas', component_refs: components.map((c) => c.id),
  }),
  row('functions', 'fn:cruise', { name: 'Cruise' }),
  row('functional_chains', 'fc:brake', {
    name: 'Brake',
    steps: path.map(([start, end, port]) => ({
      from: 'comp:' + start + '.out.' + port,
      to: 'comp:' + end + '.in.' + port,
      interface: 'sig:' + port,
    })),
  }),
  row('signals', 'sig:objects', { name: 'Objects' }),
  row('services', 'svc:radar', { name: 'Radar service' }),
  ...components,
];
const root = '/vehicle';
const project: State = {
  root, rows, version: 5, files: [], dirty: [], undo: false, redo: false,
  schemas: {}, layers: {}, active: {}, issues: [],
};
const storage = (scope: string) => layoutStorage(root, 'Functions', 'base', scope);

function props() {
  const request = vi.fn();
  const onApplied = vi.fn();
  return {
    wiring: { project, request, onApplied, guarded: (run: () => void) => run() },
    view: 'Functions' as const,
    selected: '',
    pick: vi.fn(),
    link: vi.fn(),
    create: vi.fn(),
    edge: vi.fn(),
    readOnly: false,
    storage: storage('fn:adas'),
    diagram: diagram('Functions', rows, 'fn:adas'),
  };
}

function Hierarchy() {
  const [scope, enter] = useState('');
  return (
    <>
      <DesignBar rows={rows} scope={scope} enter={enter} selected="" view="Functions" pick={vi.fn()} />
      <Canvas {...props()} diagram={diagram('Functions', rows, scope)} enter={enter} storage={storage(scope)} />
    </>
  );
}

// In jsdom there is no geometry. Supply just the hit-test and let React Flow
// perform its actual two-click connection gesture, including target normalization.
function join(from: string, to: string) {
  function handle(selector: string) {
    const element = document.querySelector(selector);
    expect(element).not.toBeNull();
    return element!;
  }
  const start = handle(from);
  const end = handle(to);
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => end });
  fireEvent.click(start);
  fireEvent.click(end);
}

const port = (ref: string) => '[data-handleid="' + ref + '"]';
const radar = '.part[title="comp:radar"] ' + port('new-output');
const fusion = '.part[title="comp:fusion"] ' + port('new-input');
const out = port('comp:radar.out.objects');
const input = port('comp:fusion.in.objects');
const preview = () => fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
const change = (name: string, value: string) => fireEvent.change(
  screen.getByLabelText(name), { target: { value } },
);
const report = {
  valid: true, errors: [], warnings: [],
  interface: { id: 'sig:objects', kind: 'signal', name: 'Objects', action: 'reuse', matched_by: 'name' },
  from: { direction: 'out', action: 'reuse', port_ref: 'comp:radar.out.objects' },
  to: { direction: 'in', action: 'reuse', port_ref: 'comp:fusion.in.objects' },
  chain: { id: 'fc:second', name: 'Second', action: 'create', step_action: 'create' },
  changes: [{ id: 'fc:second' }], diff: '+ A new connection',
};

afterEach(() => {
  localStorage.clear();
  Reflect.deleteProperty(document, 'elementFromPoint');
});

describe('Functional canvas hierarchy and layout', () => {
  it('ARC02-AC1 displays all three steps within ADAS and can remove a specific step', () => {
    const scoped = diagram('Functions', rows, 'fn:adas');
    const steps = scoped.edges.filter((e) => e.field === 'steps');
    expect(steps.map((e) => [e.source, e.target, e.sourcePort, e.targetPort])).toEqual(
      path.map(([start, end, name]) => [
        'comp:' + start, 'comp:' + end, 'comp:' + start + '.out.' + name, 'comp:' + end + '.in.' + name,
      ]),
    );
    expect(disconnect(steps[1]!)?.data.steps.map((s: Data) => s.interface))
      .toEqual(['sig:objects', 'sig:demand']);
    expect(diagram('Interfaces', rows).edges).toHaveLength(3);
    expect(diagram('Functions', rows).edges).toHaveLength(0);
  });

  it('drills down twice, goes up by breadcrumb and restores local coordinates', async () => {
    storePosition(storage(''), 'fn:adas', { x: 101, y: 205 });
    storePosition(storage('fn:adas'), 'fn:adas', { x: 400, y: 98 });
    const { container } = render(<Hierarchy />);
    const card = (id: string) => container.querySelector('.part[title="' + id + '"]');
    const position = () => card('fn:adas')!.closest('.react-flow__node');
    expect(position()).toHaveStyle({ transform: 'translate(101px,205px)' });
    expect(card('fn:aeb')).toBeNull();
    fireEvent.doubleClick(card('fn:adas')!);
    expect(card('fn:cruise')).toBeNull();
    expect(position()).toHaveStyle({ transform: 'translate(400px,98px)' });
    fireEvent.doubleClick(card('fn:aeb')!);
    expect(card('fn:adas')).toBeNull();
    expect(container.querySelectorAll('.portRow')).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: /ADAS/ }));
    expect(position()).toHaveStyle({ transform: 'translate(400px,98px)' });
    fireEvent.click(screen.getByRole('button', { name: 'All functions' }));
    expect(position()).toHaveStyle({ transform: 'translate(101px,205px)' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Auto layout' })); });
    expect(localLayout(storage(''))).toEqual({});
    expect(localLayout(storage('fn:adas'))).toEqual({ 'fn:adas': { x: 400, y: 98 } });
    expect(localLayout(layoutStorage('/else', 'Functions', 'base', 'fn:adas'))).toEqual({});
    expect(localLayout(layoutStorage(root, 'Functions', 'high', 'fn:adas'))).toEqual({});
    expect(localLayout(layoutStorage(root, 'Interfaces', 'base', 'fn:adas'))).toEqual({});
  });
});

describe('Port wiring', () => {
  it.each([
    [input, out, 'Reversed connection', 'comp:fusion.in.objects', 'comp:radar.out.objects'],
    [input, port('comp:decision.in.tracks'), 'Both ports are inputs', 'comp:fusion.in.objects', 'comp:decision.in.tracks'],
    [out, port('comp:decision.in.tracks'), 'Incompatible types', 'comp:radar.out.objects', 'comp:decision.in.tracks'],
  ])('ARC02-AC2 blocks %s → %s before preview or apply', async (a, b, error, from, to) => {
    const options = props();
    options.wiring.request.mockResolvedValue({ valid: false, errors: [error] });
    render(<Canvas {...options} />);
    join(a, b);
    expect(await screen.findByRole('alert')).toHaveTextContent(error);
    expect(options.wiring.request).toHaveBeenCalledWith(
      'functional.validateConnection', expect.objectContaining({ from_port: from, to_port: to }),
    );
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(options.wiring.request).toHaveBeenCalledOnce();
    expect(options.link).not.toHaveBeenCalled();
  });

  it('ARC02-AC3 previews case-insensitive interface reuse and applies exactly one batch', async () => {
    const options = props();
    const { request, onApplied } = options.wiring;
    request.mockResolvedValueOnce(report)
      .mockResolvedValueOnce({ ...report, applied: true, state: { version: 6 } });
    render(<Canvas {...options} />);
    join(radar, fusion);
    change('Interface name', 'OBJECTS');
    change('Data type', 'uint32');
    change('Chain name', 'Second');
    change('Latency budget (ms)', '120');
    preview();
    const table = await screen.findByRole('table', { name: 'Connection plan' });
    expect(within(table).getByText(/matched by name/)).toHaveTextContent('sig:objects');
    expect(within(table).getAllByText('reuse')).toHaveLength(3);
    expect(request).toHaveBeenCalledWith('functional.connectPortsPreview', expect.objectContaining({
      from_component: 'comp:radar', to_component: 'comp:fusion',
      interface: { kind: 'signal', name: 'OBJECTS', datatype: 'uint32' },
      chain: { name: 'Second', e2e_latency_budget_ms: 120 },
    }));
    expect(onApplied).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('YAML changes'));
    expect(screen.getByText('+ A new connection')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Apply connection' }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith('functional.connectPortsApply', request.mock.calls[0]![1]);
    expect(onApplied).toHaveBeenCalledWith({ ...project, version: 6 }, expect.any(String), 'fc:second');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('defaults to the original chain and disables a no-op apply on a repeated drag', async () => {
    const options = props();
    options.wiring.request.mockResolvedValue({
      ...report, changes: [], chain: { id: 'fc:brake', action: 'reuse', step_action: 'reuse' },
    });
    render(<Canvas {...options} />);
    join(out, input);
    expect(await screen.findByLabelText('Functional chain')).toHaveValue('fc:brake');
    expect(screen.queryByLabelText('Interface')).toBeNull();
    preview();
    expect(await screen.findByText(/No changes needed/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Apply connection' })).toBeDisabled();
    expect(options.wiring.request.mock.calls[1]![1].interface).toBeUndefined();
  });

  it('allows selecting an existing interface or creating a service and blocks stale plans', async () => {
    const options = props();
    const { request } = options.wiring;
    request.mockResolvedValueOnce({ valid: false, errors: ['Choose another name.'] })
      .mockResolvedValueOnce(report);
    const { rerender } = render(<Canvas {...options} />);
    join(radar, fusion);
    change('Interface', 'service');
    change('Interface name', 'Objects');
    change('Functional chain', 'fc:brake');
    preview();
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose another name.');
    expect(request.mock.calls[0]![1].interface).toEqual({ kind: 'service', name: 'Objects' });
    change('Interface', 'svc:radar');
    preview();
    expect(await screen.findByRole('table')).toBeVisible();
    expect(request.mock.calls[1]![1]).toMatchObject({
      interface: 'svc:radar', chain: { id: 'fc:brake' },
    });
    rerender(<Canvas {...options} wiring={{ ...options.wiring, project: { ...project, version: 7 } }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The project changed.');
    expect(screen.getByRole('button', { name: 'Apply connection' })).toBeDisabled();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps variant previews non-editable and preserves legacy inspection and linking', async () => {
    const options = props();
    const { rerender } = render(<Canvas {...options} readOnly />);
    join(out, input);
    expect(options.link).not.toHaveBeenCalled();
    const legacy = { ...project, rows: [row('project', '@project', { schema_version: '1.3' }), ...rows.slice(1)] };
    rerender(<Canvas {...options} wiring={{ ...options.wiring, project: legacy }} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'OUT objects' })); });
    expect(options.pick).toHaveBeenCalledWith('comp:radar', 'comp:radar.out.objects');
    join(out, input);
    expect(options.link).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'comp:radar.out.objects' }),
      expect.objectContaining({ id: 'comp:fusion.in.objects' }),
    );
    expect(options.wiring.request).not.toHaveBeenCalled();
  });
});
