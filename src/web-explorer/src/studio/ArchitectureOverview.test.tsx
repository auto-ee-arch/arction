import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ArchitectureOverview, ValidationCoverage } from './ArchitectureOverview';
import { Catalog } from './Design';
import type { Row } from './model';

function row(kind: string, id: string, data: Row['data'] = {}): Row {
  return { kind, id, file: `design/${kind}.yaml`, data: { title: id, ...data } };
}

describe('Architecture overview', () => {
  it('distinguishes modeled objects, coverage and release readiness', () => {
    const navigate = vi.fn();
    const select = vi.fn();
    render(<ArchitectureOverview
      rows={[row('ecus', 'ecu:central'), row('networks', 'bus:backbone')]}
      project="Complete Vehicle" schema="1.2" variant="base" onNavigate={navigate}
      onSelect={select} coverage={[{
        key: 'physical', scope: 'Physical Ethernet', status: 'not_assessed',
        detail: 'No physical link has been defined.', refs: ['bus:backbone'],
      }]} release_blockers={[{
        code: 'REL-PHYSICAL', severity: 'error', message: 'A logical-only network cannot be released.',
        id: 'bus:backbone',
      }]}
    />);
    expect(screen.getByRole('heading', { name: 'Architecture Overview' })).toBeVisible();
    expect(screen.getByText('Complete Vehicle')).toBeVisible();
    expect(screen.getByText('1 blocker')).toBeVisible();
    expect(screen.getByText('Not assessed')).toBeVisible();
    expect(screen.getByText('No physical link has been defined.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Review requirements' }));
    expect(navigate).toHaveBeenCalledWith('Requirements');
    fireEvent.click(within(screen.getByRole('list', { name: 'Affected objects' }))
      .getByRole('button', { name: 'bus:backbone' }));
    expect(select).toHaveBeenCalledWith('bus:backbone');
  });

  it('does not silently treat an unavailable assessment as passing', () => {
    render(<ValidationCoverage />);
    expect(screen.getByText(/coverage is not available/i)).toBeVisible();
    expect(screen.getByText(/release readiness has not been evaluated/i)).toBeVisible();
    expect(screen.queryByText('Passed')).not.toBeInTheDocument();
  });
});

describe('Requirement catalog', () => {
  it('counts references by object and separates child and safety links', () => {
    const pick = vi.fn();
    const rows = [
      row('requirements', 'req:goal'),
      row('requirements', 'req:child', { parent_ref: 'req:goal' }),
      row('functional_chains', 'chain:one', { req_refs: ['req:goal', 'req:goal'] }),
      row('logical_components', 'comp:one', { req_refs: ['req:goal'] }),
      row('functions', 'func:one', { safety_goal_ref: 'req:goal' }),
    ];
    render(<Catalog rows={rows} view="Requirements" selected="req:goal" scope="" enter={vi.fn()} pick={pick} />);
    expect(screen.getByText('2 linked · 1 child · 1 safety')).toBeVisible();
    const details = screen.getByRole('region', { name: 'Requirement relationships' });
    expect(within(details).getByText('Direct references (2)')).toBeVisible();
    expect(within(details).getByText('Child requirements (1)')).toBeVisible();
    expect(within(details).getByText('Safety goal references (1)')).toBeVisible();
    expect(within(details).getByText(/design\/functional_chains.yaml/)).toBeVisible();
    fireEvent.click(within(details).getByRole('button', {name: /chain:one/}));
    expect(pick).toHaveBeenCalledWith('chain:one');
  });
});
