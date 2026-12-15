import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ArchitectureOverview } from '../studio/ArchitectureOverview';
import { uniqueId } from '../studio/ids';
import { domains } from '../studio/networkViews';
import { ResourceReports, type ArchitectureResourceReport } from '../studio/ResourceReports';
import { Traceability } from '../studio/Traceability';
import type { Row } from '../studio/model';

describe('Phase 4 Studio & Schema 1.2 UI conformance', () => {
  it('generates alloc: prefix for io_allocations in uniqueId', () => {
    const id = uniqueId('io_allocations', 'Temp Sensor Input', new Set());
    expect(id).toBe('alloc:temp_sensor_input');
  });

  it('displays architecture_scope applicability in ArchitectureOverview', () => {
    render(
      <ArchitectureOverview
        rows={[]}
        project="ZonalEV"
        schema="1.2"
        architectureScope={{
          requirements: 'required',
          power_architecture: 'optional',
          hardware_io: 'not_applicable',
        }}
      />,
    );
    expect(screen.getByText(/Required · No objects/)).toBeInTheDocument();
    expect(screen.getByText(/Optional · No objects/)).toBeInTheDocument();
    expect(screen.getByText(/Out of scope · No objects/)).toBeInTheDocument();
  });

  it('renders utilization, N/A for null capacity, section split, and compatibility reasons', () => {
    const report: ArchitectureResourceReport = {
      power: {
        status: 'passed',
        findings: [],
        modes: {
          typical: {
            normal: {
              unknown: [],
              resources: [
                { kind: 'channel', id: 'pwr:f1', usage_w: 30, capacity_w: 60, utilization: 0.5 },
                { kind: 'domain', id: 'pwr:d1', usage_w: 30, capacity_w: null, utilization: null },
              ],
            },
            failures: [],
          },
        },
      },
      hardware_io: {
        status: 'not_assessed',
        findings: [],
        unallocated_ports: ['comp:c.in.p'],
        inventory: [{ ecu_ref: 'ecu:a', channel_type: 'AI', used: 0, total: 2, available: 2 }],
        channels: [{ ecu_ref: 'ecu:a', name: 'ai1', channel_type: 'AI', used: 0, capacity: 2 }],
        recommendations: [
          {
            port_ref: 'comp:c.in.p',
            channel_type: 'AI',
            candidates: [{ ecu_ref: 'ecu:a', channel: 'ai1', reason: 'Deployed ECU has free AI slot' }],
          },
        ],
      },
    };
    const { rerender } = render(<ResourceReports report={report} section="power" />);
    expect(screen.getByText('50.0%')).toBeInTheDocument();
    expect(screen.getByText('N/A')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Hardware I/O' })).toBeNull();

    rerender(<ResourceReports report={report} section="hardware_io" />);
    expect(screen.queryByRole('heading', { name: 'Power architecture' })).toBeNull();
    expect(screen.getByText('Deployed ECU has free AI slot')).toBeInTheDocument();
    expect(screen.getByText('0 / 2 / 2')).toBeInTheDocument();
  });

  it('renders unified backend trace_index in Traceability when provided', () => {
    const rows: Row[] = [
      { id: 'req:r1', kind: 'requirements', file: 'requirements/r.yaml', data: { id: 'req:r1', title: 'R1' } },
      { id: 'alloc:io1', kind: 'io_allocations', file: 'deployment/io.yaml', data: { id: 'alloc:io1', port_ref: 'comp:c.in.p', ecu_ref: 'ecu:a' } },
    ];
    render(
      <Traceability
        rows={rows}
        selected="req:r1"
        pick={vi.fn()}
        nativeSchema
        traceIndex={{
          'req:r1': {
            parents: [],
            children: [],
            direct: [{ id: 'alloc:io1', kind: 'io_allocation', file: 'deployment/io.yaml', line: 3 }],
            derived: [],
            deployment: [{ id: 'ecu:a', kind: 'ecu', file: 'topology/ecu.yaml', line: 2 }],
            communication: [],
          },
        }}
      />,
    );
    expect(screen.getByRole('region', { name: 'Unified requirement traceability' })).toBeInTheDocument();
    expect(screen.getByText('Explicit references (1)')).toBeInTheDocument();
    expect(screen.getByText('Deployment impact (1)')).toBeInTheDocument();
    expect(screen.getByText(/deployment\/io\.yaml:3/)).toBeInTheDocument();
  });

  it('excludes standby_link_refs and logical-stage networks from active forwarding in networkViews', () => {
    const rows: Row[] = [
      {
        id: 'ecu:a',
        kind: 'ecus',
        file: 't.yaml',
        data: { id: 'ecu:a', ethernet_ports: [{ name: 'p1', vlan_ids: [10] }] },
      },
      {
        id: 'ecu:b',
        kind: 'ecus',
        file: 't.yaml',
        data: { id: 'ecu:b', ethernet_ports: [{ name: 'p1', vlan_ids: [10] }] },
      },
      {
        id: 'link:standby',
        kind: 'ethernet_links',
        file: 't.yaml',
        data: { id: 'link:standby', a: { ecu_ref: 'ecu:a', port: 'p1' }, b: { ecu_ref: 'ecu:b', port: 'p1' } },
      },
      {
        id: 'bus:eth',
        kind: 'networks',
        file: 't.yaml',
        data: {
          id: 'bus:eth',
          bus_type: 'AUTOMOTIVE_ETHERNET',
          vlan_id: 10,
          modeling_stage: 'physical',
          nodes: ['ecu:a', 'ecu:b'],
          standby_link_refs: ['link:standby'],
        },
      },
    ];
    const index = domains(rows);
    expect(index.get('bus:eth')?.mapped).toBe(false);
  });
});
