import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HashRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FunctionalView } from '../components/FunctionalView';
import { OverviewView } from '../components/OverviewView';
import { PhysicalView } from '../components/PhysicalView';
import { TraceabilityMatrix } from '../components/TraceabilityMatrix';
import { clearDataCache } from '../lib/dataLoader';
import { clearLayoutCache } from '../lib/elkLayout';
import {
  buildOverviewRowsFromPayload,
  buildPhysicalDiagramFromPayload,
  mapStudioViewToExplorer,
} from '../lib/studioAdapters';
import type { GraphPayload } from '../types/graph';

beforeAll(() => {
  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  if (typeof window.HTMLElement !== 'undefined') {
    Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      value: 1440,
    });
    Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      value: 900,
    });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
  }
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m11 = 1;
        m22 = 1;
        m41 = 0;
        m42 = 0;
      },
    );
  }
});

afterEach(() => {
  clearDataCache();
  clearLayoutCache();
  vi.restoreAllMocks();
});

function buildSchema12Payload(): GraphPayload {
  return {
    meta: {
      schema_version: '2.1',
      project_schema_version: '1.2',
      design_scope: 'vehicle_ee',
      architecture_scope: {
        requirements: 'required',
        functional_architecture: 'required',
        software_deployment: 'required',
        communication_architecture: 'required',
        physical_network: 'required',
        power_architecture: 'required',
        hardware_io: 'required',
      },
      project_name: 'Zonal EV Reference (Schema 1.2)',
      description: 'Canonical Schema 1.2 Zonal EV architecture.',
      dataset: 'zonal_ev_reference_schema_1_2',
      release: 'main',
      variant: 'base_ev',
      counts: {
        requirements: 2,
        functions: 2,
        components: 1,
        chains: 1,
        signals: 0,
        frames: 0,
        services: 1,
        ecus: 2,
        ethernet_links: 1,
        buses: 1,
        power_domains: 1,
        fuse_channels: 1,
        allocations: 1,
        io_allocations: 1,
        comm_bindings: 1,
        routings: 0,
        pinouts: 0,
      },
    },
    readiness: {
      coverage: [
        {
          key: 'physical_network',
          status: 'passed',
          scope: 'Backbone Ethernet',
          detail: 'Normal Ethernet reachability checked for all members in this VLAN.',
          refs: ['bus:backbone_eth'],
        },
        {
          key: 'hardware_io',
          status: 'passed',
          scope: 'hardware I/O',
          detail: 'All hardware I/O ports allocated.',
          refs: ['alloc:brake_pedal_ai'],
        },
      ],
      release_blockers: [],
    },
    architecture_resources: {
      power: {
        status: 'passed',
        findings: [],
        modes: {
          typical: {
            normal: {
              unknown: [],
              resources: [
                { id: 'pwr:ch1', kind: 'channel', usage_w: 45, capacity_w: 120, utilization: 0.375 },
              ],
            },
            failures: [],
          },
        },
      },
      hardware_io: {
        status: 'passed',
        findings: [],
        unallocated_ports: [],
        inventory: [{ ecu_ref: 'ecu:zcu_front', channel_type: 'AI', used: 1, total: 4, available: 3 }],
        channels: [{ ecu_ref: 'ecu:zcu_front', name: 'ai_bank_0', channel_type: 'AI', used: 1, capacity: 4 }],
      },
    },
    viewpoints: {
      functional: {
        nodes: [
          {
            id: 'comp:brake_ctrl',
            name: 'BrakeController',
            description: 'Computes brake target.',
            asil: 'ASIL_D',
            period_ms: 10,
            allocated_ecu: 'ecu:hpc_central',
            partition: 'safety_part',
            partition_asil: 'ASIL_D',
            allocations: [
              {
                id: 'alloc:sw_brake',
                ecu_ref: 'ecu:hpc_central',
                partition: 'safety_part',
                partition_asil: 'ASIL_D',
                core: 'core0',
              },
            ],
            inputs: [],
            outputs: [],
            req_refs: ['req:brake_redundancy'],
            tags: [],
          },
        ],
        edges: [],
        chains: [
          {
            id: 'fc:brake_by_wire',
            name: 'BrakeByWire',
            description: 'Pedal to caliper chain',
            asil: 'ASIL_D',
            e2e_latency_budget_ms: 20,
            computed_latency_ms: 10,
            latency_margin_ms: 10,
            latency_status: 'ok',
            breakdown: [],
            active_in_standby: false,
            safety_goal_ref: null,
            req_refs: ['req:brake_redundancy'],
            steps: [],
          },
        ],
        functions: [
          {
            id: 'fn:braking',
            name: 'Vehicle Braking',
            description: 'Top-level braking function.',
            parent_ref: null,
            asil: 'ASIL_D',
            component_refs: [],
            req_refs: ['req:brake_redundancy'],
            tags: [],
          },
          {
            id: 'fn:brake_control',
            name: 'Brake Force Control',
            description: 'Computes wheel brake torque.',
            parent_ref: 'fn:braking',
            asil: 'ASIL_D',
            component_refs: ['comp:brake_ctrl'],
            req_refs: ['req:brake_redundancy'],
            tags: [],
          },
        ],
      },
      network: {
        buses: [
          {
            id: 'bus:backbone_eth',
            name: 'Backbone Ethernet',
            description: '1000BASE-T1 backbone',
            bus_type: 'AUTOMOTIVE_ETHERNET',
            bitrate_kbps: 1000000,
            data_bitrate_kbps: null,
            vlan_id: 10,
            wake_capable: false,
            load_percent: 0,
            warn_threshold_pct: 70,
            error_threshold_pct: 85,
            status: 'ok',
            frame_count: 0,
            service_count: 1,
            nodes: ['ecu:hpc_central', 'ecu:zcu_front'],
          },
        ],
        frames: [],
        services: [],
        routings: [],
        nodes: [],
        edges: [],
      },
      physical: {
        ecus: [
          {
            id: 'ecu:hpc_central',
            name: 'Central HPC',
            description: '',
            ecu_type: 'CENTRAL_COMPUTE',
            asil_capability: 'ASIL_D',
            os_platform: 'AUTOSAR_AP',
            wake_capable: true,
            ip_address: '10.10.0.1',
            power_in: null,
            req_refs: [],
            allocated_components: ['comp:brake_ctrl'],
            connectors: [],
            ethernet_ports: [
              {
                name: 'eth0',
                speed_mbps: 1000,
                phy: '1000BASE-T1',
                vlan_ids: [10],
                connector_id: null,
                pins: [],
              },
            ],
            ethernet_switches: [{ name: 'hpc_sw', ports: ['eth0'], vlan_ids: [10] }],
          },
          {
            id: 'ecu:zcu_front',
            name: 'Front Zone Controller',
            description: '',
            ecu_type: 'ZONE_CONTROLLER',
            asil_capability: 'ASIL_D',
            os_platform: 'AUTOSAR_CP',
            wake_capable: true,
            ip_address: '10.10.0.2',
            power_in: null,
            hardware_channels: [{ name: 'ai_bank_0', channel_type: 'AI', capacity: 4 }],
            req_refs: [],
            allocated_components: [],
            connectors: [],
            ethernet_ports: [
              {
                name: 'uplink0',
                speed_mbps: 1000,
                phy: '1000BASE-T1',
                vlan_ids: [10],
                connector_id: null,
                pins: [],
              },
            ],
            ethernet_switches: [],
          },
        ],
        buses: [
          {
            id: 'bus:backbone_eth',
            name: 'Backbone Ethernet',
            bus_type: 'AUTOMOTIVE_ETHERNET',
            bitrate_kbps: 1000000,
            data_bitrate_kbps: null,
            vlan_id: 10,
            wake_capable: false,
            nodes: ['ecu:hpc_central', 'ecu:zcu_front'],
          },
        ],
        ethernet_links: [
          {
            id: 'link:hpc_zcu_primary',
            name: 'Primary Backbone Link',
            description: '',
            asil: 'ASIL_D',
            req_refs: [],
            tags: [],
            variants: ['all'],
            speed_mbps: 1000,
            harness_ref: null,
            a: { ecu_ref: 'ecu:hpc_central', port: 'eth0' },
            b: { ecu_ref: 'ecu:zcu_front', port: 'uplink0' },
          },
        ],
        io_allocations: [
          {
            id: 'alloc:brake_pedal_ai',
            name: 'Brake Pedal AI',
            port_ref: 'comp:brake_ctrl.in.pedal',
            ecu_ref: 'ecu:zcu_front',
            channel: 'ai_bank_0',
            channel_type: 'AI',
          },
        ],
        nodes: [
          {
            id: 'ecu:hpc_central',
            kind: 'ecu',
            name: 'Central HPC',
            asil: 'ASIL_D',
            ecu_type: 'CENTRAL_COMPUTE',
            wake_capable: true,
          },
          {
            id: 'ecu:zcu_front',
            kind: 'ecu',
            name: 'Front Zone Controller',
            asil: 'ASIL_D',
            ecu_type: 'ZONE_CONTROLLER',
            wake_capable: true,
          },
        ],
        edges: [
          {
            id: 'link:hpc_zcu_primary',
            kind: 'ethernet_link',
            source: 'ecu:hpc_central',
            target: 'ecu:zcu_front',
            label: 'eth0 · 1000 Mbps · uplink0',
          },
        ],
      },
      power: { power_domains: [], nodes: [], edges: [] },
    },
    traceability: {
      forward: {},
      backward: {},
      requirements_matrix: [
        {
          req_id: 'req:brake_redundancy',
          title: 'Redundant Brake Communication',
          asil: 'ASIL_D',
          status: 'approved',
          source: 'SYS.2',
          elements: ['fn:brake_control', 'comp:brake_ctrl'],
          artifacts: ['arxml/zonal.arxml'],
          fmea_rows: [],
          relations: {
            parents: ['req:vehicle_safety'],
            derived: ['comp:brake_ctrl'],
            deployment: ['ecu:hpc_central'],
            communication: ['bus:backbone_eth'],
          },
        },
      ],
    },
    search_index: [],
    drc_summary: { error_count: 0, warning_count: 0, findings: [] },
    locations: {},
    entities: {},
  };
}

