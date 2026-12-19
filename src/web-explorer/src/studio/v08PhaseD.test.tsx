/**
 * Arction v0.8 Phase D frontend tests:
 * - UX08 FunctionFilterBar + Logical Network intersection + nested child function filtering
 * - AlternativesView (ALT01/ALT02)
 * - CommAdvancedView (NET05/NET08/NET09)
 * - DiagnosticsView (NET10) & CybersecurityView (SEC01)
 * - Web Explorer 2.5.0 read-only parity views (ADR 0026)
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FunctionFilterBar } from '../components/FunctionFilterBar';
import { focusDiagram } from '../components/FunctionFocus';
import {
  ExplorerCybersecurityView,
  ExplorerDiagnosticsView,
  ExplorerQosView,
} from '../components/V08ExplorerViews';
import { isSchema15, MAX_SUPPORTED_SCHEMA_VERSION, WEB_EXPLORER_VERSION } from '../lib/schemaVersion';
import { AlternativesView } from './AlternativesView';
import { CommAdvancedView } from './CommAdvancedView';
import { CybersecurityView } from './CybersecurityView';
import { DiagnosticsView } from './DiagnosticsView';
import { diagram } from './diagram';
import type { Row, State } from './model';
import { domains, projectNetwork } from './networkViews';

const baseProject: State = {
  root: '/tmp/v08',
  version: 1,
  rows: [
    { id: '@project', kind: 'project', file: 'arction.yaml', data: { project_name: 'V08', schema_version: '1.5' } },
    { id: 'ecu:adas', kind: 'ecus', file: 'topology/hw.yaml', data: { id: 'ecu:adas', name: 'ADAS' } },
    { id: 'ecu:esp', kind: 'ecus', file: 'topology/hw.yaml', data: { id: 'ecu:esp', name: 'ESP' } },
    { id: 'ecu:gw', kind: 'ecus', file: 'topology/hw.yaml', data: { id: 'ecu:gw', name: 'GW' } },
  ],
  files: ['arction.yaml'],
  dirty: [],
  undo: false,
  redo: false,
  issues: [],
  layers: {},
  schemas: {},
  active: { default: ['ecu:adas', 'ecu:esp', 'ecu:gw'] },
};

describe('Arction v0.8 Phase D: UX08 FunctionFilterBar & Schema 1.5 UI', () => {
  it('exposes Schema 1.6 & Web Explorer 2.6.0 version constants and Schema 1.5 predicate', () => {
    expect(MAX_SUPPORTED_SCHEMA_VERSION).toBe('1.6');
    expect(WEB_EXPLORER_VERSION).toBe('2.6.0');
    expect(isSchema15('1.4')).toBe(false);
    expect(isSchema15('1.5')).toBe(true);
    expect(isSchema15('1.6')).toBe(true);
  });

  it('FunctionFilterBar searches, selects, toggles Follow selection & depth, shows counts, and resets', () => {
    const onChange = vi.fn();
    const onFollowChange = vi.fn();
    const onDepthChange = vi.fn();
    const onReset = vi.fn();
    render(
      <FunctionFilterBar
        options={[
          { id: 'fn:aeb', name: 'AEB', kind: 'function' },
          { id: 'fn:acc', name: 'ACC', kind: 'function' },
          { id: 'fc:aeb_brake', name: 'AEB Brake Chain', kind: 'chain' },
        ]}
        value="fn:aeb"
        onChange={onChange}
        followSelection={false}
        onFollowChange={onFollowChange}
        depth="all"
        onDepthChange={onDepthChange}
        shownNodes={6}
        totalNodes={42}
        shownEdges={5}
        totalEdges={88}
        intersectionHint="∩ bus:motion_canfd"
        onReset={onReset}
      />,
    );

    expect(screen.getByTestId('function-filter-counts').textContent).toContain(
      'Showing 6 / 42 nodes · 5 / 88 edges · ∩ bus:motion_canfd',
    );
    fireEvent.change(screen.getByLabelText('Search functions or chains'), {
      target: { value: 'AEB' },
    });
    const select = screen.getByLabelText('Function or chain filter');
    expect(select.textContent).toContain('AEB (fn:aeb)');
    expect(select.textContent).not.toContain('ACC (fn:acc)');

    fireEvent.click(screen.getByText('Direct only'));
    expect(onDepthChange).toHaveBeenCalledWith('direct');

    fireEvent.click(screen.getByLabelText('Follow selection'));
    expect(onFollowChange).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByText('Reset'));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('composes Function scope with NetworkBar protocol/network via exact set intersection', () => {
    const rows: Row[] = [
      { id: 'fn:adas', kind: 'functions', file: 'f.yaml', data: { id: 'fn:adas', name: 'ADAS' } },
      { id: 'fn:aeb', kind: 'functions', file: 'f.yaml', data: { id: 'fn:aeb', name: 'AEB', parent_ref: 'fn:adas', component_refs: ['comp:aeb'] } },
      { id: 'comp:aeb', kind: 'logical_components', file: 'f.yaml', data: { id: 'comp:aeb', name: 'AEB Ctrl' } },
      { id: 'ecu:adas', kind: 'ecus', file: 't.yaml', data: { id: 'ecu:adas', name: 'ADAS' } },
      { id: 'ecu:esp', kind: 'ecus', file: 't.yaml', data: { id: 'ecu:esp', name: 'ESP' } },
      { id: 'ecu:info', kind: 'ecus', file: 't.yaml', data: { id: 'ecu:info', name: 'Info' } },
      { id: 'bus:motion', kind: 'networks', file: 't.yaml', data: { id: 'bus:motion', name: 'MotionCANFD', bus_type: 'CAN_FD', nodes: ['ecu:adas', 'ecu:esp'] } },
      { id: 'bus:body', kind: 'networks', file: 't.yaml', data: { id: 'bus:body', name: 'BodyCAN', bus_type: 'CAN', nodes: ['ecu:info'] } },
      { id: 'sig:brake', kind: 'signals', file: 'i.yaml', data: { id: 'sig:brake', name: 'BrakeReq' } },
      { id: 'frm:brake', kind: 'frames', file: 'i.yaml', data: { id: 'frm:brake', name: 'BrakeFrm', signals: [{ signal_ref: 'sig:brake', start_bit: 0 }] } },
      { id: 'bind:brake', kind: 'communication_bindings', file: 'd.yaml', data: { id: 'bind:brake', frame_binding: { frame_ref: 'frm:brake', bus_ref: 'bus:motion', tx_ecu_ref: 'ecu:adas', rx_ecu_refs: ['ecu:esp'] } } },
    ];

    // Nested child function fn:aeb appears when includeAllFunctions=true
    const fnAll = diagram('Functions', rows, '', true);
    const fnFiltered = focusDiagram(fnAll, new Set(['fn:aeb', 'comp:aeb']));
    expect(fnFiltered.nodes.map((n) => n.id)).toEqual(['fn:aeb', 'comp:aeb']);

    // Logical Network intersection: NetworkBar(CAN_FD) ∩ FunctionFilter(AEB)
    const netFull = diagram('Network', rows);
    const idx = domains(rows, true);
    const projected = projectNetwork(netFull, rows, false, idx, { protocol: 'CAN_FD', network: 'bus:motion' })('');
    const intersected = focusDiagram(
      projected.drawing,
      new Set(['bus:motion', 'ecu:adas', 'ecu:esp', 'frm:brake', 'sig:brake', 'bus:body']),
    );
    const nodeIds = intersected.nodes.map((n) => n.id);
    expect(nodeIds).toContain('bus:motion');
    expect(nodeIds).toContain('ecu:adas');
    expect(nodeIds).not.toContain('bus:body');
    expect(nodeIds).not.toContain('ecu:info');
  });

  it('renders AlternativesView with unknown cost excluded from ranking and conflict preview', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'alternative.list') {
        return {
          alternatives: [
            { alt_id: 'opt_c', name: 'Option C MotionCANFD', description: '', parent_baseline_hash: 'abc1234567890', created_at: '2026-12-18Z', changed_file_count: 2, changed_files: [], baseline_drifted: true },
          ],
          provenance: [],
        };
      }
      if (method === 'alternative.compare') {
        return {
          report: {
            locked_scope: { variant: 'default', operating_mode: 'typical' },
            baseline_id: 'main',
            candidates: [
              { id: 'main', label: 'Main', metrics: { max_bus_load_pct: 12.1, total_frames: 10, max_wcrt_ms: 8.2, safety_spf_asil_b_to_d: 138, power_total_w: 85, ecu_comm_ports_used: 4, ecu_io_channels_used: 2, cost_total: null, cost_status: 'unknown' } },
              { id: 'opt_c', label: 'Option C', metrics: { max_bus_load_pct: 4.9, total_frames: 14, max_wcrt_ms: 6.1, safety_spf_asil_b_to_d: 90, power_total_w: 85, ecu_comm_ports_used: 6, ecu_io_channels_used: 2, cost_total: null, cost_status: 'unknown' } },
            ],
            comparisons: [{ baseline_id: 'main', candidate_id: 'opt_c', dimensions: { bus_load: { confidence: 'modeled', common_scope: [], added_scope: ['bus:motion'], removed_scope: [], drilldown: { contributing_entities: ['frm:m1'], inputs: {} } } } }],
            excluded_from_ranking: [{ dimension: 'cost', reason: "Cost is 'unknown' and excluded." }],
          },
          markdown: '# Trade-off',
        };
      }
      return {};
    });

    render(
      <AlternativesView
        project={baseProject}
        previewVariant="default"
        readOnly={false}
        request={request}
        onApplied={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('Option C MotionCANFD')).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Compare Selected/));
    await waitFor(() => expect(screen.getByTestId('tradeoff-comparison-matrix')).toBeInTheDocument());
    expect(screen.getAllByText(/unknown \(excluded from ranking\)/).length).toBeGreaterThan(0);
  });

  it('renders CommAdvancedView, DiagnosticsView, CybersecurityView, and Explorer 2.5.0 read-only views', async () => {
    const mockV08 = {
      pdu_nm: {
        modes: ['run', 'sleep'],
        by_mode: { run: [{ bus_id: 'bus:m', bus_name: 'Motion', bus_type: 'CAN_FD', mode: 'run', nominal_load_pct: 2.1, worst_case_load_pct: 8.4, active_pdu_count: 1, pdus: [] }], sleep: [] },
        nm_clusters: [],
        timeout_violations: [],
        sleep_violations: [],
      },
      soa_instances: {
        instances: [{ id: 'svci:m1', name: 'Motion1', service_ref: 'svc:motion', service_id: 4097, instance_id: 1, major_version: 1, minor_version: 0, provider_ecu_ref: 'ecu:adas', provider_endpoint_ref: 'ep:1', provider_endpoint: { id: 'ep:1', name: 'EP1', ecu_ref: 'ecu:adas', bus_ref: 'bus:eth', vlan_id: 10, protocol: 'UDP' as const, ip_address: '10.0.0.1', port: 30501 }, sd_offer: true, consumers: [] }],
        endpoints: [],
        instances_by_service: {},
        issues: [],
        summary: { service_count: 1, instance_count: 1, endpoint_count: 1, multi_instance_services: [], issue_count: 0 },
      },
      ethernet_qos: {
        flows: [],
        vlan_breakpoints: [],
        port_loads: [],
        queue_loads: [{ ecu_id: 'ecu:adas', port_name: 'eth1', pcp: 5, priority: 5, shaper: 'cbs', budget_mbps: 400, baseline_mbps: 200, with_ota_mbps: 500, delta_mbps: 300, baseline_util_pct: 50, with_ota_util_pct: 125, over_budget_baseline: false, over_budget_with_ota: true }],
        overloaded_ports: [],
        overloaded_queues: [],
        unassessed_checks: [{ flow_id: 'ethflow:1', flow_name: 'ADAS', time_sync_status: 'not_assessed', tsn_schedule_status: 'not_assessed', reason: 'Missing gPTP master' }],
        link_failures: [{ bus_id: 'bus:eth', bus_name: 'Eth', failed_link: 'link:1', reachability: { reachable: false, disconnected_members: ['ecu:esp'], affected_flows: [], activated_standby_links: [] }, recovery_latency: { recovery_ms: 12.5, recovery_status: 'modeled' as const } }],
        summary: { flow_count: 1, ota_flow_count: 1, vlan_breakpoint_count: 0, unassessed_count: 1, overloaded_port_count: 0, overloaded_queue_count: 1, link_failure_scenario_count: 1 },
      },
      diagnostics: {
        offline_only: true as const,
        services: [{ id: 'uds:clear', name: 'ClearDTC', sid: '0x14', required_sessions: ['extended'], required_security_level: 2, did_refs: [], dtc_refs: [], timeout_p2_ms: 50, timeout_p2_star_ms: 5000 }],
        paths: [{ id: 'dpath:1', name: 'Local BMS', access_kind: 'local' as const, requester_ecu_ref: 'ecu:gw', target_ecu_ref: 'ecu:esp', gateway_ecu_refs: [], transport: 'DoIP' as const, tx_address: '0x0E80', rx_address: '0x0E88', request_bus_refs: ['bus:eth'], response_bus_refs: ['bus:eth'], request_hops: [{ from_ecu: 'ecu:gw', to_ecu: 'ecu:esp', bus_ref: 'bus:eth', connected: true }], response_hops: [{ from_ecu: 'ecu:esp', to_ecu: 'ecu:gw', bus_ref: 'bus:eth', connected: true }], allowed_sessions: ['default'], authorized_security_level: 0, services: [], issue_count: 0 }],
        issues: [],
        summary: { service_count: 1, path_count: 1, local_path_count: 1, remote_path_count: 0, dual_access_targets: [], issue_count: 0 },
      },
      cybersecurity: {
        standard: 'ISO/SAE 21434',
        isolated_from_iso26262_safety: true,
        zones: [],
        trust_boundaries: [],
        access_rules: [],
        cyber_assets: [],
        data_flows: [{ id: 'dflow:1', name: 'E2EFlow', source_ref: 'ecu:adas', target_ref: 'ecu:esp', source_zones: [], target_zones: [], cross_zone: false, matched_rule_refs: [], crypto_authenticated: false, e2e_only: true, asset_refs: [] }],
        threat_scenarios: [],
        cybersecurity_goals: [],
        security_controls: [],
        idps_pipelines: [{ id: 'idps:1', name: 'Vehicle IDPS', sensor_ecu_refs: ['ecu:gw'], correlator_ecu_ref: 'ecu:sec', upload_ecu_ref: 'ecu:tbox', event_flow_refs: [], upload_flow_refs: ['dflow:up'], sensor_traces: [{ sensor_ecu_ref: 'ecu:gw', event_flow_refs: ['dflow:e1'], correlator_ecu_ref: 'ecu:sec', upload_flow_refs: ['dflow:up'], upload_ecu_ref: 'ecu:tbox', reaches_correlator: true, reaches_upload: true }], all_sensors_traced_end_to_end: true, upload_disconnect_impact: { disconnected_upload_flows: ['dflow:up'], impacted_sensors: ['ecu:gw'], impacted_assets: ['asset:1'], impacted_goals: ['csg:1'], impacted_objects: ['idps:1', 'ecu:gw'] } }],
        issues: [],
        summary: { zone_count: 0, boundary_count: 0, rule_count: 0, asset_count: 0, flow_count: 1, threat_count: 0, goal_count: 0, control_count: 0, idps_count: 1, issue_count: 0 },
      },
    };

    const req = vi.fn(async (m: string) => {
      if (m === 'analysis.pduNm') return mockV08.pdu_nm;
      if (m === 'analysis.soaInstances') return mockV08.soa_instances;
      if (m === 'analysis.ethernetQos') return mockV08.ethernet_qos;
      if (m === 'analysis.diagnostics') return mockV08.diagnostics;
      if (m === 'analysis.cybersecurity') return mockV08.cybersecurity;
      return {};
    });

    const { unmount } = render(
      <CommAdvancedView project={baseProject} previewVariant="default" readOnly={false} request={req} onApplied={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByText('not_assessed')).toBeInTheDocument());
    expect(screen.getByText('12.5 ms')).toBeInTheDocument();
    unmount();

    const d = render(<DiagnosticsView project={baseProject} previewVariant="default" request={req} />);
    await waitFor(() => expect(screen.getByText(/Offline Modeling & Validation Only/)).toBeInTheDocument());
    d.unmount();

    const c = render(<CybersecurityView project={baseProject} previewVariant="default" request={req} />);
    await waitFor(() => expect(screen.getByText(/E2E only \(NOT authentication\)/)).toBeInTheDocument());
    c.unmount();

    // Read-only Web Explorer 2.5.0 parity views
    const eq = render(<ExplorerQosView data={mockV08} />);
    expect(screen.getByTestId('explorer-qos-view')).toBeInTheDocument();
    eq.unmount();
    const ed = render(<ExplorerDiagnosticsView data={mockV08} />);
    expect(screen.getByTestId('explorer-diagnostics-view')).toBeInTheDocument();
    ed.unmount();
    const ec = render(<ExplorerCybersecurityView data={mockV08} />);
    expect(screen.getByTestId('explorer-cybersecurity-view')).toBeInTheDocument();
    ec.unmount();
  });
});
