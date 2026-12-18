import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { State } from '../studio/model';
import type { GraphPayload } from '../types/graph';
import { SafetyView } from './SafetyView';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const group = {
  id: 'group:a', label: 'Brake intervention', subject_ref: 'fc:brake', kind: 'chain_redundancy', asil: 'ASIL_D',
  common_endpoints: ['ecu:esc'], single_points: [
    { failure_mode_id: 'fm:ecu:esc::loss', element_id: 'ecu:esc' },
    { failure_mode_id: 'fm:comp:receive::loss', element_id: 'comp:receive' },
  ],
  overall_status: 'pending_confirmation', pending_categories: ['software'], shared_categories: [], branches: [],
  categories: [{ category: 'power', status: 'shared', shared_refs: ['pwr:primary'], paths: [], reviews: [] }],
  decision_sources: [{ function_id: 'fn:adas', components: [], ecus: [], status: 'pending_confirmation', reason: 'Unmodeled upstream source' }],
};
const fault = {
  id: 'fsc:brake', name: 'Brake fault', targets: ['ecu:esc'], fault_type: 'combined',
  verdicts_by_source_kind: { bench_hil: { verdict: 'undetermined' } },
  runs: [{ id: 'frun:01', scenario_ref: 'fsc:brake', source_kind: 'bench_hil', verdict: 'undetermined', trace_artifact_ref: 'hil.csv' }],
};
const item = {
  failure_mode_id: 'fm:ecu:esc::loss', failure_mode: 'loss', element_id: 'ecu:esc', in_catalog: true,
  severity: 3, occurrence: null, detection: 5, rpn: null, rating_rationale: '', residual_risk: '',
  review_status: 'closed', effective_status: 'reopened', reopen_reasons: [{ message: 'Expired audit report' }],
  actions: [{ id: 'act:01', description: 'Repair', owner: 'Pat', status: 'open', evidence_refs: ['evid:old'], expired_evidence: ['evid:old'] }],
  history: [{ actor: 'Jade', action: 'action_added', at: '2026-01-01' }],
  affected_chains: [{ chain_id: 'fc:brake', chain_name: 'Braking' }, { chain_id: 'fc:park', chain_name: 'Parking' }],
};
const report = {
  item_count: 7, items_scope: 'authored', items: [item], status_counts: { reopened: 1 }, action_count: 1,
  reopened_count: 1, unrated_count: 7,
};
const payload = {
  viewpoints: {},
  safety_evidence: { enabled: true, evidences: [{ id: 'evid:old', title: 'Audit', effective_validity: 'expired' }] },
  safety_quant: {
    reference_date: '2026-12-01',
    dfa: { groups: [group], chains: [], status_counts: { pending_confirmation: 1 },
      note: 'Independence requires human review.', single_points_evaluated: true },
    fmeda: {
      entries: [{ id: 'fmeda:a', element_ref: 'ecu:esc', status: 'blocked', provenance: {}, metrics: {},
        gaps: [{ message: 'Input FIT is unknown', code: 'total_fit_missing', field: 'total_fit', entry_id: 'fmeda:a' }] }],
      gap_count: 1, goals: [], formula_version: 'ISO26262-5-2018-v1',
      formulas: { pmhf_fit: 'lambda_spf + lambda_rf' }, units: { lambda: 'FIT' },
      overall: { status: 'blocked', metrics: {}, provenance: {}, blocked_entries: ['fmeda:a'] },
    },
    fault_scenarios: { scenarios: [fault], orphan_runs: [], event_vocabulary: ['request', 'actuate'] },
    fmea_closure: report,
  },
} as unknown as GraphPayload;

