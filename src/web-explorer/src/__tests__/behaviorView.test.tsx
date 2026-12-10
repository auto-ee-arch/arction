import fs from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BehaviorView } from '../components/BehaviorView';
import { normalizeGraphPayload } from '../lib/dataLoader';
import type { GraphPayload } from '../types/graph';

const fixturePath = path.resolve(
  __dirname,
  './fixtures/auto_headlight_poc/main/flagship_ev.json',
);
const flagshipPayload = normalizeGraphPayload(
  JSON.parse(fs.readFileSync(fixturePath, 'utf-8')) as GraphPayload,
);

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
    expect(screen.getAllByText(/sm:vehicle\.power_mode/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('img', { name: /AutoHeadlightControlSequence/i })).toBeInTheDocument();
    expect(screen.getAllByText('fc:lighting.auto_headlight').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('PASS').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/CAN RTA Bus Schedulability/i)).toBeInTheDocument();
    expect(screen.getByText(/Timing Constraints/i)).toBeInTheDocument();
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
  });
});
