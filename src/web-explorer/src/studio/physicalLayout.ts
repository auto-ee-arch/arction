import type { Diagram, Link, Part } from './diagram';
import type { Data } from './model';
import {
  freePoint,
  route,
  segments,
  through,
  type Box,
  type Point,
  type Routes,
  type Segment,
} from './physicalRouting';

export type Device = Box & {
  part: Part;
  ports: Data[];
  switches: Data[];
  controllers: Link[];
  header: number;
  pitch: number;
};
export type Trunk = { part: Part; start: Point; end: Point; stem: Point[] };
export type Cable = { link: Link; points: Point[]; waypoints: Point[]; label?: Box; tap: boolean };

const entries = (items: unknown): Data[] =>
  Array.isArray(items) ? items.filter((v) => v && typeof v === 'object') : [];
const bus = (node: Device) => node.part.kind === 'networks';
const id = (node: Device) => node.part.id;
const center = (node: Device) => node.x + node.width / 2;
const compare = (a: Device, b: Device) => id(a).localeCompare(id(b));

function device(part: Part, edges: Link[], showPorts: boolean, showIds: boolean): Device {
  const ports = entries(part.value.ethernet_ports);
  const switches = entries(part.value.ethernet_switches);
  const controllers = edges.filter(
    (e) => e.source === part.id && e.protocol !== 'AUTOMOTIVE_ETHERNET',
  );
  const pitch = showPorts ? 26 : 9;
  const header = (showIds ? 72 : 54) + switches.length * 24;
  const height = header + pitch * ports.length + (showPorts && controllers.length ? 28 : 0) + 10;
  return {
    part,
    ports,
    switches,
    controllers,
    header,
    pitch,
    x: 0,
    y: 0,
    width: part.kind === 'networks' ? 196 : Math.max(220, controllers.length * 76),
    height: part.kind === 'networks' ? (showIds ? 72 : 54) : height,
  };
}

export const portY = (node: Device, index: number) => node.header + (index + 0.5) * node.pitch;
export const tapX = (node: Device, index: number) =>
  (node.width * (index + 0.5)) / Math.max(node.controllers.length, 1);

/** Nodes that share a bus form a shelf with one horizontal rail per bus. */
function shelf(group: Device[]) {
  const ecus = group
    .filter((n) => !bus(n))
    .sort((a, b) => b.ports.length - a.ports.length || compare(a, b));
  const buses = group.filter(bus).sort(compare);
  const height = Math.max(0, ...ecus.map((n) => n.height));
  let x = buses.length ? 192 : 0;
  for (const n of ecus) {
    n.x = x;
    n.y = height - n.height;
    x += n.width + 90;
  }
  let y = height;
  for (const n of buses) {
    n.y = y + (ecus.length ? 20 : 0);
    y = n.y + n.height + 8;
  }
  return {
    group,
    neighbors: new Set<number>(),
    width: Math.max(x - 90, buses.length ? 270 : 0),
    height: y,
  };
}

type Shelf = ReturnType<typeof shelf>;

/** Place local networks in rows along the Ethernet backbone. The port closest
 * to the peripherals gets the shortest rail, keeping drops from crossing. */
function mixedRows(shelves: Shelf[], component: number[], top: number) {
  const hubs = component.filter((i) => !shelves[i]!.group.some(bus));
  const rows = component.filter((i) => shelves[i]!.group.some(bus));
  const first = hubs.find((i) =>
    shelves[i]!.group.some((n) => n.part.value.ecu_type === 'CENTRAL_COMPUTE'),
  );
  const order = new Set([first ?? hubs[0] ?? rows[0]!]);
  for (const i of order) for (const peer of shelves[i]!.neighbors) order.add(peer);
  const left = Math.max(0, ...hubs.map((i) => shelves[i]!.width + 144));
  const midpoints = new Map<number, number>();
  let y = top;
  for (const i of order) {
    if (!rows.includes(i)) continue;
    const group = shelves[i]!.group;
    const ecus = group.filter((n) => !bus(n));
    const controller = ecus.find((n) => n.ports.length) ?? ecus[0]!;
    const priority = (n: Device) => controller.controllers.findIndex((e) => e.target === id(n));
    const rails = group.filter(bus).sort((a, b) => priority(b) - priority(a) || compare(a, b));
    const rank = (n: Device) =>
      rails.findIndex((b) => n.controllers.some((e) => e.target === id(b)));
    const peripherals = ecus
      .filter((n) => n !== controller)
      .sort((a, b) => rank(a) - rank(b) || compare(a, b));
    const base = y + Math.max(...ecus.map((n) => n.height));
    controller.x = left;
    controller.y = base - controller.height;
    midpoints.set(i, controller.y + controller.height / 2);
    let x = left + controller.width + 36;
    y = base + 10;
    for (const rail of rails) {
      rail.x = x;
      rail.y = y;
      y += rail.height + 8;
    }
    x += rails[0]!.width + 36;
    for (const n of peripherals) {
      n.x = x;
      n.y = base - n.height;
      x += n.width + 36;
    }
    y += 24;
  }
  // Align a single uplink with its first controller. Center a star on its leaves.
  let previous = top;
  for (const i of hubs) {
    const hub = shelves[i]!.group[0]!;
    const neighbors = [...shelves[i]!.neighbors]
      .filter((j) => midpoints.has(j))
      .map((j) => midpoints.get(j)!);
    const centerY = neighbors.length
      ? neighbors.reduce((a, b) => a + b) / neighbors.length
      : previous;
    hub.y = Math.max(previous, centerY - hub.height / 2);
    previous = hub.y + hub.height + 36;
  }
  return Math.max(y, previous);
}

