import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagram, type Diagram, type Link, type Part } from './diagram';
import { PhysicalCanvas } from './PhysicalCanvas';
import { physicalLayout, portY } from './physicalLayout';
import { insert, readRoutes, rounded, route, segments, through } from './physicalRouting';

function ecu(id: string, ...ports: string[]): Part {
  const value = {
    ethernet_ports: ports.map((name) => ({ name, phy: '100BASE-T1', vlan_ids: [3] })),
    ethernet_switches: ports.length > 1 ? [{ name: 'sw', ports }] : [],
  };
  const owner = { kind: 'ecus', id, data: value, file: 'topology/ecus.yaml' };
  return { id, owner, title: 'Unit ' + id, kind: owner.kind, value };
}
function sample(): Diagram {
  const a = ecu('a', 'p1', 'p2'),
    b = ecu('b', 'in'),
    c = ecu('c', 'in');
  const owner = {
    kind: 'networks',
    id: 'rail',
    data: { bus_type: 'CAN_FD' },
    file: 'topology/bus.yaml',
  };
  const bus = { id: owner.id, owner, title: 'Rail', kind: owner.kind, value: owner.data };
  const eth = (target: Part, port: string): Link => ({
    id: port,
    source: a.id,
    target: target.id,
    label: '100 Mb/s',
    protocol: 'AUTOMOTIVE_ETHERNET',
    owner: { ...owner, id: port, kind: 'ethernet_links' },
    sourcePort: port,
    targetPort: 'in',
  });
  const drop = (n: Part): Link => ({
    id: 'tap-' + n.id,
    source: n.id,
    target: bus.id,
    label: 'CAN_FD',
    protocol: 'CAN_FD',
    owner,
    sourcePort: 'can_' + n.id,
  });
  return { nodes: [a, b, c, bus], edges: [eth(b, 'p1'), eth(c, 'p2'), drop(b), drop(c)] };
}

describe('Physical routing', () => {
  it('keeps unattached bus labels visible in an unfinished design', () => {
    const rows = ['CAN', 'LIN'].map((id) => ({
      id,
      file: 'buses.yaml',
      kind: 'networks',
      data: { bus_type: id },
    }));
    const layout = physicalLayout(diagram('Topology', rows), {}, {}, true, false, true);
    expect(layout.trunks).toHaveLength(2);
    expect(layout.byId.get('CAN')!.x).not.toBe(layout.byId.get('LIN')!.x);
  });

  it.each(['star', 'cascade'])('stacks local bus groups along a %s backbone', (mode) => {
    const star = mode === 'star';
    const central = star ? ecu('central', '1', '2', '3') : ecu('central', '1');
    const rows: Part['owner'][] = [central.owner];
    for (let i = 1; i <= 3; i++) {
      const zone = ecu('zone' + i, 'in', ...(!star && i < 3 ? ['out'] : []));
      rows.push(zone.owner, {
        kind: 'ethernet_links',
        id: 'ethernet' + i,
        file: 'links.yaml',
        data: {
          a: {
            ecu_ref: star || i === 1 ? central.id : 'zone' + (i - 1),
            port: star || i === 1 ? String(i) : 'out',
          },
          b: { ecu_ref: zone.id, port: 'in' },
          speed_mbps: 1000,
        },
      });
      for (const bus_type of ['CAN_FD', 'LIN']) {
        const peripheral = ecu(bus_type + i);
        rows.push(peripheral.owner, {
          kind: 'networks',
          id: 'bus' + bus_type + i,
          file: 'buses.yaml',
          data: { bus_type, nodes: [zone.id, peripheral.id] },
        });
      }
    }
    const { nodes, byId, trunks, cables } = physicalLayout(
      diagram('Topology', rows),
      {},
      {},
      true,
      false,
      true,
    );
    const zones = [1, 2, 3].map((i) => byId.get('zone' + i)!);
    expect(zones.every((n) => n.x === zones[0]!.x && n.x > byId.get('central')!.x)).toBe(true);
    expect(zones[0]!.y).toBeLessThan(zones[1]!.y);
    expect(zones[1]!.y).toBeLessThan(zones[2]!.y);
    expect(Math.max(...nodes.map((n) => n.x + n.width))).toBeLessThan(1400);
    expect(Math.max(...nodes.map((n) => n.y + n.height))).toBeLessThan(950);
    expect(trunks).toHaveLength(6);
    expect(cables).toHaveLength(15);
    for (const c of cables) {
      for (const [a, b] of segments(c.points)) {
        expect(nodes.some((n) => through(a, b, n))).toBe(false);
        expect(
          trunks.some(
            (t) => a.x > t.start.x && a.x < t.end.x && (a.y - t.start.y) * (b.y - t.start.y) < 0,
          ),
        ).toBe(false);
      }
    }
  });

  it('detours around obstacles, with rounded orthogonal corners', () => {
    const boxes = [
      { x: 45, y: -30, width: 35, height: 110 },
      { x: 120, y: -80, width: 35, height: 115 },
    ];
    const start = { x: 0, y: 0 },
      end = { x: 200, y: 0 };
    const path = route(start, end, [], boxes, []);
    expect(path[0]).toEqual(start);
    expect(path.at(-1)).toEqual(end);
    expect(rounded(path)).toContain(' Q ');
    for (const [a, b] of segments(path)) {
      expect(a.x === b.x || a.y === b.y).toBe(true);
      expect(boxes.some((box) => through(a, b, box))).toBe(false);
    }
  });

  it('avoids a coincident wire and inserts manual points in path order', () => {
    const a = { x: 0, y: 0 },
      b = { x: 350, y: 0 };
    const path = route(a, b, [], [], [[a, b]]);
    expect(path.length).toBeGreaterThan(2);
    const mid = { x: 180, y: 24 };
    const split = route(a, b, [mid], [], []);
    expect(insert(split, [mid], a)).toEqual([a, mid]);
    expect(insert(split, [mid], b)).toEqual([mid, b]);
  });

  it('draws independent PHY attachments and a shared horizontal CAN FD trunk', () => {
    const diagram = sample();
    const layout = physicalLayout(diagram, {}, {}, true, true, true);
    const { trunks, cables, byId } = layout;
    expect(trunks).toHaveLength(1);
    expect(trunks[0]!.start.y).toEqual(trunks[0]!.end.y);
    const source = byId.get('a')!;
    expect(cables[0]!.points[0]!.y).toBe(source.y + portY(source, 0));
    expect(cables[1]!.points[0]!.y).toBe(source.y + portY(source, 1));
    expect(cables.filter((c) => c.tap)).toHaveLength(2);
    for (const c of cables) {
      if (c.tap) expect(c.points.at(-1)!.y).toBe(trunks[0]!.start.y);
      for (const [p, q] of segments(c.points)) {
        expect(layout.nodes.some((n) => through(p, q, n))).toBe(false);
      }
    }
    const manual = { x: 290, y: -90 };
    const moved = physicalLayout(
      diagram,
      { a: { x: -40, y: 0 } },
      { p1: { points: [manual], locked: true } },
      false,
      false,
      false,
    );
    expect(moved.cables[0]!.points).toContainEqual(manual);
    expect(moved.cables[0]!.points[0]!.x).toEqual(-40 + source.width);
    expect(moved.cables.every((c) => !c.label)).toBe(true);
    expect(diagram).toEqual(sample());
  });

  it('keeps moved cards clear of the trunk and a locked wire', () => {
    const design = sample();
    design.nodes.push(ecu('obstacle'));
    const manual = { x: 470, y: 25 };
    const layout = physicalLayout(
      design,
      {
        a: { x: 0, y: 0 },
        b: { x: 710, y: 0 },
        c: { x: 710, y: 220 },
        obstacle: { x: 360, y: 0 },
        rail: { x: 310, y: 240 },
      },
      { p1: { points: [manual], locked: true } },
      true,
      true,
      true,
    );
    for (const { points } of layout.cables) {
      for (const [a, b] of segments(points)) {
        expect(a.x === b.x || a.y === b.y).toBe(true);
        expect(layout.nodes.filter((n) => through(a, b, n)).map((n) => n.part.id)).toEqual([]);
      }
    }
    const trunk = layout.trunks[0]!;
    expect(through(trunk.start, trunk.end, layout.byId.get('c')!)).toBe(false);
    expect(layout.cables[0]!.waypoints[0]).not.toEqual(manual);
  });
});

