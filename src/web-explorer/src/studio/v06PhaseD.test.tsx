import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  formatBitrate,
  isFutureSchemaVersion,
  isNativeArchitectureSchema,
} from '../lib/schemaVersion';
import { validateFieldInput } from './fieldValidation';
import { FrameBitMatrix, buildFrameBitGrid } from '../components/FrameBitMatrix';
import { BehaviorView } from '../components/BehaviorView';
import { ResourceReports, type ArchitectureResourceReport } from './ResourceReports';
import { ReleaseIntegrity } from './ReleaseIntegrity';
import { NetworkTopologyActionsModal } from './NetworkTopologyActionsModal';
import { BatchE2EModal } from './BatchE2EModal';
import { LinSchedulePanel } from './LinSchedulePanel';
import { GatewayRoutingMatrix } from './GatewayRoutingMatrix';
import { ExchangeModal } from './ExchangeModal';
import { BaselineCompareModal } from './BaselineCompareModal';
import type { FrameLayout, GraphPayload } from '../types/graph';
import type { State } from './model';

function makeProjectState(): State {
  return {
    root: '/tmp/proj',
    version: 1,
    rows: [
      {
        kind: 'project',
        file: 'arction.yaml',
        id: '@project',
        data: { project_name: 'V06Test', schema_version: '1.3' },
      },
      {
        kind: 'ecus',
        file: 'topology/ecus.yaml',
        id: 'ecu:gw',
        data: { id: 'ecu:gw', name: 'GatewayECU', ecu_type: 'CENTRAL_COMPUTE' },
      },
      {
        kind: 'ecus',
        file: 'topology/ecus.yaml',
        id: 'ecu:mirror',
        data: { id: 'ecu:mirror', name: 'MirrorNode', ecu_type: 'ACTUATOR' },
      },
      {
        kind: 'networks',
        file: 'topology/networks.yaml',
        id: 'bus:lin_2',
        data: {
          id: 'bus:lin_2',
          name: 'ComfortLIN',
          bus_type: 'LIN',
          bitrate_bps: 19200,
          lin_master_ref: 'ecu:gw',
          nodes: ['ecu:gw', 'ecu:mirror'],
          lin_schedule_tables: [
            {
              id: 'normal_tbl',
              name: 'NormalSchedule',
              operating_mode: 'normal',
              slots: [
                { frame_ref: 'frm:lin_2.mirror_cmd', slot_type: 'unconditional', delay_ms: 15 },
                { slot_type: 'diagnostic', delay_ms: 10 },
              ],
            },
          ],
        },
      },
      {
        kind: 'networks',
        file: 'topology/networks.yaml',
        id: 'bus:motion_fd',
        data: {
          id: 'bus:motion_fd',
          name: 'MotionFD',
          bus_type: 'CAN_FD',
          bitrate_bps: 500000,
          data_bitrate_bps: 2000000,
          nodes: ['ecu:gw'],
        },
      },
      {
        kind: 'frames',
        file: 'interfaces/frames.yaml',
        id: 'frm:lin_2.mirror_cmd',
        data: {
          id: 'frm:lin_2.mirror_cmd',
          name: 'MirrorCmd',
          bus_type: 'LIN',
          can_id: 0x12,
          dlc: 8,
          signals: [],
        },
      },
      {
        kind: 'communication_bindings',
        file: 'deployment/bindings.yaml',
        id: 'bind:lin_2.mirror_cmd',
        data: {
          id: 'bind:lin_2.mirror_cmd',
          frame_binding: {
            frame_ref: 'frm:lin_2.mirror_cmd',
            bus_ref: 'bus:lin_2',
            tx_ecu_ref: 'ecu:gw',
            rx_ecu_refs: ['ecu:mirror'],
          },
        },
      },
      {
        kind: 'signal_routings',
        file: 'deployment/routings.yaml',
        id: 'route:gw_mirror',
        data: {
          id: 'route:gw_mirror',
          name: 'MirrorRoute',
          gateway_ecu_ref: 'ecu:gw',
          source_bus_ref: 'bus:motion_fd',
          target_bus_ref: 'bus:lin_2',
          signal_ref: 'sig:fold_cmd',
          gateway_delay_ms: 2.5,
          e2e_mode: 're_protect',
          conversion: 'scale_x1',
        },
      },
    ],
    files: ['arction.yaml'],
    dirty: [],
    undo: false,
    redo: false,
    issues: [],
    active: { base: [] },
    schemas: {},
    layers: {},
  };
}