function arrange(nodes: Device[], edges: Link[]) {
  const byId = new Map(nodes.map((n) => [id(n), n]));
  const neighbors = new Map(nodes.map((n) => [n, new Set<Device>()]));
  for (const e of edges) {
    const a = byId.get(e.source),
      b = byId.get(e.target);
    if (a && b && bus(b)) {
      neighbors.get(a)!.add(b);
      neighbors.get(b)!.add(a);
    }
  }
  const index = new Map<string, number>();
  const shelves: Shelf[] = [];
  for (const n of [...nodes].sort(compare)) {
    if (index.has(id(n))) continue;
    const set = new Set([n]);
    for (const next of set) {
      index.set(id(next), shelves.length);
      for (const member of neighbors.get(next)!) set.add(member);
    }
    shelves.push(shelf([...set]));
  }
  for (const e of edges) {
    const a = index.get(e.source),
      b = index.get(e.target);
    if (a != null && b != null && a !== b) {
      shelves[a]!.neighbors.add(b);
      shelves[b]!.neighbors.add(a);
    }
  }

  // Center each Ethernet layer on its neighbors. An embedded switch or
  // high-degree device forms the root of a star or a cascade.
  const rank = (s: (typeof shelves)[number]) =>
    s.neighbors.size * 10 + Number(s.group.some((n) => n.switches.length));
  const pending = new Set(
    shelves.map((_, i) => i).sort((a, b) => rank(shelves[b]!) - rank(shelves[a]!)),
  );
  let top = 0;
  for (const root of pending) {
    pending.delete(root);
    const layers = [[root]];
    if (!shelves[root]!.neighbors.size && shelves[root]!.group.length === 1) {
      for (const i of pending) {
        if (layers.length >= 3 || shelves[i]!.group.length !== 1) break;
        pending.delete(i);
        layers.push([i]);
      }
    } else {
      for (const layer of layers) {
        const next: number[] = [];
        for (const i of layer)
          for (const j of shelves[i]!.neighbors) if (pending.delete(j)) next.push(j);
        if (next.length) layers.push(next);
      }
    }
    const component = layers.flat();
    if (
      component.every((i) => shelves[i]!.group.some((n) => !bus(n))) &&
      component.filter((i) => shelves[i]!.group.some(bus)).length > 1
    ) {
      top = mixedRows(shelves, component, top);
      continue;
    }
    const heights = layers.map((layer) =>
      layer.reduce((sum, i) => sum + shelves[i]!.height + 70, 0),
    );
    const max = Math.max(...heights);
    let x = 0;
    layers.forEach((layer, li) => {
      let y = top + (max - heights[li]!) / 2;
      for (const i of layer) {
        const s = shelves[i]!;
        for (const n of s.group) {
          n.x += x;
          n.y += y;
        }
        y += s.height + 70;
      }
      x += Math.max(...layer.map((i) => shelves[i]!.width)) + 148;
    });
    top += max;
  }
}

export function portSide(node: Device, neighbor?: Device) {
  if (neighbor?.controllers.length && node.controllers.length && node.x === neighbor.x) return -1;
  return neighbor && center(neighbor) < center(node) ? -1 : 1;
}

function terminal(n: Device, peer: Device, lead: number, port?: string): [Point, Point] {
  const i = n.ports.findIndex((p) => p.name === port);
  const side = portSide(n, peer);
  const x = n.x + (side === -1 ? 0 : n.width);
  const y = n.y + (i >= 0 ? portY(n, i) : 26);
  return [
    { x, y },
    { x: x + side * lead, y },
  ];
}

/** The bus is always a single horizontal segment. Move the rail clear of
 * manually placed devices, keeping the bus label at the user's position. */
function railHeight(n: Device, min: number, max: number, nodes: Device[], trunks: Trunk[]) {
  const ideal = n.y + n.height / 2;
  const blocked = nodes
    .filter((b) => b !== n && b.x - 12 < max && b.x + b.width + 12 > min)
    .map((b) => [b.y - 30, b.y + b.height + 30] as const);
  for (const t of trunks) {
    if (t.start.x < max && t.end.x > min) blocked.push([t.start.y - 20, t.start.y + 20]);
  }
  const candidates = [ideal, ...blocked.flat()].sort(
    (a, b) => Math.abs(a - ideal) - Math.abs(b - ideal),
  );
  return candidates.find((y) => blocked.every(([a, b]) => y <= a || y >= b)) ?? ideal;
}

