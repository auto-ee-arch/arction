import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { State } from '../studio/model';
import type { GraphPayload } from '../types/graph';
import type { SafetyEvidencePayload } from '../types/safety14';
import { SafetyView } from './SafetyView';

beforeAll(() => {
  // jsdom does not implement the modal dialog top layer.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const evidence = {
  enabled: true, version: '1.0', matrix_versions: ['matrix-v1'], truncated: {},
  summary: {
    hazardous_events: 1, safety_goals: 1, stale_approvals: 0,
    event_approval: { pending_review: 1, approved: 0, invalidated: 0, draft: 0 },
    mechanisms: 1, mechanism_status: { planned: 1, verified: 0, implemented: 0 }, mechanisms_verification_blocked: 0,
  },
  items: [], scenarios: [{ id: 'scen:urban', name: 'Urban', environment: 'City' }],
  hazards: [], fsrs: [], tsrs: [], asil: { assignments: [], decompositions: [], gaps: [] },
  hazardous_events: [{
    id: 'he:brake', scenario_ref: 'scen:urban', severity: 'S2', exposure: 'E4', controllability: 'C3',
    approval_status: 'pending_review', original_text: 'Draft braking event', suggested_asil: 'ASIL_C',
    missing_ratings: [], matrix_version: 'matrix-v1',
  }],
  safety_goals: [{
    id: 'sg:brake', code: 'SG01', title: 'Prevent unwanted braking', asil: 'ASIL_D',
    hazardous_event_refs: ['he:brake'], req_refs: ['req:brake'], fsr_refs: [], approval_status: 'pending_review',
  }],
  evidences: [{ id: 'evid:valid', title: 'HIL artifact', effective_validity: 'valid' },
    { id: 'evid:expired', title: 'Old artifact', effective_validity: 'expired' }],
  mechanisms: [{
    id: 'smech:brake', code: 'SM01', name: 'Watchdog', evidence_state: 'missing', status: 'planned',
    protected_element_refs: [], failure_mode_ids: ['fm:01', 'fm:02'], evidence_refs: [],
  }],
} as unknown as SafetyEvidencePayload;

const project = {
  version: 3, rows: [
    { kind: 'project', data: { schema_version: '1.4' }, id: '@project' },
    { kind: 'operational_scenarios', id: 'scen:urban', data: { id: 'scen:urban', name: 'Urban', variants: ['all'] } },
  ],
  layers: { operational_scenarios: 'safety' },
  schemas: { safety: { properties: {
    operational_scenarios: { items: { type: 'object', properties: { name: { type: 'string' } } } },
  } } },
} as unknown as State;

function setup(mode: 'web' | 'studio' | 'preview' = 'studio', extra = {}) {
  const request = vi.fn().mockResolvedValue({ state: { version: 4 }, applied: true });
  const onApplied = vi.fn();
  const payload = { viewpoints: {}, safety_evidence: evidence, ...extra } as GraphPayload;
  render(<SafetyView payload={payload} snapshotId="base" onHighlightImpact={vi.fn()}
    studio={mode === 'web' ? undefined : { request, project, readOnly: mode === 'preview', variant: 'base', onApplied }} />);
  return { request, onApplied };
}

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function enter(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const preview = { changes: [{ id: 'he:brake' }], diff: '+ proposed change' };

describe('Safety evidence workflows', () => {
  it.each(['web', 'preview'] as const)('renders read-only evidence and hides mutations in %s', mode => {
    setup(mode);
    click('HARA & Goals');
    click('he:brake');
    expect(screen.getByText('Draft braking event')).toBeVisible();
    expect(screen.queryByText('Approve event')).toBeNull();
    expect(screen.queryByText('Migrate HARA drafts')).toBeNull();
    click('ASIL Propagation');
    expect(screen.getByText('ASIL assignments')).toBeVisible();
    click('Safety Mechanisms');
    click('SM01');
    expect(screen.getByText('fm:02')).toBeVisible();
    expect(screen.queryByText('Import mechanisms')).toBeNull();
    click('Overview & SPF');
    expect(screen.getByLabelText('Safety SPF summary cards')).toBeVisible();
  });

  it('keeps older snapshots on the original safety overview', () => {
    setup('studio', { safety_evidence: { enabled: false } });
    expect(screen.queryByText('HARA & Goals')).toBeNull();
    expect(screen.getByLabelText('Safety SPF summary cards')).toBeVisible();
  });

  it('previews HARA migration, supports cancellation and applies only after confirmation', async () => {
    const { request, onApplied } = setup();
    const migration = { ...preview, drafts_found: 14, codes: ['SG01', 'SG14'] };
    request.mockResolvedValueOnce(migration).mockResolvedValueOnce(migration);
    click('HARA & Goals');
    click('Migrate HARA drafts');
    expect(await screen.findByText('14 · SG01, SG14')).toBeVisible();
    click('Cancel');
    expect(request).toHaveBeenCalledTimes(1);
    expect(onApplied).not.toHaveBeenCalled();
    click('Migrate HARA drafts');
    fireEvent.click(await screen.findByText('Apply changes'));
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith(
      expect.objectContaining({ version: 4, layers: project.layers }), expect.any(String),
    ));
    expect(request).toHaveBeenLastCalledWith('safety.migrateHaraDrafts', { variant: 'base', confirmed: true });
  });

  it('requires an approver and a deviation rationale before approving an event', async () => {
    const { request, onApplied } = setup();
    click('HARA & Goals');
    click('he:brake');
    enter('Approver', 'Reviewer');
    enter('Approved ASIL', 'ASIL_D');
    expect(screen.getByText('Approve event')).toBeDisabled();
    enter('Rationale', 'Conservative assumption');
    click('Approve event');
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('safety.approveHazardousEvent', {
      variant: 'base', id: 'he:brake', approver: 'Reviewer', approved_asil: 'ASIL_D', rationale: 'Conservative assumption',
    });
  });

  it('previews invalidation of reviewed events while preserving the complete source object', async () => {
    const { request } = setup();
    request.mockResolvedValueOnce({ ...preview, invalidated: [{ id: 'he:brake', reason: 'Scenario changed' }] });
    click('HARA & Goals');
    click('scen:urban');
    click('Edit Operational scenario');
    enter('Name', 'Highway');
    click('Preview source change');
    expect(await screen.findByText(/Invalidates he:brake/)).toBeVisible();
    expect(request).toHaveBeenCalledWith('safety.editHaraSourcePreview', {
      id: 'scen:urban', variant: 'base', data: { id: 'scen:urban', name: 'Highway', variants: ['all'] },
    });
  });

  it('keeps reasons and locked objects visible and applies only selected changes', async () => {
    const { request, onApplied } = setup();
    request.mockResolvedValueOnce({
      target: { id: 'sg:brake', proposed_asil: 'ASIL_D' }, warnings: [], capability_gaps: [{ message: 'ECU gap', path: ['ecu:esc'] }],
      decompositions: [{ id: 'adec:brake', messages: ['Independence missing'] }],
      changes: ['sg:brake', 'comp:esc'].map(id => ({ entity_id: id, change_id: id, field: 'asil', to: 'ASIL_D' })),
      impacted: [{ entity_id: 'sig:locked', manual_lock: true, reasons: ['Downstream'], paths: [['fc:brake']],
        notes: [], shared_with: [] }],
    }).mockResolvedValueOnce(preview);
    click('ASIL Propagation');
    enter('Target', 'sg:brake');
    click('Analyze impact');
    expect(await screen.findByText(/Independence missing/)).toBeVisible();
    expect(screen.getByText('Manual lock')).toBeVisible();
    expect(screen.getByText(/ECU gap/)).toBeVisible();
    fireEvent.click(screen.getByLabelText('sg:brake'));
    click('Preview selected (1)');
    fireEvent.click(await screen.findByText('Apply changes'));
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(request).toHaveBeenLastCalledWith('safety.applyAsilPropagation', {
      target_id: 'sg:brake', proposed_asil: 'ASIL_D', accepted_changes: ['sg:brake'], variant: 'base',
    });
  });

  it('rejects expired evidence for verification and attaches a valid record', async () => {
    const { request, onApplied } = setup();
    click('Safety Mechanisms');
    click('SM01');
    enter('Mechanism status', 'verified');
    fireEvent.click(screen.getByLabelText(/Old artifact/));
    expect(screen.getByText('Update status and evidence')).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/HIL artifact/));
    click('Update status and evidence');
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('safety.setMechanismStatus', {
      id: 'smech:brake', status: 'verified', evidence_refs: ['evid:expired', 'evid:valid'], variant: 'base',
    });
  });

  it('reports the mechanism import ratio and previews a selected catalog copy', async () => {
    const { request } = setup();
    request.mockResolvedValueOnce({
      ...preview, report: { ratio: '76/76', imported_codes: ['SM01'], missing_codes: [] },
    }).mockResolvedValueOnce({ templates: [{ template_id: 'arction.test', version: '1.0', name: 'Test template' }] })
      .mockResolvedValueOnce(preview);
    click('Safety Mechanisms');
    fireEvent.click(screen.getByText('Import mechanisms'));
    click('Preview import');
    expect(await screen.findByText("76/76 · 1 new")).toBeVisible();
    click('Cancel');
    fireEvent.click(screen.getByText('Mechanism templates'));
    click('Browse built-in catalog');
    fireEvent.click(await screen.findByText('Preview instance'));
    expect(await screen.findByText('Apply changes')).toBeVisible();
    expect(request).toHaveBeenLastCalledWith('safety.instantiateMechanismPreview',
      expect.objectContaining({ template_id: 'arction.test', template_version: '1.0' }));
  });
});
