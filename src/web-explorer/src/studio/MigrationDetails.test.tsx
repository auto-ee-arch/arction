import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MigrationDetails } from './MigrationDetails';

const clean = {
  from_version: '1.2',
  to_version: '1.2',
  changed_files: [],
  archive_groups: [],
  replacements: [],
  warnings: [],
  blockers: [],
};

describe('MigrationDetails', () => {
  it('groups repairs by field and reveals the original source and proposed allocation', () => {
    const file = 'topology/controllers.yaml';
    const deployment = 'deployment/sensors.yaml';
    render(<MigrationDetails plan={{
      ...clean,
      changed_files: [file, deployment],
      archive_groups: [{
        field: 'ecus.connectors',
        items: [
          { file, line: 12, path: 'ecus.0.connectors', id: 'ecu:front', detail: 'conn:x (p1)' },
          { file, line: 26, path: 'ecus.1.connectors', id: 'ecu:rear', detail: 'conn:y (p2)' },
        ],
      }],
      replacements: [{
        kind: 'io_allocation', file: deployment, id: 'alloc:temp', from_id: 'pinout:temp',
        port_ref: 'comp:temp.in.adc', ecu_ref: 'ecu:front', channel: 'p1', channel_type: 'AI',
      }],
      warnings: ['Check the pin direction.'],
    }} />);
    expect(screen.getByText(/Keep Schema 1.2/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('ECU connectors and pins · 2'));
    expect(screen.getByText(file + ':12 · ecus.0.connectors')).toBeVisible();
    expect(screen.getByText(/conn:y/)).toBeVisible();
    fireEvent.click(screen.getByText(/Proposed model updates/));
    expect(screen.getByText(/pinout:temp → alloc:temp/)).toBeVisible();
    fireEvent.click(screen.getByText(/Pin assignments without/));
    expect(screen.getByText(/Check the pin direction/)).toBeVisible();
  });

  it('distinguishes an upgrade from a repair and shows remaining schema errors', () => {
    render(<MigrationDetails plan={{
      ...clean,
      from_version: '1.1',
      changed_files: ['arction.yaml'],
      blockers: ['Invalid network speed'],
      replacements: [{
        kind: 'modeling_stage', id: 'bus:front', file: 'topology/bus.yaml', value: 'physical',
      }],
    }} />);
    expect(screen.getByText(/Upgrade from schema 1.1 to 1.2/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid network speed');
    expect(screen.getByText(/Set modeling stage to physical/)).toBeInTheDocument();
  });

  it('explains why a clean 1.2 project has no changes', () => {
    render(<MigrationDetails plan={clean} />);
    expect(screen.getByText(/No files will change/)).toBeInTheDocument();
    expect(screen.queryByText(/Files to update/)).not.toBeInTheDocument();
  });
});
