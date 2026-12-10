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
    expect(screen.getByText(/sm:vehicle\.power_mode/i)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /AutoHeadlightControlSequence/i })).toBeInTheDocument();
    expect(screen.getByText('fc:lighting.auto_headlight')).toBeInTheDocument();
    expect(screen.getAllByText('PASS').length).toBeGreaterThanOrEqual(2);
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