function setup(web = false) {
  const request = vi.fn().mockResolvedValue({ state: { version: 5 }, applied: true });
  const onApplied = vi.fn();
  const project = { rows: [], layers: {}, version: 4 } as unknown as State;
  const jump = vi.fn();
  render(<SafetyView payload={payload} snapshotId="example" onHighlightImpact={jump}
    studio={web ? undefined : { request, project, readOnly: false, variant: 'high', onApplied }} />);
  return { request, onApplied, jump };
}

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function enter(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const preview = { changes: [{ id: 'run' }], diff: '+ reviewed change' };

describe('Quantitative safety views', () => {
  it('shows decision sources, shared dependencies and retained single points without certifying independence', () => {
    const { jump } = setup(true);
    click('DFA & Independence');
    click('Brake intervention');
    expect(screen.getByText('Independence requires human review.')).toBeVisible();
    expect(screen.getByText('Unmodeled upstream source')).toBeVisible();
    expect(screen.getByText('comp:receive')).toBeVisible();
    click('pwr:primary');
    expect(jump).toHaveBeenCalledWith('pwr:primary');
    expect(screen.queryByText('Analyze DFA')).toBeNull();
  });

  it('shows explicit gaps, withholds blocked metrics and discloses formula versions', () => {
    setup(true);
    click('FMEDA Metrics');
    expect(screen.getByText('ISO26262-5-2018-v1')).toBeVisible();
    expect(screen.getByText('Input FIT is unknown')).toBeVisible();
    expect(within(screen.getByLabelText('Project FMEDA results')).getAllByText('—')).toHaveLength(4);
    fireEvent.click(screen.getByText('Formulas and units'));
    expect(screen.getByText('lambda_spf + lambda_rf')).toBeVisible();
    expect(screen.queryByText('Import supplier data')).toBeNull();
  });

  it('prevents supplier import when the preview has errors', async () => {
    const { request } = setup();
    request.mockResolvedValueOnce({ ...preview, errors: ['Unknown component'], can_apply: false });
    click('FMEDA Metrics');
    fireEvent.click(screen.getByText('Import supplier data'));
    enter('FMEDA CSV or JSON', '[{}]');
    click('Preview FMEDA import');
    expect(await screen.findByText('Unknown component')).toBeVisible();
    expect(screen.getByText('Apply changes')).toBeDisabled();
    expect(request).toHaveBeenCalledWith('safety.importFmedaPreview', { variant: 'high', content: '[{}]' });
  });

  it('shows the computed project metrics and full-precision intermediates from the RPC', async () => {
    const { request } = setup();
    request.mockResolvedValueOnce({
      ...(payload.safety_quant?.enabled !== false ? payload.safety_quant?.fmeda : {}), entries: [], gap_count: 0,
      overall: { status: 'computed', blocked_entries: [], provenance: { fit_by_mode_provenance: { supplier: 48 } },
        metrics: { lambda_spf: 5.678912345, dc_pct: 93.5, spfm_pct: 92.4, lfm_pct: 99.1, pmhf_fit: 8 } },
    });
    click('FMEDA Metrics');
    click('Analyze FMEDA');
    expect(await screen.findByText('computed')).toBeVisible();
    expect(within(screen.getByLabelText('Project FMEDA results')).getByText('93.5')).toBeVisible();
    fireEvent.click(screen.getByText('Project intermediates and provenance'));
    expect(screen.getByText('5.678912345')).toBeVisible();
    expect(screen.getByText('supplier 48')).toBeVisible();
  });

  it('distinguishes simulation duplicates, gateway loss and receiver failure, then records one source', async () => {
    const { request, onApplied } = setup();
    request.mockResolvedValueOnce({ errors: [], warnings: [], analysis: { analyses: {
      simulation: { source_kind: 'simulation', event_count: 3, ftti: { verdict: 'undetermined' },
        duplicate_actuations: [{ actuator: 'ESC', count: 2, channels: ['A', 'B'], timestamps_ms: [10, 11] }],
        deduplicated_requests: [], receiver_timeouts: [],
        signatures: [{ kind: 'gateway_loss', source: 'GW' }, { kind: 'receiver_failure', source: 'ESC' }] },
    } } }).mockResolvedValueOnce(preview);
    click('Fault Scenarios');
    enter('Fault scenario', fault.id);
    enter('trajectory events', 'offline csv');
    click('Analyze trajectory');
    expect(await screen.findByText(/Duplicate actuation/)).toBeVisible();
    expect(screen.getByText(/Gateway loss/)).toBeVisible();
    expect(screen.getByText(/Receiver failure/)).toBeVisible();
    expect(screen.getAllByText('undetermined')).toHaveLength(2);
    enter('Trace artifact', 'simulation.csv');
    click('Preview simulation run');
    fireEvent.click(await screen.findByText('Apply changes'));
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(request).toHaveBeenLastCalledWith('safety.recordFaultRun', expect.objectContaining({
      scenario_ref: fault.id, source_kind: 'simulation', trace_artifact_ref: 'simulation.csv',
    }));
    enter('trajectory events', 'different csv');
    expect(screen.queryByText(/Duplicate actuation/)).toBeNull();
  });

  it('keeps static fault runs and action evidence visible without editing controls', () => {
    setup(true);
    click('Fault Scenarios');
    click('Brake fault');
    expect(screen.getByText('hil.csv')).toBeVisible();
    expect(screen.getByText(/FTTI is undetermined/)).toBeVisible();
    expect(screen.queryByText('Analyze trajectory')).toBeNull();
    click('FMEA Actions');
    expect(screen.getByText(/Counts include unreviewed/)).toBeVisible();
    expect(screen.getByText('Unrated')).toBeVisible();
    enter('Affected chain', 'fc:brake');
    click('ecu:esc');
    expect(screen.getByText('Repair')).toBeVisible();
    enter('Affected chain', 'fc:park');
    expect(screen.getByText('Repair')).toBeVisible();
    expect(screen.queryByText('Update action')).toBeNull();
    expect(screen.getByText('Expired audit report')).toBeVisible();
    fireEvent.click(screen.getByText('Review history (1)'));
    expect(screen.getByText(/Jade/)).toBeVisible();
  });

  it('loads the Studio backlog and updates an action owner under the original failure mode', async () => {
    const { request, onApplied } = setup();
    request.mockResolvedValueOnce({ ...report, items_scope: 'all' });
    click('FMEA Actions');
    await waitFor(() => expect(screen.queryByText(/Loading the complete/)).toBeNull());
    expect(request).toHaveBeenCalledWith('fmea.closure', { variant: 'high' });
    click('ecu:esc');
    fireEvent.click(screen.getByText('Edit action'));
    const edit = within(screen.getByLabelText('Edit act:01'));
    fireEvent.change(edit.getByLabelText('Owner'), { target: { value: 'Alex' } });
    click('Update action');
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(request).toHaveBeenLastCalledWith('fmea.updateAction', expect.objectContaining({
      failure_mode_id: item.failure_mode_id, action_id: 'act:01', changes: expect.objectContaining({ owner: 'Alex' }),
    }));
  });

  it('submits only changed ratings and preserves null as the clearing operation', async () => {
    const { request, onApplied } = setup();
    request.mockResolvedValueOnce({ ...report, items_scope: 'all' });
    click('FMEA Actions');
    await waitFor(() => expect(screen.queryByText(/Loading the complete/)).toBeNull());
    click('ecu:esc');
    enter('severity', '');
    click('Update review');
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(request).toHaveBeenLastCalledWith('fmea.setRatings', {
      variant: 'high', failure_mode_id: item.failure_mode_id, severity: null,
    });
  });
});