describe('Physical canvas tools', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });
  it('edits routes locally and preserves locks across auto layout and remounts', async () => {
    const props = {
      diagram: sample(),
      view: 'Topology' as const,
      readOnly: false,
      storage: 'test',
      selected: 'p1',
      showPorts: true,
      showSpeed: true,
      showIds: true,
      highlight: ['a'],
      errors: ['b'],
      edge: vi.fn(),
      pick: vi.fn(),
      link: vi.fn(),
      create: vi.fn(),
    };
    const { container, unmount } = render(<PhysicalCanvas {...props} />);
    const path = await screen.findByRole('button', { name: 'Select wire a to b' });
    expect(container.querySelectorAll('.part[title="a"] .source')).toHaveLength(1);
    expect(container.querySelectorAll('.part[title="a"] .ethernet-socket')).toHaveLength(2);
    expect(container.querySelectorAll('.physical-switch')).toHaveLength(1);
    expect(container.querySelector('.part[title="b"]')).toHaveClass('dim', 'error');
    fireEvent.click(path);
    expect(props.edge).toHaveBeenCalledWith(props.diagram.edges[0]);
    fireEvent.doubleClick(path, { clientX: 280, clientY: 25 });
    const key = 'physical-routes:test';
    expect(readRoutes(key).p1?.points).toHaveLength(1);
    fireEvent.click(screen.getByText('Lock route'));
    fireEvent.click(screen.getByText('Auto layout'));
    expect(readRoutes(key).p1?.locked).toBe(true);
    unmount();
    const reopened = render(<PhysicalCanvas {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select wire a to b' }));
    expect(screen.getByText('Reset route')).toBeDisabled();
    fireEvent.click(screen.getByText('Unlock route'));
    fireEvent.doubleClick(reopened.container.querySelector('.waypoint')!);
    expect(readRoutes(key)).toEqual({});
    expect(props.diagram).toEqual(sample());
  });
});
