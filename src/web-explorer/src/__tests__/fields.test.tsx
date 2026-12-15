import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Fields } from '../studio/Fields';
import type { Data, Draft, State } from '../studio/model';

const string = { type: 'string' };
const textList = { type: 'array', items: string };
const object = (properties: Data) => ({
  type: 'object',
  additionalProperties: false,
  properties,
});

const project: State = {
  root: '/car',
  version: 1,
  active: {},
  undo: false,
  redo: false,
  dirty: [],
  issues: [],
  rows: [
    {
      id: 'req:lights',
      kind: 'requirements',
      file: 'requirements/a.yaml',
      data: { id: 'req:lights', title: 'Lighting' },
    },
    {
      id: 'automatic',
      kind: 'features',
      file: 'variants/base.yaml',
      data: { id: 'automatic', type: 'bool', description: 'Automatic lights', default: false },
    },
    {
      id: 'region',
      kind: 'features',
      file: 'variants/base.yaml',
      data: { id: 'region', type: 'enum', values: ['EU', 'JP'], default: 'EU' },
    },
    {
      id: 'comp:a',
      kind: 'logical_components',
      file: 'functional/a.yaml',
      data: { outputs: {}, inputs: [null], wires: 'malformed' },
    },
  ],
  files: ['requirements/a.yaml', 'variants/base.yaml'],
  layers: { requirements: 'requirements', variants: 'variants' },
  schemas: {
    requirements: object({
      requirements: {
        items: object({
          id: string,
          title: string,
          tags: textList,
          parent_ref: { anyOf: [{ type: 'string', pattern: '^req:' }, { type: 'null' }] },
        }),
      },
    }),
    variants: object({
      variants: { items: object({ id: string, name: string, features: { type: 'object' } }) },
    }),
    project: object({ design_scope: string, project_name: string }),
  },
};

function inspector(initial: Draft) {
  const update = vi.fn();
  function Editor() {
    const [draft, setDraft] = useState(initial);
    return (
      <Fields
        draft={draft}
        project={project}
        change={(d) => {
          update(d);
          setDraft(d);
        }}
      />
    );
  }
  render(<Editor />);
  return update;
}

const edit = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });

describe('Studio inspector', () => {
  it('reserves an ID from the name, retains manual overrides and suggests labeled references', () => {
    const update = inspector({
      id: '',
      file: 'requirements/a.yaml',
      kind: 'requirements',
      create: true,
      data: {},
    });
    expect(screen.getByLabelText('Destination YAML').closest('details')).not.toHaveAttribute(
      'open',
    );
    edit('Title', 'Lights');
    expect(screen.getByLabelText('ID')).toHaveValue('req:lights_2');
    edit('Title', '');
    edit('Title', 'Automatic');
    expect(screen.getByLabelText('ID')).toHaveValue('req:automatic');
    fireEvent.click(screen.getByText('Advanced'));
    edit('ID', 'req:manual');
    edit('Title', 'Lighting');
    expect(screen.getByLabelText('ID')).toHaveValue('req:manual');
    const parent = screen.getByLabelText('Parent') as HTMLInputElement;
    expect(parent.list?.options[0]?.label).toBe('Lighting');
    expect(parent.list?.options[0]?.value).toBe('req:lights');
    edit('Parent', 'req:lights');
    expect(update.mock.lastCall?.[0].data.parent_ref).toBe('req:lights');
    expect(parent.closest('[data-field]')).toHaveAttribute('data-field', 'parent_ref');
  });

  it('repairs invalid arrays and unknown properties without silently deleting data', () => {
    const update = inspector({
      id: '@draft:1',
      kind: 'requirements',
      file: 'requirements/a.yaml',
      data: { id: 'req:lights', title: 'Repair', tags: 'draft', unexpected: 123 },
    });
    expect(update).not.toHaveBeenCalled();
    edit('ID', 'req:fixed');
    fireEvent.click(screen.getByRole('button', { name: 'Replace with a list' }));
    expect(update.mock.lastCall?.[0].data).toMatchObject({
      id: 'req:fixed',
      tags: [],
      unexpected: 123,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remove unexpected' }));
    expect(update.mock.lastCall?.[0].data).not.toHaveProperty('unexpected');
  });

  it('edits feature values as typed entries and prevents accidental duplicate keys', () => {
    const update = inspector({
      id: 'base',
      kind: 'variants',
      file: 'variants/base.yaml',
      data: { id: 'base', name: 'Base', features: { automatic: true } },
    });
    expect(screen.getByLabelText('ID')).toHaveAttribute('readonly');
    fireEvent.click(screen.getByText('Features'));
    expect(screen.getByText('Automatic lights')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: /Value/ }), {
      target: { value: 'false' },
    });
    edit('New key', 'automatic');
    expect(screen.getByRole('button', { name: 'Add entry' })).toBeDisabled();
    edit('New key', 'region');
    fireEvent.click(screen.getByRole('button', { name: 'Add entry' }));
    expect(update.mock.lastCall?.[0].data.features).toEqual({ automatic: false, region: 'EU' });
    fireEvent.change(screen.getByDisplayValue('EU'), { target: { value: 'JP' } });
    fireEvent.click(screen.getByTitle('Remove automatic'));
    expect(update.mock.lastCall?.[0].data.features).toEqual({ region: 'JP' });
  });

  it('offers ports from the selected ECU while allowing incomplete endpoint edits', () => {
    const endpoint = { ...object({ ecu_ref: string, port: string }), title: 'EthernetEndpoint' };
    const state: State = {
      ...project,
      layers: { ethernet_links: 'topology' },
      schemas: { topology: object({ ethernet_links: { items: object({ a: endpoint }) } }) },
      rows: ['front', 'rear'].map((name) => ({
        kind: 'ecus',
        id: 'ecu:' + name,
        file: 'topology/ecus.yaml',
        data: { ethernet_ports: [{ name: name + '_port' }] },
      })),
    };
    const draft: Draft = {
      kind: 'ethernet_links',
      id: 'link:one',
      file: 'topology/cable.yaml',
      data: { a: { ecu_ref: 'ecu:front', port: 'missing' } },
    };
    const update = vi.fn();
    const { rerender } = render(<Fields project={state} draft={draft} change={update} />);
    fireEvent.click(screen.getByText('Endpoint A'));
    const ports = () =>
      Array.from((screen.getByLabelText('Port') as HTMLInputElement).list!.options).map(
        (o) => o.value,
      );
    expect(ports()).toEqual(['front_port']);
    edit('Port', 'future_port');
    expect(update.mock.lastCall?.[0].data.a.port).toBe('future_port');
    rerender(
      <Fields
        project={state}
        draft={{ ...draft, data: { a: { ecu_ref: 'ecu:rear', port: 'missing' } } }}
        change={update}
      />,
    );
    expect(ports()).toEqual(['rear_port']);
  });

  it('retains the completeness policy when editing a scoped project', () => {
    const update = inspector({
      id: '@project',
      kind: 'project',
      file: 'arction.yaml',
      data: { project_name: 'Pilot', design_scope: 'vehicle' },
    });
    expect(screen.queryByLabelText('Design Scope')).toBeNull();
    edit('Project Name', 'Lighting');
    expect(update.mock.lastCall?.[0].data.design_scope).toBe('vehicle');
  });
});
