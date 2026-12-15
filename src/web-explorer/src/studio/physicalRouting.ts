/** Orthogonal routing in canvas coordinates. Only user waypoints are persisted. */
export type Point = { x: number; y: number };
export type Box = Point & { width: number; height: number };
export type Wire = { points: Point[]; locked: boolean };
export type Routes = Record<string, Wire>;
export type Segment = [Point, Point];

const horizontal = (a: Point, b: Point) => a.y === b.y;
const distance = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const between = (v: number, x: number, y: number) => v > Math.min(x, y) && v < Math.max(x, y);
const overlap = (a: number, b: number, c: number, d: number) =>
  Math.max(Math.min(a, b), Math.min(c, d)) < Math.min(Math.max(a, b), Math.max(c, d));

export function inside(p: Point, box: Box) {
  return between(p.x, box.x, box.x + box.width) && between(p.y, box.y, box.y + box.height);
}

/** Leave stored waypoints intact when dragging a device across a cable. */
export function freePoint(p: Point, boxes: Box[]): Point {
  if (!boxes.some((b) => inside(p, b))) return p;
  const options = boxes.flatMap((b) => [
    { x: b.x, y: p.y },
    { x: b.x + b.width, y: p.y },
    { x: p.x, y: b.y },
    { x: p.x, y: b.y + b.height },
  ]);
  options.sort((a, b) => distance(a, p) - distance(b, p));
  return options.find((v) => !boxes.some((b) => inside(v, b))) ?? p;
}

export function through(a: Point, b: Point, box: Box) {
  return horizontal(a, b)
    ? between(a.y, box.y, box.y + box.height) && overlap(a.x, b.x, box.x, box.x + box.width)
    : between(a.x, box.x, box.x + box.width) && overlap(a.y, b.y, box.y, box.y + box.height);
}

function penalty(a: Point, b: Point, drawn: Segment[]) {
  let total = 0;
  for (const [c, d] of drawn) {
    if (horizontal(a, b) === horizontal(c, d)) {
      if (
        horizontal(a, b)
          ? a.y === c.y && overlap(a.x, b.x, c.x, d.x)
          : a.x === c.x && overlap(a.y, b.y, c.y, d.y)
      )
        total += 500;
    } else {
      const [left, right, top, bottom] = horizontal(a, b) ? [a, b, c, d] : [c, d, a, b];
      if (between(top.x, left.x, right.x) && between(left.y, top.y, bottom.y)) total += 80;
    }
  }
  return total;
}

function simplify(points: Point[]) {
  const clean: Point[] = [];
  for (const p of points) {
    const b = clean.at(-1),
      a = clean.at(-2);
    if (b && !distance(p, b)) continue;
    if (
      a &&
      b &&
      distance(a, p) === distance(a, b) + distance(b, p) &&
      (a.x === p.x || a.y === p.y)
    )
      clean.pop();
    clean.push(p);
  }
  return clean;
}

/** Search the visibility grid at obstacle boundaries when simple doglegs fail. */
function detour(start: Point, end: Point, boxes: Box[], drawn: Segment[]) {
  const sorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);
  const xs = sorted([start.x, end.x, ...boxes.flatMap((b) => [b.x, b.x + b.width])]);
  const ys = sorted([start.y, end.y, ...boxes.flatMap((b) => [b.y, b.y + b.height])]);
  type Step = { p: Point; cost: number; score: number; prev?: Step };
  const open: Step[] = [{ p: start, cost: 0, score: 0 }];
  const best = new Map<string, number>();
  while (open.length) {
    const last = open.pop()!;
    const { p, cost, prev } = last;
    if (!distance(p, end)) {
      const path = [];
      for (let step: Step | undefined = last; step; step = step.prev) path.push(step.p);
      return simplify(path.reverse());
    }
    const i = xs.indexOf(p.x),
      j = ys.indexOf(p.y);
    for (const [x, y] of [
      [xs[i - 1], p.y],
      [xs[i + 1], p.y],
      [p.x, ys[j - 1]],
      [p.x, ys[j + 1]],
    ]) {
      if (x == null || y == null || (prev && x === prev.p.x && y === prev.p.y)) continue;
      const next = { x, y };
      const key = [x, y, x === p.x].join('/');
      const turn = prev && horizontal(prev.p, p) !== horizontal(p, next);
      const length = cost + distance(p, next) + (turn ? 28 : 0);
      if (length >= (best.get(key) ?? Infinity) || boxes.some((b) => through(p, next, b))) continue;
      const value = length + penalty(p, next, drawn);
      if (value >= (best.get(key) ?? Infinity)) continue;
      best.set(key, value);
      const score = value + distance(next, end);
      let index = open.length;
      while (index && open[index - 1]!.score < score) index--;
      open.splice(index, 0, { p: next, cost: value, score, prev: last });
    }
  }
  // Overlapping manually placed nodes can enclose an endpoint.
  return [start, { x: start.x, y: end.y }, end];
}

