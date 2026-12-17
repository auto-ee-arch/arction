import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ArchitectureOverview, type CoverageEntry } from './ArchitectureOverview';
import { NetworkAnalysis } from './NetworkAnalysis';
import { NetworkStageEditor } from './NetworkStageEditor';
import { domains, ethernet } from './networkViews';
import type { Row, State } from './model';

function network(id: string, name: string, stage?: string): Row {
  return {
    kind: 'networks', id, file: 'topology/controllers.yaml',
    data: {
      id, name, bus_type: ethernet, nodes: ['ecu:a', 'ecu:b'], vlan_id: 20,
      variants: ['all'], wake_capable: true, security_zone: 'vehicle',
      ...(stage && { modeling_stage: stage }),
    },
  };
}

const backbone = network('bus:a', 'Control A');
const optional = network('bus:b', 'Control B', 'logical');
optional.data.variants = ['insight'];
const physical = network('bus:c', 'Experience', 'physical');
const project: State = {
  version: 3, root: 'Vehicle', dirty: [], files: [], layers: {}, schemas: {},
  issues: [], undo: false, redo: false,
  active: { core: ['bus:a', 'bus:c'], insight: ['bus:a', 'bus:b', 'bus:c'] },
  rows: [
    { kind: 'project', id: '@project', file: 'arction.yaml', data: { schema_version: '1.2' } },
    backbone, optional, physical, network('@draft:source', 'Duplicate'),
    { kind: 'networks', id: 'bus:can', file: 'topology/can.yaml', data: { bus_type: 'CAN_FD' } },
  ],
};

describe('Changing Ethernet modeling stages', () => {
  it('previews each change with its source and variants, then applies complete rows once', () => {
    const apply = vi.fn();
    const original = JSON.stringify(project);
    render(<NetworkStageEditor project={project} blocked={false} cancel={vi.fn()} apply={apply} />);
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getByRole('checkbox', { name: 'Experience' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.queryByRole('checkbox')).toBeNull();
    const shared = screen.getByRole('row', { name: /Control A/ });
    expect(shared).toHaveTextContent('bus:a · topology/controllers.yaml');
    expect(shared).toHaveTextContent('Logical (implicit) → Physical');
    expect(shared).toHaveTextContent('core, insight');
    const limited = screen.getByRole('row', { name: /Control B/ });
    expect(limited).toHaveTextContent('Logical → Physical');
    expect(within(limited).getByRole('cell', { name: 'insight' })).toBeVisible();
    expect(screen.queryByText('Experience')).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith([backbone, optional].map((row) => ({
      ...row, data: { ...row.data, modeling_stage: 'physical' },
    })));
    expect(JSON.stringify(project)).toEqual(original);
  });

  it('preserves partial selections on Back and leaves the source untouched on Cancel', () => {
    const apply = vi.fn();
    const cancel = vi.fn();
    render(<NetworkStageEditor project={project} blocked={false} cancel={cancel} apply={apply} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Control A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.queryByText('Control A')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('checkbox', { name: 'Control B' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Control A' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it('previews a return to logical and prevents applying stale or conflicted changes', () => {
    const props = { project, cancel: vi.fn(), apply: vi.fn(), blocked: false };
    const { rerender } = render(<NetworkStageEditor {...props} />);
    fireEvent.change(screen.getByLabelText('Target stage'), { target: { value: 'logical' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Experience' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('row', { name: /Experience/ })).toHaveTextContent('Physical → Logical');
    rerender(<NetworkStageEditor {...props} blocked />);
    expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled();
    rerender(<NetworkStageEditor {...props} project={{ ...project, version: 4 }} />);
    expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('project changed');
    expect(props.apply).not.toHaveBeenCalled();
  });
});

describe('Network assessment in Studio', () => {
  it('distinguishes unique unassessed networks from per-variant blockers and rule errors', () => {
    const coverage: CoverageEntry[] = ['core', 'insight'].flatMap((variant) =>
      ['bus:a', 'bus:b', 'bus:c'].map((id) => ({
        key: 'physical_network', scope: id, refs: [id], variant, status: 'not_assessed' as const,
        detail: 'Logical stage',
      })),
    );
    const blockers = coverage.map((row) => ({
      code: 'RELEASE-PHYSICAL-NETWORK', severity: 'ERROR', id: row.scope, variant: row.variant,
      message: row.detail, field: 'modeling_stage',
    }));
    const edit = vi.fn();
    const focus = vi.fn();
    render(<ArchitectureOverview rows={project.rows} onEditStages={edit} onIssue={focus}
      errorCount={0}
      coverage={coverage} release_blockers={blockers} />);
    const summary = within(screen.getByLabelText('Validation summary'));
    expect(summary.getByText('Rule errors').parentElement).toHaveTextContent('0');
    expect(summary.getByText('Unassessed networks').parentElement).toHaveTextContent('3');
    expect(summary.getByText('6 blockers')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit network stages' }));
    expect(edit).toHaveBeenCalledOnce();
    const list = within(screen.getByRole('list', { name: 'Release blockers' }));
    expect(list.getAllByRole('button')).toHaveLength(3);
    fireEvent.click(list.getByRole('button', { name: /core, insight .*bus:a/ }));
    expect(focus).toHaveBeenCalledWith(blockers[0]);
  });

  it('shows the analysis variant and offers stage editing only with a source editor', () => {
    const edit = vi.fn();
    const props = { variant: 'insight', report: {}, onTopology: vi.fn() };
    const { rerender } = render(<NetworkAnalysis {...props} />);
    expect(screen.queryByRole('button', { name: 'Edit network stages' })).toBeNull();
    rerender(<NetworkAnalysis {...props} onEditStages={edit} />);
    expect(screen.getByText('Variant · insight')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit network stages' }));
    expect(edit).toHaveBeenCalledOnce();
  });

  it('requires explicit physical assessment on 1.2 and retains legacy inference', () => {
    const rows: Row[] = [
      ...['ecu:a', 'ecu:b'].map((id) => ({
        kind: 'ecus', id, file: 't.yaml', data: { ethernet_ports: [{ name: 'p' }] },
      })),
      { kind: 'ethernet_links', id: 'link:1', file: 't.yaml', data: {
        a: { ecu_ref: 'ecu:a', port: 'p' }, b: { ecu_ref: 'ecu:b', port: 'p' },
      } },
      backbone, optional, physical,
    ];
    expect(domains(rows, true).get('bus:a')?.mapped).toBe(false);
    expect(domains(rows, true).get('bus:c')?.mapped).toBe(true);
    expect(domains(rows, false).get('bus:a')?.mapped).toBe(true);
    expect(domains(rows, false).get('bus:b')?.mapped).toBe(false);
  });
});
