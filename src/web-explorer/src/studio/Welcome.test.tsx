import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Welcome } from './Welcome';

function setup() {
  const open = vi.fn();
  const request = vi.fn(async (method: string) =>
    method === 'project.recent' ? ['C:\\Projects\\Lighting'] : 'C:\\Projects',
  );
  vi.stubGlobal('studio', { request });
  render(<Welcome logo="Studio" open={open} busy={false} error="" />);
  return { open, user: userEvent.setup() };
}
afterEach(() => vi.unstubAllGlobals());

it('opens project folders, manifests, and recent designs', async () => {
  const { open, user } = setup();
  await user.click(await screen.findByText('Lighting'));
  await user.click(screen.getByText('Open project folder'));
  await user.click(screen.getByText('Select arction.yaml'));
  expect(open.mock.calls).toEqual([[0], [true], [false]]);
});

it('previews an empty design and creates only after confirmation', async () => {
  const { open, user } = setup();
  await user.click(screen.getByText('New Architecture'));
  expect(screen.getByText('Next')).toBeDisabled();
  await user.type(screen.getByLabelText('Project name'), 'Demo');
  await user.click(screen.getByLabelText('Choose location'));
  await user.click(screen.getByText('Next'));
  await user.click(screen.getByLabelText('Single feature'));
  await user.click(screen.getByText('Next'));
  await user.click(screen.getByText('Next'));
  expect(screen.getByText('No ECUs or networks')).toBeVisible();
  expect(screen.getByText('C:\\Projects\\Demo')).toBeVisible();
  expect(open).not.toHaveBeenCalled();
  await user.click(screen.getByText('Create'));
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      parent: 'C:\\Projects',
      name: 'Demo',
      scope: 'feature',
      architecture: null,
      variants: ['Default'],
    }),
  );
});

it('configures a custom scope, controllers, and multiple variants', async () => {
  const { open, user } = setup();
  await user.click(screen.getByText('New Architecture'));
  await user.type(screen.getByLabelText('Project name'), '../demo');
  await user.click(screen.getByLabelText('Choose location'));
  expect(screen.getByText('Next')).toBeDisabled();
  await user.clear(screen.getByLabelText('Project name'));
  await user.type(screen.getByLabelText('Project name'), 'Vehicle');
  await user.click(screen.getByText('Next'));
  await user.click(screen.getByLabelText('Custom scope'));
  await user.type(screen.getByLabelText('Scope name'), 'Pilot');
  await user.click(screen.getByText('Next'));
  const trims = screen.getByLabelText('Vehicle variants');
  await user.type(trims, ', Default');
  expect(screen.getByText('Next')).toBeDisabled();
  await user.clear(trims);
  await user.type(trims, 'Base, Sport');
  await user.selectOptions(screen.getByLabelText('Architecture'), 'zonal');
  await user.click(screen.getByText('Next'));
  expect(screen.getByText('Zonal · 5 ECUs · CAN FD')).toBeVisible();
  await user.click(screen.getByText('Create'));
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: 'Pilot',
      architecture: 'zonal',
      central: 1,
      zones: 4,
      variants: ['Base', 'Sport'],
    }),
  );
});

it('reviews the mixed physical design and sends the selected configuration', async () => {
  const { open, user } = setup();
  await user.click(screen.getByText('New Architecture'));
  await user.type(screen.getByLabelText('Project name'), 'Vehicle');
  await user.click(screen.getByLabelText('Choose location'));
  await user.click(screen.getByText('Next'));
  await user.click(screen.getByText('Next'));
  await user.selectOptions(screen.getByLabelText('Architecture'), 'zonal');
  await user.selectOptions(screen.getByLabelText('Network'), 'AUTOMOTIVE_ETHERNET');
  await user.selectOptions(screen.getByLabelText('Ethernet layout'), 'direct');
  expect(screen.getByText('Next')).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Ethernet layout'), 'cascade');
  await user.selectOptions(screen.getByLabelText('Link speed (Mbit/s)'), '1000');
  await user.type(screen.getByLabelText('Switch ports'), '6');
  await user.type(screen.getByLabelText('VLAN'), '2');
  await user.type(screen.getByLabelText('Local LIN'), '1');
  await user.type(screen.getByLabelText('Local CAN FD'), '2');
  await user.click(screen.getByText('Next'));
  expect(screen.getByText(/Zonal · 17 ECUs/)).toBeVisible();
  expect(screen.getByText(/Cascade · 3 embedded switches/)).toBeVisible();
  await user.click(screen.getByText('Create'));
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      ethernet_layout: 'cascade',
      switch_ports: 6,
      vlan: 12,
      speed_mbps: 1000,
      local_buses: ['CAN_FD', 'CAN_FD', 'LIN'],
    }),
  );
});
