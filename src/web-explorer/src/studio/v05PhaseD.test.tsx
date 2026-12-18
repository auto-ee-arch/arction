import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EngineeringMatrices } from './EngineeringMatrices';
import { planTsvImport } from './tsvImport';
import { ArchitectureOverview } from './ArchitectureOverview';
import { Diagnostics } from './diagnostics';
import { SafetyView } from '../components/SafetyView';
import type { Issue, Row, State } from './model';
import type { GraphPayload } from '../types/graph';

function makeMatrixProject(frameCount = 35): State {
  const frames: Row[] = Array.from({ length: frameCount }, (_, i) => ({
    id: `frm:net.f_${String(i).padStart(2, '0')}`,
    kind: 'frames',
    file: 'interfaces/frames.yaml',
    data: {
      id: `frm:net.f_${String(i).padStart(2, '0')}`,
      name: `Frame_${String(i).padStart(2, '0')}`,
      bus_type: i < 30 ? 'CAN_FD' : 'LIN',
      can_id: 0x100 + i,
      dlc: 8,
      send_type: 'cyclic',
      cycle_time_ms: 20,
    },
  }));
  const ecus: Row[] = [
    { id: 'ecu:adas', kind: 'ecus', file: 'topology/ecus.yaml', data: { id: 'ecu:adas', name: 'ADAS', ecu_type: 'DOMAIN', asil_capability: 'ASIL_D' } },
    { id: 'ecu:dup1', kind: 'ecus', file: 'topology/ecus.yaml', data: { id: 'ecu:dup1', name: 'SharedName', ecu_type: 'ZONAL', asil_capability: 'ASIL_B' } },
    { id: 'ecu:dup2', kind: 'ecus', file: 'topology/ecus.yaml', data: { id: 'ecu:dup2', name: 'SharedName', ecu_type: 'ZONAL', asil_capability: 'ASIL_B' } },
  ];
  const comps: Row[] = [
    { id: 'comp:aeb', kind: 'logical_components', file: 'functional/c.yaml', data: { id: 'comp:aeb', name: 'AEB', asil: 'ASIL_D' } },
    { id: 'comp:log', kind: 'logical_components', file: 'functional/c.yaml', data: { id: 'comp:log', name: 'Logger', asil: 'QM' } },
  ];
  const allocs: Row[] = [
    { id: 'alloc:aeb', kind: 'software_allocations', file: 'deployment/d.yaml', data: { id: 'alloc:aeb', component_ref: 'comp:aeb', ecu_ref: 'ecu:adas', partition: '' } },
    { id: 'alloc:log', kind: 'software_allocations', file: 'deployment/d.yaml', data: { id: 'alloc:log', component_ref: 'comp:log', ecu_ref: 'ecu:adas', partition: 'part_qm' } },
  ];
  return {
    root: '/tmp/matrix',
    version: 1,
    files: ['arction.yaml', 'interfaces/frames.yaml', 'topology/ecus.yaml', 'functional/c.yaml', 'deployment/d.yaml'],
    dirty: [],
    undo: false,
    redo: false,
    issues: [],
    active: { default: [] },
    layers: { frames: 'interfaces', signals: 'interfaces', ecus: 'topology', software_allocations: 'deployment' },
    schemas: {},
    rows: [
      { id: '@project', kind: 'project', file: 'arction.yaml', data: { project_name: 'MatrixDemo', schema_version: '1.2' } },
      ...frames,
      ...ecus,
      ...comps,
      ...allocs,
    ],
  };
}

