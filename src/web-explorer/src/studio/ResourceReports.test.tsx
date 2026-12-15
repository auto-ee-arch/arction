import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ResourceReports } from './ResourceReports';
import type { ArchitectureResourceReport } from './ResourceReports';

it('allows a compatible variant-scoped batch but prevents a channel capacity conflict', async () => {
  const ports = ['comp:sensor.in.first', 'comp:sensor.in.second'];
  const report: ArchitectureResourceReport = {
    power: { status: 'not_applicable', findings: [], modes: {} },
    hardware_io: {
      status: 'not_assessed',
      findings: [],
      unallocated_ports: ports,
      channels: [{
        ecu_ref: 'ecu:front', name: 'analog1', channel_type: 'AI', used: 0, capacity: 1,
      }],
      recommendations: ports.map(port_ref => ({
        port_ref,
        channel_type: 'AI',
        candidates: [{ ecu_ref: 'ecu:front', channel: 'analog1' }],
      })),
    },
  };
  const apply = vi.fn().mockResolvedValue(undefined);
  const user = userEvent.setup();
  render(<ResourceReports report={report} variant="sport" onApply={apply}
    existingIds={['alloc:hw_comp_sensor_in_first']} />);
  const button = screen.getByRole('button', { name: 'Apply selected allocations' });
  expect(button).toBeDisabled();
  await user.selectOptions(screen.getByLabelText(`Channel for ${ports[0]}`), 'ecu:front/analog1');
  await user.selectOptions(screen.getByLabelText(`Channel for ${ports[1]}`), 'ecu:front/analog1');
  expect(screen.getByRole('alert')).toHaveTextContent('exceed available capacity');
  expect(button).toBeDisabled();
  await user.selectOptions(screen.getByLabelText(`Channel for ${ports[1]}`), '');
  await user.click(button);
  expect(apply).toHaveBeenCalledWith([expect.objectContaining({
    kind: 'io_allocations',
    create: true,
    data: expect.objectContaining({
      id: 'alloc:hw_comp_sensor_in_first_2',
      variants: ['sport'],
      port_ref: ports[0],
    }),
  })]);
});
