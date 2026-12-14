import { uniqueId } from './ids';
import { type Data, type Draft, type Row, type State } from './model';

export const assistants = {
  Requirements: 'Add requirements',
  Functions: 'Define functions',
  Implementation: 'Implement function',
  Interfaces: 'Connect components',
  Topology: 'Generate topology',
  Deployment: 'Deploy components',
  Network: 'Bind signal to bus',
  Variants: 'Create variant',
  Feature: 'Add feature',
} as const;
export type Assistant = keyof typeof assistants;

export const caption = (r: Row) => String(r.data.title || r.data.name || r.id);
export const records = (rows: Row[], kind: string) => rows.filter((r) => r.kind === kind);
export const list = (items: unknown): any[] => (Array.isArray(items) ? items : []);
export const names = (text: string): string[] =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

export function ancestors(rows: Row[], id: string) {
  const index = new Map(rows.map((r) => [r.id, r]));
  const result: Row[] = [];
  const visited = new Set<string>();
  let row = index.get(id);
  while (row && !visited.has(row.id)) {
    visited.add(row.id);
    result.unshift(row);
    row = index.get(row.data.parent_ref);
  }
  return result;
}

export function requirementTree(rows: Row[]) {
  const requirements = records(rows, 'requirements');
  const children = new Map<string, Row[]>();
  const visited = new Set<string>();
  for (const row of requirements) {
    const parent = row.data.parent_ref;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(row);
  }
  const result: { row: Row; depth: number }[] = [];
  // A deleted parent or a broken cycle must never hide an editable record.
  const ids = new Set(requirements.map((r) => r.id));
  const roots = requirements.filter((r) => !ids.has(r.data.parent_ref));
  for (const root of [...roots, ...requirements]) {
    const pending = [{ row: root, depth: 0 }];
    while (pending.length) {
      const entry = pending.pop()!;
      if (visited.has(entry.row.id)) continue;
      visited.add(entry.row.id);
      result.push(entry);
      const descendants = children.get(entry.row.id) ?? [];
      for (let i = descendants.length - 1; i >= 0; i--)
        pending.push({ row: descendants[i]!, depth: entry.depth + 1 });
    }
  }
  return result;
}

export function buildChanges(project: State, stage: Assistant, values: Data): Draft[] {
  const used = new Set(project.rows.map((r) => r.data.id || r.id));
  const changes: Draft[] = [];
  function find(id: string) {
    const row = project.rows.find((r) => r.id === id);
    if (!row) throw Error('Select an existing object first.');
    return row;
  }
  function create(kind: string, name: string, data: Data) {
    const id = data.id || uniqueId(kind, name, used);
    const file =
      project.rows.find((r) => r.kind === kind)?.file ??
      project.layers[kind] + '/' + kind + '.yaml';
    changes.push({ kind, file, create: true, id: '', data: { id, ...data } });
    return id;
  }
  function update(row: Row, patch: Data) {
    changes.push({ ...row, data: { ...row.data, ...patch } });
  }
  const { parent, requirement, existing, asil, description, source, target, datatype } = values;
  const titles = names(values.names ?? '');
  const name = values.name?.trim();
  const req_refs = requirement ? [requirement] : [];
  switch (stage) {
    case 'Requirements':
      for (const title of titles)
        create('requirements', title, {
          title,
          kind: values.kind.trim(),
          parent_ref: parent || undefined,
          description,
          asil,
          status: 'draft',
        });
      break;
    case 'Functions':
      if (existing && requirement) {
        const fn = find(existing);
        update(fn, { req_refs: [...new Set([...list(fn.data.req_refs), ...req_refs])] });
      } else
        for (const title of titles)
          create('functions', title, {
            name: title,
            parent_ref: parent || undefined,
            asil,
            description,
            req_refs,
          });
      break;
    case 'Implementation': {
      const fn = find(values.fn);
      const components = existing
        ? [existing]
        : titles.map((title) =>
            create('logical_components', title, { name: title, asil: fn.data.asil ?? 'QM' }),
          );
      if (components.length)
        update(fn, {
          component_refs: [...new Set([...list(fn.data.component_refs), ...components])],
        });
      break;
    }
    case 'Interfaces': {
      if (source === target) throw Error('Choose two different components.');
      const bit_length = datatype === 'bool' ? 1 : Number(datatype.match(/\d+/)[0]);
      const signal = create('signals', name, {
        name,
        datatype,
        bit_length,
        unit: values.unit,
        req_refs,
        min: values.min === '' ? undefined : Number(values.min),
        max: values.max === '' ? undefined : Number(values.max),
      });
      const port = signal.slice(4);
      for (const [id, side] of [
        [source, 'outputs'],
        [target, 'inputs'],
      ] as const) {
        const row = find(id);
        const ports = list(row.data[side]);
        if (ports.some((p) => p?.name === port))
          throw Error('A port with this name exists. Choose a different data name.');
        update(row, { [side]: [...ports, { name: port, interface_ref: signal }] });
      }
      create('functional_chains', name, {
        name,
        req_refs,
        e2e_latency_budget_ms: Number(values.budget),
        steps: [{ from: source + '.out.' + port, to: target + '.in.' + port, interface: signal }],
      });
      break;
    }
    case 'Topology':
      for (const kind of ['ecus', 'networks', 'ethernet_links'])
        for (const item of list(values.topology[kind])) create(kind, item.name, item);
      break;
    case 'Deployment':
      for (const [component, ecu] of Object.entries<string>(values.assignments)) {
        if (!ecu) continue;
        const title = caption(find(component)) + ' on ' + caption(find(ecu));
        create('software_allocations', title, {
          name: title,
          component_ref: component,
          ecu_ref: ecu,
        });
      }
      break;
    case 'Network': {
      const signal = find(values.signal);
      const bus = find(values.bus);
      if (source === target || ![source, target].every((id) => list(bus.data.nodes).includes(id)))
        throw Error('Choose two different members of the selected bus.');
      const bus_type = bus.data.bus_type;
      const title = caption(signal);
      const frame = create('frames', title, {
        name: title,
        bus_type,
        can_id: Number(values.address),
        is_fd: bus_type === 'CAN_FD',
        dlc: 8,
        cycle_time_ms: Number(values.period),
        signals: [{ signal_ref: signal.id, start_bit: 0, byte_order: 'intel' }],
      });
      create('communication_bindings', title, {
        name: title,
        frame_binding: {
          frame_ref: frame,
          bus_ref: bus.id,
          tx_ecu_ref: source,
          rx_ecu_refs: [target],
        },
      });
      break;
    }
    case 'Variants':
      if (name) create('variants', name, { name, features: values.features });
      break;
    case 'Feature':
      if (name) {
        const feature = create('features', name, {
          description: name,
          type: 'bool',
          default: false,
        });
        for (const id of values.enabled) {
          const variant = find(id);
          update(variant, { features: { ...variant.data.features, [feature]: true } });
        }
        if (values.applies) update(find(values.applies), { variants: feature });
      }
      break;
  }
  if (!changes.length) throw Error('Enter at least one change to preview.');
  return changes;
}