describe('Phase D: Schema 1.3 predicates & bitrate precision (ADR 0034 / UX07)', () => {
  it('recognizes Schema 1.2 through 1.4 and guards later versions', () => {
    expect(isNativeArchitectureSchema('1.0')).toBe(false);
    expect(isNativeArchitectureSchema('1.1')).toBe(false);
    expect(isNativeArchitectureSchema('1.2')).toBe(true);
    expect(isNativeArchitectureSchema('1.3')).toBe(true);
    expect(isFutureSchemaVersion('1.3')).toBe(false);
    expect(isNativeArchitectureSchema('1.4')).toBe(true);
    expect(isNativeArchitectureSchema('1.5')).toBe(true);
    expect(isNativeArchitectureSchema('1.6')).toBe(true);
    expect(isFutureSchemaVersion('1.4')).toBe(false);
    expect(isFutureSchemaVersion('1.5')).toBe(false);
    expect(isFutureSchemaVersion('1.6')).toBe(false);
    expect(isFutureSchemaVersion('1.7')).toBe(true);
    expect(formatBitrate(19200)).toBe('19.2 kbps (19200 bit/s)');
  });

  it('parses exact 19.2 kbps -> 19200 bit/s in Schema 1.3 while blocking fractional kbps in 1.2', () => {
    const ok13 = validateFieldInput('bitrate_bps', '19.2 kbps', { type: 'integer' }, { schemaVersion: '1.3' });
    expect(ok13.valid).toBe(true);
    expect(ok13.parsedValue).toBe(19200);

    const err12 = validateFieldInput('bitrate_kbps', '19.2', { type: 'integer' }, { schemaVersion: '1.2' });
    expect(err12.valid).toBe(false);
    expect(err12.error).toContain('cannot be silently rounded');
  });
});

describe('Phase D: FrameBitMatrix multiplexing, locking & interactive controls (NET03)', () => {
  const muxFrame: FrameLayout = {
    id: 'frm:fd.mux',
    name: 'MuxFrame',
    description: '',
    bus_type: 'CAN_FD',
    can_id: 0x200,
    can_id_hex: '0x200',
    is_extended: false,
    is_fd: true,
    dlc: 8,
    send_type: 'cyclic',
    cycle_time_ms: 10,
    min_debounce_ms: null,
    effective_period_ms: 10,
    asil: 'ASIL_B',
    req_refs: [],
    e2e_protection: null,
    bindings: [],
    bit_layout: {
      dlc: 8,
      total_bits: 64,
      signals: [
        {
          signal_ref: 'sig:mux_sel',
          name: 'MuxSel',
          datatype: 'uint8',
          bit_length: 8,
          start_bit: 0,
          byte_order: 'intel',
          occupied_bits: [0, 1, 2, 3, 4, 5, 6, 7],
          byte_cells: [],
          is_e2e_crc: false,
          is_e2e_counter: false,
          is_multiplexer: true,
          locked: true,
          asil: 'ASIL_B',
          e2e_profile: 'NONE',
          scale: 1,
          offset: 0,
          min: null,
          max: null,
          unit: '',
          values: {},
        },
        {
          signal_ref: 'sig:branch0',
          name: 'BranchZero',
          datatype: 'uint8',
          bit_length: 8,
          start_bit: 8,
          byte_order: 'intel',
          occupied_bits: [8, 9, 10, 11, 12, 13, 14, 15],
          byte_cells: [],
          is_e2e_crc: false,
          is_e2e_counter: false,
          mux_switch_value: 0,
          pdu_id: 'pdu_a',
          asil: 'QM',
          e2e_profile: 'NONE',
          scale: 1,
          offset: 0,
          min: null,
          max: null,
          unit: '',
          values: {},
        },
        {
          signal_ref: 'sig:branch1',
          name: 'BranchOne',
          datatype: 'uint8',
          bit_length: 8,
          start_bit: 8,
          byte_order: 'intel',
          occupied_bits: [8, 9, 10, 11, 12, 13, 14, 15],
          byte_cells: [],
          is_e2e_crc: false,
          is_e2e_counter: false,
          mux_switch_value: 1,
          asil: 'QM',
          e2e_profile: 'NONE',
          scale: 1,
          offset: 0,
          min: null,
          max: null,
          unit: '',
          values: {},
        },
      ],
    },
  };

  it('allows mutually exclusive mux branches without false overlaps and supports Auto-Pack/Lock', () => {
    expect(buildFrameBitGrid(muxFrame, 'all').overlaps).toEqual([]);
    const onAutoPack = vi.fn();
    const onEditSignal = vi.fn();
    const onOpenBatchE2E = vi.fn();

    render(
      <FrameBitMatrix
        frames={[muxFrame]}
        selectedBusId={null}
        onSelectEntity={() => {}}
        interactive
        onAutoPack={onAutoPack}
        onEditSignal={onEditSignal}
        onOpenBatchE2E={onOpenBatchE2E}
      />,
    );

    expect(screen.getByText('PDU:pdu_a')).toBeInTheDocument();
    expect(screen.getByText('Locked')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Auto-Pack/i }));
    expect(onAutoPack).toHaveBeenCalledWith('frm:fd.mux');
    fireEvent.click(screen.getByRole('button', { name: /Batch E2E/i }));
    expect(onOpenBatchE2E).toHaveBeenCalledWith('frm:fd.mux');
    fireEvent.click(screen.getByRole('button', { name: 'Unlock MuxSel' }));
    expect(onEditSignal).toHaveBeenCalledWith('frm:fd.mux', {
      signal_ref: 'sig:mux_sel',
      locked: false,
    });
  });
});