describe('Phase D: Engineering Matrices, TSV Paste, Health Overview, Quick-Fix & SafetyView', () => {
  it('UX01-AC1 & UX01-AC2: filters 30 rows, batch-fills only selected, and blocks invalid cell', async () => {
    const project = makeMatrixProject(35);
    const onCommitBatch = vi.fn().mockResolvedValue(undefined);
    render(
      <EngineeringMatrices
        project={project}
        readOnly={false}
        onSelect={() => {}}
        onCommitBatch={onCommitBatch}
      />,
    );

    // Switch to Frames tab and filter to CAN_FD (exact 30 rows)
    fireEvent.click(screen.getByRole('tab', { name: /Frames/i }));
    fireEvent.change(screen.getByLabelText('Facet filter'), { target: { value: 'CAN_FD' } });
    fireEvent.click(screen.getByLabelText('Select all filtered rows'));

    // Batch fill cycle_time_ms = 50 on all 30 selected rows
    fireEvent.change(screen.getByLabelText('Batch fill column'), { target: { value: 'cycle_time_ms' } });
    fireEvent.change(screen.getByLabelText('Batch fill value'), { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set Selected' }));

    // UX01-AC2: inject 1 invalid value (-5) in row 0 -> exact error shown and commit disabled
    const firstCycle = screen.getByLabelText('frm:net.f_00 Cycle (ms)');
    fireEvent.change(firstCycle, { target: { value: '-5' } });
    expect(screen.getByRole('alert').textContent).toContain('frm:net.f_00');
    expect(screen.getByRole('button', { name: /Preview & Commit/i })).toBeDisabled();

    // Fix invalid cell back to 50 -> commit succeeds with exact 30 rows
    fireEvent.change(firstCycle, { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: /Preview & Commit/i }));
    fireEvent.click(screen.getByRole('button', { name: /Commit batch/i }));
    expect(onCommitBatch).toHaveBeenCalledTimes(1);
    const committed = onCommitBatch.mock.calls[0]![0];
    expect(committed).toHaveLength(30);
    expect(committed.every((r: { data: { cycle_time_ms: number } }) => r.data.cycle_time_ms === 50)).toBe(true);
  });

  it('ARC04-AC2/AC3: Deployments matrix highlights mixed-ASIL partition conflict and FFI pending review', () => {
    const project = makeMatrixProject(2);
    render(
      <EngineeringMatrices
        project={project}
        readOnly={false}
        onSelect={() => {}}
        onCommitBatch={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));
    const banner = screen.getByRole('status').textContent ?? '';
    expect(banner).toContain('1 mixed-ASIL partition conflict');
    expect(banner).toContain('pending FFI evidence review');
  });

  it('UX02-AC1/AC2/AC3: TSV imports 100 bilingual rows, flags dup/ambiguous/unknown rows, and is idempotent', () => {
    const project = makeMatrixProject(2);
    // UX02-AC1: 100 bilingual rows with Chinese, quoted tabs, and empty cells
    const header = 'id\tname\tdatatype\tbit_length\tunit\tasil\tdescription';
    const dataRows = Array.from({ length: 100 }, (_, i) =>
      `sig:imp.s_${i}\t制动信号_${i}\tuint16\t16\t${i % 2 === 0 ? 'kPa' : ''}\tASIL_B\t"制动压力\tBrake pressure ${i}"`,
    );
    const tsv100 = [header, ...dataRows].join('\n');
    const plan1 = planTsvImport(tsv100, 'signals', project.rows, { policy: 'update' });
    expect(plan1.errors).toHaveLength(0);
    expect(plan1.summary.createCount).toBe(100);
    expect(plan1.actions[0]!.data.description).toBe('制动压力\tBrake pressure 0');
    expect(plan1.actions[1]!.data.unit).toBeUndefined();

    // UX02-AC3: Re-importing same 100 rows against updated existingRows creates ZERO duplicates!
    const afterRows: Row[] = [
      ...project.rows,
      ...plan1.actions.map((a) => ({ id: a.id, kind: a.kind, file: a.file, data: a.data })),
    ];
    const planRepeat = planTsvImport(tsv100, 'signals', afterRows, { policy: 'update' });
    expect(planRepeat.errors).toHaveLength(0);
    expect(planRepeat.summary.createCount).toBe(0);
    expect(planRepeat.summary.updateCount).toBe(100);

    // UX02-AC2: Duplicate ID, ambiguous ECU name, and unknown ECU report exact row numbers
    const badAllocTsv = [
      'id\tcomponent_ref\tecu_ref\tpartition',
      'alloc:a1\tcomp:aeb\tSharedName\tp1',
      'alloc:a1\tcomp:aeb\tecu:adas\tp2',
      'alloc:a3\tcomp:aeb\tecu:ghost\tp3',
    ].join('\n');
    const badPlan = planTsvImport(badAllocTsv, 'software_allocations', project.rows);
    expect(badPlan.errors.some((e) => e.rowNumber === 1 && e.reason.includes('Ambiguous ECU name'))).toBe(true);
    expect(badPlan.errors.some((e) => e.rowNumber === 2 && e.reason.includes('Duplicate ID'))).toBe(true);
    expect(badPlan.errors.some((e) => e.rowNumber === 3 && e.reason.includes('Unknown ECU reference'))).toBe(true);
  });

  it('VAL01 & VAL03: ArchitectureOverview renders five-dimension health and Diagnostics triggers Quick-Fix preview', () => {
    const onSelect = vi.fn();
    const onPreviewFix = vi.fn();
    const issue: Issue = {
      issue_key: 'DRC-SAF-003:default:alloc:aeb:partition',
      code: 'DRC-SAF-003',
      severity: 'ERROR',
      id: 'alloc:aeb',
      field: 'partition',
      message: 'Mixed-ASIL ECU missing partition',
      actual_value: '',
      threshold: 'segregated_asil_d_partition',
      quick_fixes: [{ fix_id: 'assign_asil_partition', label: 'Assign segregated ASIL_D partition', summary: 'Fix' }],
    };

    render(
      <>
        <ArchitectureOverview
          rows={[]}
          project="EV"
          schema="1.2"
          healthSummary={{
            analyzed_revision: 5,
            maturity_stage: 'detailed_design',
            policy_version: '1.0',
            variant: 'default',
            active_waivers: [],
            waiver_diagnostics: [],
            not_assessed_scopes: [],
            dimensions: {
              model_validity: { key: 'model_validity', label: 'Model Validity', status: 'passed', numerator: 1, denominator: 1, display: 'Passed', detail: 'OK', not_assessed: 0, waived: 0, affected_ids: [], metrics: {} },
              design_completeness: {
                key: 'design_completeness',
                label: 'Design Completeness',
                status: 'warning',
                numerator: 5,
                denominator: 7,
                display: '5/7 (71.4%)',
                detail: 'Direct 51/51',
                not_assessed: 1,
                waived: 0,
                affected_ids: ['REQ-01'],
                metrics: {
                  direct_requirement_links: { display: '51/51 (100%)' },
                  full_e2e_requirement_trace: { display: '49/51 (96.1%)' },
                },
              },
              engineering_rules: { key: 'engineering_rules', label: 'Engineering Rules', status: 'passed', numerator: 1, denominator: 1, display: '0 errors', detail: 'Clean', not_assessed: 0, waived: 0, affected_ids: [], metrics: {} },
              safety_review: { key: 'safety_review', label: 'Safety Review', status: 'warning', numerator: 68, denominator: 20, display: '68 unique SPFs', detail: '114 ASIL B-D', not_assessed: 0, waived: 0, affected_ids: [], metrics: {} },
              release_readiness: { key: 'release_readiness', label: 'Release Readiness', status: 'passed', numerator: 1, denominator: 1, display: 'Ready', detail: 'Ready', not_assessed: 0, waived: 0, affected_ids: [], metrics: {} },
            },
          }}
          onSelect={onSelect}
        />
        <Diagnostics items={[issue]} onIssue={() => {}} onPreviewFix={onPreviewFix} />
      </>,
    );

    expect(screen.getByText('51/51 (100%)')).toBeTruthy();
    expect(screen.getByText('49/51 (96.1%)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'REQ-01' }));
    expect(onSelect).toHaveBeenCalledWith('REQ-01');

    fireEvent.click(screen.getByRole('button', { name: /Quick Fix/i }));
    expect(onPreviewFix).toHaveBeenCalledWith(issue, 'assign_asil_partition');
  });

  it('SAF04: SafetyView renders deduplicated SPF scope cards, multi-point cut sets, and non-DC disclosure', () => {
    const payload: GraphPayload = {
      meta: {
        schema_version: '2.1',
        project_name: 'EV B2',
        description: '',
        dataset: 'ev',
        release: 'b2',
        variant: 'default',
        counts: {
          requirements: 51,
          components: 79,
          chains: 44,
          signals: 60,
          frames: 40,
          services: 4,
          ecus: 32,
          buses: 10,
          power_domains: 2,
          fuse_channels: 10,
          harnesses: 0,
          wires: 0,
          allocations: 79,
          comm_bindings: 40,
          routings: 10,
          pinouts: 0,
        },
      },
      viewpoints: {
        functional: { nodes: [], edges: [], chains: [] },
        network: { buses: [], frames: [], services: [], routings: [], nodes: [], edges: [] },
        physical: { ecus: [], harnesses: [], pinouts: [] } as unknown as GraphPayload['viewpoints']['physical'],
        power: { power_domains: [], nodes: [], edges: [] } as unknown as GraphPayload['viewpoints']['power'],
        safety: {
          fmea: [],
          fault_trees: [],
          single_point_faults: [],
          summary: {
            scope_note: 'Structural SPF only',
            total_fault_trees: 20,
            evaluated_chains_by_asil: { ASIL_A: 1, ASIL_B: 5, ASIL_C: 6, ASIL_D: 8 },
            all_asil_spf_records: 120,
            asil_b_to_d_spf_records: 114,
            unique_failure_mode_count: 68,
            unique_asil_b_to_d_count: 66,
            multi_point_cut_set_count: 149,
            by_chain: [{ key: 'fc:brake', label: 'BrakeIntervention', record_count: 2, unique_failure_modes: 2, asil_b_to_d_count: 2, chain_ids: ['fc:brake'], failure_mode_ids: ['fm:esc::loss'] }],
          },
        },
      },
      traceability: { forward: {}, backward: {} },
      search_index: [],
      drc_summary: { error_count: 0, warning_count: 0, findings: [] },
      locations: {},
      entities: {},
    };

    render(<SafetyView snapshotId="b2" payload={payload} onHighlightImpact={() => {}} />);
    expect(screen.getByText('120')).toBeTruthy();
    expect(screen.getByText('114')).toBeTruthy();
    expect(screen.getByText('68')).toBeTruthy();
    expect(screen.getByText('149')).toBeTruthy();
    expect(screen.getByText(/not quantitative ISO 26262 Diagnostic Coverage/i)).toBeTruthy();
  });
});
