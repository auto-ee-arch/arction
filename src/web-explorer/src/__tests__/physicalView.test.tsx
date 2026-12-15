import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CanvasEdgeInput } from '../components/ArchitectureCanvas';
import { PhysicalView } from '../components/PhysicalView';
import { computeSemanticDiff } from '../lib/diffEngine';
import type { EthernetLink, EthernetPort, GraphPayload } from '../types/graph';
import legacy from './fixtures/auto_headlight_poc/main/base_ev.json?raw';

vi.mock('../components/ArchitectureCanvas', () => ({
  ArchitectureCanvas: ({ edges }: { edges: CanvasEdgeInput[] }) => (
    <div>
      {edges.map((edge) => (
        <div key={edge.id} data-testid={edge.id} data-status={edge.diffStatus}>
          {edge.label}
        </div>
      ))}
    </div>
  ),
}));

function snapshot(speed?: 100 | 1000): GraphPayload {
  const payload = JSON.parse(legacy) as GraphPayload;
  if (!speed) return payload;
  const physical = payload.viewpoints.physical;
  const hub = physical.ecus[1]!;
  const peer = physical.ecus[2]!;
  const link: EthernetLink = {
    id: 'link:front',
    name: 'Front cable',
    description: '',
    asil: 'QM',
    req_refs: [],
    tags: [],
    variants: ['all'],
    speed_mbps: speed,
    harness_ref: null,
    a: { ecu_ref: hub.id, port: 'uplink' },
    b: { ecu_ref: peer.id, port: 'downlink' },
  };
  const phy = speed === 100 ? '100BASE-T1' : '1000BASE-T1';
  const port: EthernetPort = {
    name: 'uplink',
    speed_mbps: speed,
    phy,
    vlan_ids: [7],
    connector_id: 'conn:pair',
    pins: ['A', 'B'],
  };
  hub.ethernet_ports = [port, { ...port, name: 'spare', connector_id: null, pins: [] }];
  peer.ethernet_ports = [{ ...port, name: 'downlink', connector_id: null, pins: [] }];
  hub.ethernet_switches = [{ name: 'front_switch', ports: ['uplink', 'spare'], vlan_ids: [7] }];
  physical.ethernet_links = [link];
  physical.edges.push({
    id: link.id,
    kind: 'ethernet_link',
    source: hub.id,
    target: peer.id,
    label: `uplink · ${speed} Mbps · downlink`,
  });
  payload.entities[link.id] = {
    kind: 'ethernet_link',
    hash: String(speed),
    name: link.name,
    asil: link.asil,
    summary: { speed_mbps: speed },
  };
  const bus = physical.buses.find((b) => b.bus_type === 'CAN_FD')!;
  bus.controller_names = { [bus.nodes[0]!]: 'body_can' };
  return payload;
}

function view(payload: GraphPayload, basePayload: GraphPayload | null = null) {
  const onSelect = vi.fn();
  render(
    <PhysicalView
      snapshotId="head"
      payload={payload}
      basePayload={basePayload}
      diffResult={basePayload ? computeSemanticDiff(basePayload, payload) : null}
      selectedEntityId={payload.viewpoints.physical.ethernet_links?.[0]?.id ?? null}
      highlightedNodeIds={new Set()}
      highlightedEdgeIds={new Set()}
      traceActive={false}
      onSelectEntity={onSelect}
    />,
  );
  return onSelect;
}

describe('Static physical network view', () => {
  it('inspects T1 ports and embedded switches and selects a cable from either endpoint', () => {
    const payload = snapshot(1000);
    const onSelect = view(payload, snapshot(100));
    expect(screen.getByText('Embedded switch · front_switch')).toBeVisible();
    expect(screen.getByText('uplink, spare · VLAN 7')).toBeVisible();
    expect(screen.getByText('uplink · 1000BASE-T1')).toBeVisible();
    expect(screen.getByText('conn:pair · A · B')).toBeVisible();
    expect(screen.getByText('Unconnected')).toBeVisible();
    expect(screen.getByText('body_can · CAN_FD')).toBeVisible();
    expect(screen.getByTestId('link:front')).toHaveTextContent('uplink · 1000 Mbps · downlink');
    expect(screen.getByTestId('link:front')).toHaveAttribute('data-status', 'modified');
    fireEvent.click(screen.getByRole('button', { name: /1000 Mbps.*downlink/ }));
    expect(onSelect).toHaveBeenCalledWith('link:front');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'downlink' } });
    expect(screen.getByRole('button', { name: /1000 Mbps.*uplink/ })).toBeVisible();
  });

  it('shows added cables even when neither ECU was added', () => {
    view(snapshot(100), snapshot());
    expect(screen.getByTestId('link:front')).toHaveAttribute('data-status', 'added');
  });

  it('preserves removed links in comparison and accepts older snapshots without port data', () => {
    view(snapshot(), snapshot(100));
    expect(screen.getByTestId('removed::link:front')).toHaveAttribute('data-status', 'removed');
    expect(screen.queryByText(/Ethernet ports/)).toBeNull();
    expect(screen.getByText(/ECU Pinout Inspector/)).toBeVisible();
  });
});
