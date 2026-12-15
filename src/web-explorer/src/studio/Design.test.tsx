import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Catalog, Release, type TraceIndex } from './Design';
import type { Row, State } from './model';

it('presents variant-specific direct and derived requirement links with source navigation', async () => {
  const requirement = {id: 'REQ-001', kind: 'requirements', file: 'requirements/a.yaml',
    data: {title: 'Lighting requirement'}};
  const component = {id: 'comp:light', kind: 'logical_components', file: 'functional/component.yaml',
    data: {name: 'Lamp controller', req_refs: ['REQ-001']}};
  const ecu = {id: 'ecu:body', kind: 'ecus', file: 'topology/body.yaml',
    data: {name: 'Body ECU'}};
  const hidden = {id: 'REQ-002', kind: 'requirements', file: 'requirements/b.yaml',
    data: {title: 'Excluded requirement'}};
  const rows: Row[] = [requirement, component, ecu, hidden];
  const traceIndex: TraceIndex = {
    'REQ-001': {
      parents: [], children: [], derived: [], communication: [],
      direct: [{id: component.id, kind: 'component', file: component.file, line: 12}],
      deployment: [{id: ecu.id, kind: 'ecu', file: ecu.file, line: 3}],
    },
  };
  const pick = vi.fn();
  render(<Catalog rows={rows} view="Requirements" selected={requirement.id} traceIndex={traceIndex}
    scope="" enter={vi.fn()} pick={pick} />);
  expect(screen.getByText('Direct references (1)')).toBeVisible();
  expect(screen.getByText('Deployment impact (1)')).toBeVisible();
  expect(screen.getByText('Not in variant')).toBeVisible();
  expect(screen.getByText(/functional\/component.yaml:12/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', {name: /Body ECU/}));
  expect(pick).toHaveBeenCalledWith(ecu.id);
});

it.each(['1.1', '1.2'])('applies the release selection policy for schema %s', async (schema) => {
  const project: State = {
    root: '', rows: [{id: '@project', file: 'arction.yaml', kind: 'project',
      data: {schema_version: schema}}],
    files: [], version: 0, dirty: [], undo: false, redo: false, layers: {}, schemas: {},
    active: {base: [], premium: []},
    issues: [{severity: 'ERROR', code: 'RULE', message: 'Premium error', variant: 'premium', drc: true}],
  };
  render(<Release project={project} close={vi.fn()} publish={vi.fn()} />);
  const button = screen.getByRole('button', {name: /choose folder and release/i});
  expect(button).toBeDisabled();
  await userEvent.click(screen.getByRole('checkbox', {name: 'premium'}));
  if (schema === '1.2') expect(button).toBeEnabled();
  else expect(button).toBeDisabled();
});