describe('Phase D: BehaviorView ARC05 hop decomposition & non-FTTI disclosure', () => {
  it('renders non-FTTI badge, expandable hop table with sources, and LIN schedules', () => {
    const payload = {
      meta: {
        schema_version: '2.1',
        project_schema_version: '1.3',
        project_name: 'TimingTest',
        description: '',
        dataset: 'd',
        release: 'r',
        variant: 'v',
        counts: {
          requirements: 0, components: 1, chains: 1, signals: 1, frames: 1, services: 0,
          ecus: 1, buses: 1, power_domains: 0, fuse_channels: 0, allocations: 0,
          comm_bindings: 0, routings: 0, pinouts: 0,
        },
      },
      viewpoints: {
        functional: { nodes: [], edges: [], chains: [] },
        network: { buses: [], frames: [], services: [], routings: [], nodes: [], edges: [] },
        physical: { nodes: [], edges: [], harnesses: [] },
        power: { power_domains: [], nodes: [], edges: [] },
        behavior: {
          state_machines: [],
          sequences: [],
          timing_constraints: [],
          timing: {
            latency_model: 'wcrt',
            can_stuffing: 'worst',
            ftti_verified: 'not_evaluated',
            ftti_notice: 'Communication budget pass does not verify ISO 26262 FTTI.',
            chains: [
              {
                chain_id: 'fc:mirror',
                chain_name: 'MirrorFold',
                asil: 'QM',
                budget_ms: 100,
                model: 'wcrt',
                wcrt_ms: 83.68,
                best_case_ms: 10,
                jitter_ms: 5,
                slack_ms: 16.32,
                within_budget: true,
                hops: [
                  {
                    entity_id: 'frm:lin_2.mirror_cmd',
                    label: 'MirrorCmd (LIN)',
                    kind: 'frame',
                    period_ms: 75,
                    tx_ms: 8.68,
                    total_ms: 83.68,
                    source_kind: 'measured',
                    assumptions: ['LIN schedule active'],
                  },
                ],
              },
            ],
            can_rta: [],
            lin_schedules: [
              {
                bus_id: 'bus:lin_2',
                bus_name: 'ComfortLIN',
                table_id: 'normal_tbl',
                table_name: 'NormalSchedule',
                operating_mode: 'normal',
                bitrate_bps: 19200,
                total_cycle_ms: 25,
                total_tx_ms: 13.0,
                utilization_pct: 52.0,
                slot_overruns: 0,
                slots: [],
              },
            ],
          },
        },
      },
      traceability: { forward: {}, backward: {} },
      search_index: [],
      drc_summary: { error_count: 0, warning_count: 0, findings: [] },
      locations: {},
      entities: {},
    } as unknown as GraphPayload;

    render(
      <BehaviorView snapshotId="s1" payload={payload} onJumpToEntity={() => {}} />,
    );
    expect(screen.getByText(/Communication Budget Only · FTTI Not Evaluated/i)).toBeInTheDocument();
    expect(screen.getByText(/LIN Schedule Tables/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Toggle hop breakdown for fc:mirror' }));
    expect(screen.getByText(/Hop-by-Hop Timing Decomposition/i)).toBeInTheDocument();
    expect(screen.getByText('measured')).toBeInTheDocument();
  });
});

describe('Phase D: ResourceReports HW01/HW02/NET02 & ReleaseIntegrity VAL05', () => {
  it('renders unverified continuity banner, contributor drill-down, distribution tree & bus interfaces', () => {
    const report: ArchitectureResourceReport = {
      power: {
        status: 'passed',
        continuity_status: 'unverified',
        continuity_note: 'Missing switchover_time_ms on Reserve12V.',
        distribution_tree: [
          {
            id: 'pwr:reserve12v',
            name: 'Reserve12V',
            kind: 'power_domain',
            nominal_voltage_v: 12,
            capacity_w: 216,
            channels: [{ id: 'pwr:reserve_a', capacity_w: 216, ecus: ['ecu:gw'] }],
          },
        ],
        findings: [],
        modes: {
          typical: {
            normal: {
              unknown: [],
              resources: [
                {
                  id: 'pwr:reserve_a',
                  kind: 'fuse_channel',
                  usage_w: 120,
                  capacity_w: 216,
                  utilization: 120 / 216,
                  control_w: 40,
                  actuation_w: 80,
                },
              ],
              contributors: {
                'fuse_channel:pwr:reserve_a': [
                  { ecu_id: 'ecu:gw', usage_w: 120, control_w: 40, actuation_w: 80 },
                ],
              },
            },
            failures: [
              { failed: ['power_domain', 'pwr:auxiliary12v'], unsupplied: ['ecu:n1', 'ecu:n2'] },
            ],
          },
          peak: {
            normal: {
              unknown: [],
              resources: [{ id: 'pwr:reserve_a', kind: 'fuse_channel', usage_w: 180, capacity_w: 216 }],
            },
            failures: [],
          },
        },
      },
      hardware_io: {
        status: 'passed',
        findings: [],
        unallocated_ports: [],
        bus_interfaces: [
          { ecu_ref: 'ecu:gw', status: 'not_assessed', interfaces: [] },
        ],
        channels: [
          {
            ecu_ref: 'ecu:gw',
            name: 'pwm_fan',
            channel_type: 'PWM',
            used: 1,
            capacity: 1,
            voltage_v: 12,
            pwm_freq_hz: 20000,
            pin_label: 'J1-12',
          },
        ],
      },
    };

    render(<ResourceReports report={report} />);
    expect(screen.getByText(/Power continuity unverified/i)).toBeInTheDocument();
    expect(screen.getByText(/40 W \/ 80 W/i)).toBeInTheDocument();
    expect(screen.getByText(/Not assessed \(no template\)/i)).toBeInTheDocument();
    expect(screen.getByText(/pin:J1-12/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect contributors for pwr:reserve_a' }));
    expect(screen.getByRole('list', { name: 'Contributors for pwr:reserve_a' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Compare modes side-by-side' }));
    expect(screen.getByText(/Power budget comparison across operating modes/i)).toBeInTheDocument();
  });

  it('renders unregistered files and verification boundaries in ReleaseIntegrity', async () => {
    render(
      <ReleaseIntegrity
        path="/tmp/release/B2"
        verify={async () => ({
          status: 'failed',
          variants: [
            {
              name: 'base',
              status: 'failed',
              files: [{ path: 'manifest.sha256', status: 'passed' }],
              unregistered_files: ['rogue_note.txt'],
              metadata: {
                arction_version: '0.6.0',
                schema_version: '1.3',
                maturity_stage: 'release',
                verification_boundaries: {
                  file_integrity: 'SHA-256 verified',
                  authenticity: 'Unsigned local build',
                },
              },
            },
          ],
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Verify integrity' }));
    await waitFor(() => {
      expect(screen.getByText(/Unregistered files detected/i)).toBeInTheDocument();
      expect(screen.getByText('rogue_note.txt')).toBeInTheDocument();
      expect(screen.getByText(/Arction 0\.6\.0/i)).toBeInTheDocument();
    });
  });
});

describe('Phase D: Studio Interactive Modals & Panels (NET01/04/06/07/11 & VAL05)', () => {
  it('invokes network topology, batch E2E, LIN schedule, gateway routing, exchange and baseline compare flows', async () => {
    const project = makeProjectState();
    const mockReq = vi.fn(async (method: string) => {
      if (method === 'network.createFromSelection') return { bus_id: 'bus:new_bus', warnings: [] };
      if (method === 'e2e.previewBatch') return { profile: 'PROFILE_01', items: [], collisions: [] };
      if (method === 'routing.queryWithoutGateway') {
        return { gateway_ecu_id: 'ecu:gw', direct_chains: ['fc:direct'], severed_chains: ['fc:mirror'] };
      }
      if (method === 'exchange.matrix') {
        return { formats: { ldf: { name: 'LDF', versions: ['2.1', '2.2'], supported_fields: ['LIN_speed'], unsupported_fields: ['Event_triggered_frames'] } } };
      }
      if (method === 'exchange.previewImport') {
        return {
          format: 'ldf',
          version: '2.1',
          summary: { add_count: 2, update_count: 0, skip_count: 0, unsupported_count: 1, lossy_count: 0 },
          exchange_report: {
            unsupported_fields: [{ source_path: 'a.ldf:Evt', field: 'Event_triggered_frames', reason: 'Not mapped' }],
            lossy_conversions: [],
          },
          batch_rows: [{ create: true, kind: 'networks', file: 'topology/a.yaml', data: {} }],
        };
      }
      if (method === 'baseline.compare') {
        return { diff: { entities: { added: ['ecu:new'], modified: [], removed: [] } }, markdown: '# Baseline Diff' };
      }
      return {};
    });

    // 1. NetworkTopologyActionsModal
    const r1 = render(
      <NetworkTopologyActionsModal
        project={project}
        initialSelectedEcuIds={['ecu:gw']}
        request={mockReq}
        onApplied={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await waitFor(() => expect(mockReq).toHaveBeenCalledWith('network.createFromSelection', expect.anything()));
    r1.unmount();

    // 2. BatchE2EModal
    const r2 = render(
      <BatchE2EModal project={project} request={mockReq} onApplied={() => {}} onClose={() => {}} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview E2E Layout' }));
    await waitFor(() => expect(mockReq).toHaveBeenCalledWith('e2e.previewBatch', expect.anything()));
    r2.unmount();

    // 3. LinSchedulePanel
    const onCommitBus = vi.fn(async () => {});
    const r3 = render(<LinSchedulePanel project={project} onCommitBus={onCommitBus} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move slot 1 down' }));
    expect(onCommitBus).toHaveBeenCalled();
    r3.unmount();

    // 4. GatewayRoutingMatrix
    const r4 = render(
      <GatewayRoutingMatrix
        project={project}
        request={mockReq}
        onCommitBatch={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Simulate Gateway Offline/i }));
    await waitFor(() => expect(screen.getByText(/fc:direct/)).toBeInTheDocument());
    r4.unmount();

    // 5. ExchangeModal
    const r5 = render(
      <ExchangeModal request={mockReq} onApplied={() => {}} onClose={() => {}} />,
    );
    fireEvent.change(screen.getByLabelText('Import file content'), { target: { value: 'LIN_description_file;' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Import' }));
    await waitFor(() => expect(screen.getByText('Event_triggered_frames')).toBeInTheDocument());
    r5.unmount();

    // 6. BaselineCompareModal
    const r6 = render(<BaselineCompareModal request={mockReq} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('Baseline A directory'), { target: { value: '/tmp/B1' } });
    fireEvent.change(screen.getByLabelText('Baseline B directory'), { target: { value: '/tmp/B2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare Baselines' }));
    await waitFor(() => expect(screen.getByLabelText('Baseline diff markdown report')).toHaveTextContent('# Baseline Diff'));
    r6.unmount();
  });
});
