import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BehaviorView } from '../components/BehaviorView';
import { normalizeGraphPayload } from '../lib/dataLoader';
import type { ChainLatencyInfo, GraphPayload } from '../types/graph';

const fixturePath = path.resolve(
  __dirname,
  './fixtures/auto_headlight_poc/main/flagship_ev.json',
);
const flagshipPayload = normalizeGraphPayload(
  JSON.parse(fs.readFileSync(fixturePath, 'utf-8')) as GraphPayload,
);

function timingSnapshot(chains: Partial<ChainLatencyInfo>[]): GraphPayload {
  const behavior = flagshipPayload.viewpoints.behavior!;
  const example = behavior.timing.chains[0]!;
  return {
    ...flagshipPayload,
    viewpoints: {
      ...flagshipPayload.viewpoints,
      behavior: {
        ...behavior,
        state_machines: [],
        sequences: [],
        timing: {
          ...behavior.timing,
          chains: chains.map((chain, index) => ({
            ...example,
            chain_id: `fc:sample_${index}`,
            budget_ms: 100,
            ...chain,
          })),
        },
      },
    },
  };
}

describe('BehaviorView (Phase 3)', () => {
  it('renders state machines, sequence interactions, and WCRT latency rows', () => {
    const onJump = vi.fn();
    render(
      <BehaviorView
        snapshotId="auto_headlight_poc:main:flagship_ev"
        payload={flagshipPayload}
        onJumpToEntity={onJump}
      />,
    );

    expect(screen.getByText(/State Machines/i)).toBeInTheDocument();
    const transitions = screen.getByRole('list', { name: 'State transitions' });
    expect(transitions).toHaveTextContent('sleep → standby');
    expect(transitions).toHaveTextContent('svc:lighting.set_rear_tail_state [wake_request == true] ≤ 150 ms');
    expect(transitions).toHaveTextContent('drive → standby');
    expect(screen.getAllByText(/sm:vehicle\.power_mode/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('img', { name: /AutoHeadlightControlSequence/i })).toBeInTheDocument();
    expect(screen.getAllByText('fc:lighting.auto_headlight').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('PASS').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/CAN RTA Bus Schedulability/i)).toBeInTheDocument();
    expect(screen.getByText(/Timing Constraints/i)).toBeInTheDocument();

    const summary = screen.getByRole('region', { name: 'Timing summary' });
    expect(summary).toHaveTextContent('0 of 2 over budget');
    expect(summary).toHaveTextContent('Minimum slack 14.308 ms');
    const target = screen.getByRole('heading', { name: /WCRT End-to-End/ });
    target.scrollIntoView = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: 'View WCRT' }));
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(target).toHaveFocus();
    expect(onJump).not.toHaveBeenCalled();
  });

  it('counts budget overruns independently of unbounded WCRT and frame failures', () => {
    const payload = timingSnapshot([
      { within_budget: false, wcrt_ms: 102.345, slack_ms: -2.345 },
      { within_budget: true, wcrt_ms: 100, slack_ms: 0 },
      { within_budget: false, wcrt_ms: null, slack_ms: null },
      { within_budget: false, wcrt_ms: 75, slack_ms: 25, unschedulable_frames: ['frm:late'] },
    ]);
    const { rerender } = render(
      <BehaviorView snapshotId="a" payload={payload} onJumpToEntity={vi.fn()} />,
    );
    const summary = screen.getByRole('region', { name: 'Timing summary' });
    expect(summary).toHaveTextContent('1 of 4 over budget');
    expect(summary).toHaveTextContent('Minimum slack -2.345 ms');
    expect(summary).toHaveTextContent('1 unbounded');
    expect(summary).toHaveTextContent('1 with unschedulable frames');
    expect(screen.getByText('-2.345ms')).toBeInTheDocument();
    rerender(
      <BehaviorView
        snapshotId="b"
        payload={timingSnapshot([{ wcrt_ms: 85.132, slack_ms: undefined }])}
        onJumpToEntity={vi.fn()}
      />,
    );
    expect(summary).toHaveTextContent('0 of 1 over budget');
    expect(summary).toHaveTextContent('Minimum slack 14.868 ms');
    expect(summary).not.toHaveTextContent('unbounded');
  });

  it('does not present a numeric margin for unbounded or incomplete results', () => {
    const payload = timingSnapshot([
      { within_budget: false, wcrt_ms: null, slack_ms: null },
      { wcrt_ms: undefined, slack_ms: undefined },
    ]);
    render(<BehaviorView snapshotId="no-margin" payload={payload} onJumpToEntity={vi.fn()} />);
    const summary = screen.getByRole('region', { name: 'Timing summary' });
    expect(summary).toHaveTextContent('Minimum slack unavailable');
    expect(summary).toHaveTextContent('1 unbounded');
    expect(summary).toHaveTextContent('1 incomplete');
    expect(screen.queryByText(/NaN|undefinedms/)).not.toBeInTheDocument();
  });

  it('draws a loop path for self-messages in sequence diagrams', () => {
    const onJump = vi.fn();
    const selfMsgPayload: GraphPayload = {
      ...flagshipPayload,
      viewpoints: {
        ...flagshipPayload.viewpoints,
        behavior: {
          ...flagshipPayload.viewpoints.behavior!,
          sequences: [
            {
              id: 'seq:self_test',
              name: 'SelfLoopSeq',
              asil: 'ASIL_B',
              chain_ref: null,
              in_state: null,
              req_refs: [],
              participants: [{ id: 'comp:ctrl.a', name: 'ControllerA' }],
              messages: [
                {
                  index: 0,
                  from_comp: 'comp:ctrl.a',
                  from_port: 'comp:ctrl.a.out.tick',
                  to_comp: 'comp:ctrl.a',
                  to_port: 'comp:ctrl.a.in.tick',
                  interface: 'sig:body.tick',
                  kind: 'async',
                  label: 'self_tick',
                },
              ],
            },
          ],
        },
      },
    };
    const { container } = render(
      <BehaviorView
        snapshotId="test:self"
        payload={selfMsgPayload}
        onJumpToEntity={onJump}
      />,
    );
    const svg = container.querySelector('svg[aria-label="Sequence diagram for SelfLoopSeq"]');
    expect(svg).not.toBeNull();
    // Self-message renders a <path> loop instead of a zero-length <line>
    const paths = svg!.querySelectorAll('g > path');
    expect(paths.length).toBeGreaterThanOrEqual(1);
  });

  it('handles legacy v2.0 snapshots missing behavior/safety viewpoints via normalizeGraphPayload', () => {
    const legacy = {
      ...flagshipPayload,
      meta: { ...flagshipPayload.meta, schema_version: '2.0' },
      viewpoints: {
        functional: flagshipPayload.viewpoints.functional,
        network: flagshipPayload.viewpoints.network,
        physical: flagshipPayload.viewpoints.physical,
        power: flagshipPayload.viewpoints.power,
      },
    } as GraphPayload;

    const normalized = normalizeGraphPayload(legacy);
    expect(normalized.viewpoints.behavior?.state_machines).toEqual([]);
    expect(normalized.viewpoints.safety?.fmea).toEqual([]);
    render(<BehaviorView snapshotId="legacy" payload={normalized} onJumpToEntity={vi.fn()} />);
    expect(screen.getByText(/No chain timing results/)).toBeInTheDocument();
    expect(screen.queryByText(/over budget/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View WCRT' })).not.toBeInTheDocument();
  });
});
