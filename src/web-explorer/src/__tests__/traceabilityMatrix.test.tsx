import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TraceabilityMatrix } from '../components/TraceabilityMatrix';
import { normalizeGraphPayload } from '../lib/dataLoader';
import type { GraphPayload } from '../types/graph';

const fixturePath = path.resolve(
  __dirname,
  './fixtures/auto_headlight_poc/main/flagship_ev.json',
);
const flagshipPayload = normalizeGraphPayload(
  JSON.parse(fs.readFileSync(fixturePath, 'utf-8')) as GraphPayload,
);

describe('TraceabilityMatrix (Phase 3)', () => {
  it('renders ASPICE SYS.3 requirement -> element -> artifact -> FMEA rows with jump-to-entity', () => {
    const onClose = vi.fn();
    const onJump = vi.fn();
    render(
      <TraceabilityMatrix
        payload={flagshipPayload}
        onClose={onClose}
        onJumpToEntity={onJump}
      />,
    );

    expect(screen.getByText(/ASPICE SYS\.3 \/ ISO 26262 Traceability Matrix/i)).toBeInTheDocument();
    expect(screen.getByText('REQ-EXT-LIGHT-012')).toBeInTheDocument();
    expect(screen.getByText('REQ-SAF-LIGHT-001')).toBeInTheDocument();
    expect(screen.getByText(/Reqs 4\/4/i)).toBeInTheDocument();

    const search = screen.getByLabelText('Search requirements');
    fireEvent.change(search, { target: { value: 'REQ-EXT-LIGHT-012' } });
    expect(screen.getByText('REQ-EXT-LIGHT-012')).toBeInTheDocument();
    expect(screen.queryByText('REQ-COMFORT-LIGHT-003')).not.toBeInTheDocument();

    const jumpBtn = screen.getByRole('button', { name: 'fc:lighting.auto_headlight' });
    fireEvent.click(jumpBtn);
    expect(onJump).toHaveBeenCalledWith('fc:lighting.auto_headlight');
    expect(onClose).toHaveBeenCalled();
  });
});
