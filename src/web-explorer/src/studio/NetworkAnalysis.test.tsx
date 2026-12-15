import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NetworkAnalysis } from './NetworkAnalysis';

describe('Ethernet network analysis', () => {
  it('distinguishes logical networks from cable failures and locates objects', () => {
    const navigate = vi.fn();
    render(<NetworkAnalysis onTopology={navigate} report={{
      'bus:logical': {
        network_id: 'bus:logical', assessed: false, scenarios: [],
        loop_links: [], configuration_errors: [],
      },
      'bus:active': {
        network_id: 'bus:active', assessed: true,
        loop_links: [], configuration_errors: [],
        scenarios: [
          { failed_link: null, disconnected_members: [], activated_standby_links: [] },
          { failed_link: 'link:front', disconnected_members: ['ecu:front'],
            activated_standby_links: [] },
        ],
      },
    }} />);
    expect(screen.getByText('Not assessed in the logical stage.')).toBeInTheDocument();
    expect(screen.getByText('All modeled members reachable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'link:front unavailable' }));
    expect(navigate).toHaveBeenCalledWith('link:front');
  });
});
