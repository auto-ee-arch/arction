import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Catalog, type TraceIndex } from './Design';
import type { Row } from './model';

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
