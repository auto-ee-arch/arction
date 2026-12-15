import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Wizard } from './Wizard';
import type { State } from './model';

afterEach(() => vi.unstubAllGlobals());

it('adds physical links, embedded switches and networks in the same topology edit', async () => {
  const apply = vi.fn();
  const user = userEvent.setup();
  const request = vi.fn().mockResolvedValue({
    ecus: [{ id: 'ecu:hub', name: 'Hub', ethernet_switches: [{ name: 'sw1' }] }],
    networks: [{ id: 'bus:vlan', name: 'VLAN' }],
    ethernet_links: [{ id: 'link:front', name: 'Hub to front' }],
  });
  vi.stubGlobal('studio', { request });
  const project = {
    rows: [],
    version: 3,
    layers: { ecus: 'topology', networks: 'topology', ethernet_links: 'topology' },
  } as unknown as State;
  render(
    <Wizard project={project} launch={{ stage: 'Topology' }} cancel={vi.fn()} apply={apply} />,
  );
  await user.selectOptions(screen.getByLabelText('Backbone network'), 'AUTOMOTIVE_ETHERNET');
  await user.type(screen.getByLabelText('Local CAN'), '1');
  await user.click(screen.getByText('Preview'));
  expect(request).toHaveBeenCalledWith(
    'topology.preview',
    expect.objectContaining({
      version: 3,
      network: 'AUTOMOTIVE_ETHERNET',
      ethernet_layout: 'star',
      zones: 2,
      central: 1,
      switch_ports: null,
      local_buses: ['CAN'],
    }),
  );
  expect(screen.getByText(/Review 3 changes/)).toBeVisible();
  await user.click(screen.getByText('Apply changes'));
  expect(apply).toHaveBeenCalledWith([
    expect.objectContaining({
      kind: 'ecus',
      data: expect.objectContaining({ ethernet_switches: [{ name: 'sw1' }] }),
    }),
    expect.objectContaining({ kind: 'networks' }),
    expect.objectContaining({ kind: 'ethernet_links', file: 'topology/ethernet_links.yaml' }),
  ]);
});