function labelPosition(path: Segment[], label: string, obstacles: Box[], drawn: Segment[]) {
  const width = Math.max(54, 16 + 6.6 * label.length);
  for (const [a, b] of path) {
    if (a.y !== b.y || Math.abs(a.x - b.x) < width + 10) continue;
    const rect = { x: (a.x + b.x - width) / 2, y: a.y - 10, width, height: 20 };
    if (
      obstacles.some(
        (o) =>
          rect.x < o.x + o.width &&
          rect.x + width > o.x &&
          rect.y < o.y + o.height &&
          rect.y + 20 > o.y,
      )
    )
      continue;
    if (!drawn.some(([p, q]) => through(p, q, rect))) return rect;
  }
}

export function physicalLayout(
  diagram: Diagram,
  positions: Record<string, Point>,
  routes: Routes,
  showPorts: boolean,
  showIds: boolean,
  showSpeed: boolean,
) {
  const nodes = diagram.nodes.map((part) => device(part, diagram.edges, showPorts, showIds));
  arrange(nodes, diagram.edges);
  for (const n of nodes) {
    const p = positions[id(n)];
    if (Number.isFinite(p?.x) && Number.isFinite(p?.y)) {
      n.x = p!.x;
      n.y = p!.y;
    }
  }
  const byId = new Map(nodes.map((n) => [id(n), n]));
  // Reduce the clearance for narrow gaps created by manual placement.
  const obstacles = nodes.map((n) => {
    let margin = 12;
    for (const b of nodes) {
      if (b === n) continue;
      const gap = Math.max(
        n.x - b.x - b.width,
        b.x - n.x - n.width,
        n.y - b.y - b.height,
        b.y - n.y - n.height,
      );
      if (gap >= 0) margin = Math.min(margin, gap / 4);
    }
    return {
      x: n.x - margin,
      y: n.y - margin,
      width: n.width + margin * 2,
      height: n.height + margin * 2,
    };
  });
  const leads = new Map(nodes.map((n, i) => [n, (n.x - obstacles[i]!.x) * 1.5]));
  const drawn: Segment[] = [];
  const trunks: Trunk[] = [];
  const taps = new Map<string, Point>();
  for (const n of nodes.filter(bus)) {
    let min = center(n),
      max = n.x + n.width + 50;
    const used: number[] = [];
    for (const link of diagram.edges.filter((e) => e.target === id(n))) {
      const ecu = byId.get(link.source);
      if (!ecu) continue;
      let x = ecu.x + tapX(ecu, ecu.controllers.indexOf(link));
      if (x >= n.x - 12 && x <= n.x + n.width + 12)
        x = x < center(n) ? n.x - 28 : n.x + n.width + 28;
      while (used.some((v) => Math.abs(x - v) < 12)) x += 16;
      used.push(x);
      taps.set(link.id, { x, y: 0 });
      min = Math.min(min, x - 24);
      max = Math.max(max, x + 24);
    }
    const y = railHeight(n, min, max, nodes, trunks);
    for (const link of diagram.edges)
      if (link.target === id(n) && taps.has(link.id)) taps.get(link.id)!.y = y;
    const start = { x: min, y };
    const end = { x: max, y };
    const stem =
      y >= n.y && y <= n.y + n.height
        ? []
        : route(
            { x: center(n), y: y < n.y ? n.y - 12 : n.y + n.height + 12 },
            { x: center(n), y },
            [],
            obstacles,
            drawn,
          );
    if (stem.length) stem.unshift({ x: center(n), y: y < n.y ? n.y : n.y + n.height });
    trunks.push({ part: n.part, start, end, stem });
    drawn.push([start, end]);
  }
  const cables: Cable[] = [];
  for (const link of diagram.edges) {
    const a = byId.get(link.source),
      b = byId.get(link.target);
    if (!a || !b) continue;
    const tap = taps.get(link.id);
    let from: [Point, Point], to: [Point, Point];
    if (tap) {
      const x = a.x + tapX(a, a.controllers.indexOf(link));
      const y = a.y + a.height;
      from = [
        { x, y },
        { x, y: y + leads.get(a)! },
      ];
      to = [tap, { x: tap.x, y: tap.y + (tap.y > y ? -16 : 16) }];
    } else {
      from = terminal(a, b, leads.get(a)!, link.sourcePort);
      to = terminal(b, a, leads.get(b)!, link.targetPort);
    }
    const waypoints = (routes[link.id]?.points ?? []).map((p) => freePoint(p, obstacles));
    const points = [from[0], ...route(from[1], to[1], waypoints, obstacles, drawn), to[0]];
    const path = segments(points);
    const label = !tap && showSpeed ? labelPosition(path, link.label, obstacles, drawn) : undefined;
    if (label) obstacles.push(label);
    drawn.push(...path);
    cables.push({ link, points, waypoints, label, tap: !!tap });
  }
  return { nodes, trunks, cables, byId };
}