function span(a: Point, b: Point, obstacles: Box[], drawn: Segment[]): Point[] {
  const boxes = obstacles.filter((box) => !inside(a, box) && !inside(b, box));
  let best: Point[] | undefined;
  let score = Infinity;
  function candidate(points: Point[]) {
    const path = simplify(points);
    let cost = 28 * (path.length - 2);
    for (let i = 1; i < path.length; i++) {
      const p = path[i - 1]!,
        q = path[i]!;
      if (boxes.some((box) => through(p, q, box))) return;
      cost += distance(p, q) + penalty(p, q, drawn);
      if (cost >= score) return;
    }
    best = path;
    score = cost;
  }
  if (a.x === b.x || a.y === b.y) {
    candidate([a, b]);
    if (best && score === distance(a, b)) return best;
  }
  candidate([a, { x: b.x, y: a.y }, b]);
  candidate([a, { x: a.x, y: b.y }, b]);
  const midX = (a.x + b.x) / 2,
    midY = (a.y + b.y) / 2;
  for (const x of [midX, midX - 18, midX + 18, Math.min(a.x, b.x) - 24, Math.max(a.x, b.x) + 24])
    candidate([a, { x, y: a.y }, { x, y: b.y }, b]);
  for (const y of [midY, midY - 18, midY + 18, Math.min(a.y, b.y) - 24, Math.max(a.y, b.y) + 24])
    candidate([a, { x: a.x, y }, { x: b.x, y }, b]);
  if (best && score < distance(a, b) + 500) return best;
  return detour(a, b, boxes, drawn);
}

export function route(
  start: Point,
  end: Point,
  waypoints: Point[],
  boxes: Box[],
  drawn: Segment[],
) {
  const result = [start];
  for (const next of [...waypoints, end]) {
    const path = span(result.at(-1)!, next, boxes, drawn);
    result.push(...path.slice(1));
  }
  return result;
}

export function segments(points: Point[]): Segment[] {
  return points.slice(1).map((p, i) => [points[i]!, p]);
}

export function lockPoints(points: Point[]) {
  const clean = simplify(points);
  if (clean.length > 2) return clean.slice(1, -1);
  const a = points[0]!,
    b = points.at(-1)!;
  return [{ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }];
}

export function rounded(points: Point[]) {
  const clean = simplify(points);
  let d = 'M ' + clean[0]!.x + ' ' + clean[0]!.y;
  for (let i = 1; i < clean.length; i++) {
    const a = clean[i - 1]!,
      b = clean[i]!,
      c = clean[i + 1];
    if (!c) return d + ' L ' + b.x + ' ' + b.y;
    const r = Math.min(9, distance(a, b) / 2, distance(b, c) / 2);
    const toward = (p: Point) =>
      [b.x + Math.sign(p.x - b.x) * r, b.y + Math.sign(p.y - b.y) * r].join(' ');
    d += ' L ' + toward(a) + ' Q ' + b.x + ' ' + b.y + ' ' + toward(c);
  }
  return d;
}

/** Insert after the waypoints that precede the clicked segment along the wire. */
export function insert(points: Point[], waypoints: Point[], click: Point) {
  let score = Infinity,
    index = 0,
    prior = 0;
  const closest = (x: number, a: number, b: number) =>
    Math.min(Math.max(x, Math.min(a, b)), Math.max(a, b));
  for (const [a, b] of segments(points)) {
    if (waypoints[prior] && !distance(a, waypoints[prior]!)) prior++;
    const offset = distance(click, {
      x: closest(click.x, a.x, b.x),
      y: closest(click.y, a.y, b.y),
    });
    if (offset < score) {
      score = offset;
      index = prior;
    }
  }
  return [...waypoints.slice(0, index), click, ...waypoints.slice(index)];
}

export function readRoutes(key: string): Routes {
  try {
    const parsed: Routes = JSON.parse(localStorage.getItem(key) ?? '{}');
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([, value]) =>
          Array.isArray(value?.points) &&
          value.points.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)),
      ),
    );
  } catch {
    return {};
  }
}