describe('Web Explorer <-> Desktop Studio deep unification (Option B)', () => {
  it('adapts GraphPayload cleanly into Studio rows and physical diagram', () => {
    const payload = buildSchema12Payload();
    const rows = buildOverviewRowsFromPayload(payload);
    expect(rows.some((r) => r.kind === 'ecus' && r.id === 'ecu:hpc_central')).toBe(true);
    expect(rows.some((r) => r.kind === 'ethernet_links' && r.id === 'link:hpc_zcu_primary')).toBe(true);
    expect(rows.some((r) => r.kind === 'io_allocations' && r.id === 'alloc:brake_pedal_ai')).toBe(true);

    const phys = buildPhysicalDiagramFromPayload(payload);
    expect(phys.nodes).toHaveLength(2);
    expect(phys.edges).toHaveLength(1);
    expect(phys.edges[0]?.sourcePort).toBe('eth0');
    expect(phys.edges[0]?.targetPort).toBe('uplink0');

    expect(mapStudioViewToExplorer('Requirements')).toBe('traceability');
    expect(mapStudioViewToExplorer('Hardware I/O')).toBe('physical');
    expect(mapStudioViewToExplorer('Power')).toBe('power');
  });

  it('renders Studio ArchitectureOverview & ValidationCoverage inside OverviewView', () => {
    const payload = buildSchema12Payload();
    const onNavigate = vi.fn();
    const onTrace = vi.fn();
    const onJump = vi.fn();

    render(
      <OverviewView
        payload={payload}
        onNavigateViewpoint={onNavigate}
        onOpenTraceability={onTrace}
        onJumpToEntity={onJump}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Architecture Overview' })).toBeInTheDocument();
    expect(screen.getByText('Backbone Ethernet')).toBeInTheDocument();
    expect(screen.getByText('No blockers reported.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Requirements' }));
    expect(onTrace).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Physical networks' }));
    expect(onNavigate).toHaveBeenCalledWith('physical');

    fireEvent.click(screen.getByRole('button', { name: 'bus:backbone_eth' }));
    expect(onJump).toHaveBeenCalledWith('bus:backbone_eth');
  });

  it('hosts Studio PhysicalCanvas and Hardware I/O Report inside PhysicalView', () => {
    const payload = buildSchema12Payload();
    const onSelect = vi.fn();

    render(
      <PhysicalView
        snapshotId="zonal:main:base_ev"
        payload={payload}
        basePayload={null}
        diffResult={null}
        selectedEntityId={null}
        highlightedNodeIds={new Set()}
        highlightedEdgeIds={new Set()}
        traceActive={false}
        onSelectEntity={onSelect}
      />,
    );

    expect(screen.getByRole('button', { name: 'Studio Topology' })).toBeInTheDocument();
    expect(screen.getByText('Switch · hpc_sw')).toBeInTheDocument();
    expect(screen.getByText('Read-only preview')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Hardware I/O Report' }));
    expect(screen.getByRole('heading', { name: 'Hardware I/O' })).toBeInTheDocument();
    expect(screen.getByText('1 / 4 / 3')).toBeInTheDocument();
  });

  it('renders hierarchical Functional Decomposition in FunctionalView and jumps to implementing components', () => {
    const payload = buildSchema12Payload();
    const onSelectEntity = vi.fn();

    render(
      <FunctionalView
        snapshotId="zonal:main:base_ev"
        payload={payload}
        basePayload={null}
        diffResult={null}
        selectedEntityId={null}
        activeChainId={null}
        highlightedNodeIds={new Set()}
        highlightedEdgeIds={new Set()}
        traceActive={false}
        onSelectEntity={onSelectEntity}
        onSelectChain={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Functions (2)' }));
    expect(screen.getByText('Vehicle Braking')).toBeInTheDocument();
    expect(screen.getByText('Brake Force Control')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'comp:brake_ctrl' }));
    expect(onSelectEntity).toHaveBeenCalledWith('comp:brake_ctrl');
  });

  it('renders ADR 0023 categorized traceability relations inside TraceabilityMatrix', () => {
    const payload = buildSchema12Payload();
    const onJump = vi.fn();
    const onClose = vi.fn();

    render(
      <TraceabilityMatrix payload={payload} onClose={onClose} onJumpToEntity={onJump} />,
    );

    expect(screen.getByText('Parent:')).toBeInTheDocument();
    expect(screen.getByText('Deploy:')).toBeInTheDocument();
    expect(screen.getByText('Comm:')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'ecu:hpc_central' }));
    expect(onJump).toHaveBeenCalledWith('ecu:hpc_central');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('navigates the full SPA across Overview, Functional, Physical Studio Canvas, Power, and Traceability', async () => {
    const payload = buildSchema12Payload();
    payload.network_analysis = {
      'bus:backbone_eth': {
        network_id: 'bus:backbone_eth',
        assessed: true,
        scenarios: [
          { failed_link: null, disconnected_members: [], activated_standby_links: [] },
          {
            failed_link: 'link:hpc_zcu_primary',
            disconnected_members: [],
            activated_standby_links: ['link:hpc_zcu_backup'],
          },
        ],
        loop_links: [],
        configuration_errors: [],
      },
    };
    const manifest = {
      schema_version: '2.1',
      generated_from: {
        project_name: payload.meta.project_name,
        source_dir: 'zonal_ev_1_2',
      },
      default_snapshot_id: 'zonal_ev_reference_schema_1_2:main:base_ev',
      datasets: [
        {
          id: 'zonal_ev_reference_schema_1_2',
          label: payload.meta.project_name,
          description: payload.meta.description,
          releases: ['main'],
          variants: ['base_ev'],
        },
      ],
      snapshots: [
        {
          id: 'zonal_ev_reference_schema_1_2:main:base_ev',
          dataset: 'zonal_ev_reference_schema_1_2',
          dataset_label: payload.meta.project_name,
          release: 'main',
          variant: 'base_ev',
          path: 'zonal_ev_reference_schema_1_2/main/base_ev.json',
          counts: payload.meta.counts,
          is_default: true,
        },
      ],
    };

    const files: Record<string, string> = {
      'manifest.json': JSON.stringify(manifest),
      'zonal_ev_reference_schema_1_2/main/base_ev.json': JSON.stringify(payload),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const rawUrl = typeof input === 'string' ? input : input.toString();
        const marker = '/data/';
        const idx = rawUrl.indexOf(marker);
        const rel = idx >= 0 ? rawUrl.slice(idx + marker.length) : rawUrl.replace(/^\/+/, '');
        const body = files[rel];
        return body
          ? new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
          : new Response('Not Found', { status: 404 });
      }),
    );

    window.location.hash = '#/';
    render(
      <HashRouter>
        <App />
      </HashRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Project 1\.2/)).toBeInTheDocument();
    });

    // Overview tab
    fireEvent.click(screen.getByRole('tab', { name: /Overview/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Architecture Overview' })).toBeInTheDocument();
    });

    // Physical & Hardware I/O tab (Studio PhysicalCanvas + Hardware I/O Report)
    fireEvent.click(screen.getByRole('tab', { name: /Physical & Hardware I\/O/i }));
    await waitFor(() => {
      expect(screen.getByText('Switch · hpc_sw')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Hardware I/O Report' }));
    expect(screen.getByText('1 / 4 / 3')).toBeInTheDocument();

    // Power Architecture tab (Schema 1.2 operating-mode wattage report)
    fireEvent.click(screen.getByRole('tab', { name: /Power Architecture/i }));
    await waitFor(() => {
      expect(screen.getByText('Normal supply budget (watts)')).toBeInTheDocument();
    });

    // Network & Signal Matrix -> Ethernet Analysis sub-tab -> jump to Physical on link click
    fireEvent.click(screen.getByRole('tab', { name: /Network & Signal Matrix/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Ethernet Analysis' }));
    expect(screen.getByText(/link:hpc_zcu_primary unavailable/)).toBeInTheDocument();
  });
});
