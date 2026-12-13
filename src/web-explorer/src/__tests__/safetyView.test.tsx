import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SafetyView } from '../components/SafetyView';
import { normalizeGraphPayload } from '../lib/dataLoader';
import type { GraphPayload } from '../types/graph';

const fixturePath = path.resolve(
  __dirname,
  './fixtures/auto_headlight_poc/main/flagship_ev.json',
);
const flagshipPayload = normalizeGraphPayload(
  JSON.parse(fs.readFileSync(fixturePath, 'utf-8')) as GraphPayload,
);

describe('SafetyView (Phase 3)', () => {
  it('renders paginated FMEA rows, LOST vs DEGRADED badges, fault tree, and impact highlight', () => {
    const onHighlight = vi.fn();
    render(
      <SafetyView
        snapshotId="auto_headlight_poc:main:flagship_ev"
        payload={flagshipPayload}
        onHighlightImpact={onHighlight}
      />,
    );

    expect(screen.getByText(/Failure Modes & Effects Analysis/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Minimal Cut Sets/i).length).toBeGreaterThanOrEqual(1);

    // Filter to efuse_01 (DEGRADED via pwr:pdc_backup redundancy)
    const search = screen.getByLabelText('Filter FMEA');
    fireEvent.change(search, { target: { value: 'efuse_01' } });
    expect(screen.getByText('pwr:pdc_main.efuse_01')).toBeInTheDocument();
    expect(screen.getAllByText(/DEGRADED/i).length).toBeGreaterThanOrEqual(1);

    // Filter to efuse_04 (LOST on auto_headlight) and trigger Highlight button
    fireEvent.change(search, { target: { value: 'efuse_04' } });
    expect(screen.getByText('pwr:pdc_main.efuse_04')).toBeInTheDocument();
    const highlightBtn = screen.getAllByRole('button', { name: /Highlight/i })[0]!;
    fireEvent.click(highlightBtn);
    expect(onHighlight).toHaveBeenCalledWith('pwr:pdc_main.efuse_04');
  });

  it('auto-selects matching failure_mode_id when selectedEntityId is passed', () => {
    const onHighlight = vi.fn();
    const targetFm = flagshipPayload.viewpoints.safety!.fmea[1]!;
    render(
      <SafetyView
        snapshotId="auto_headlight_poc:main:flagship_ev"
        payload={flagshipPayload}
        selectedEntityId={targetFm.failure_mode_id}
        onHighlightImpact={onHighlight}
      />,
    );
    expect(screen.getByText(targetFm.failure_mode_id)).toBeInTheDocument();
  });
});
