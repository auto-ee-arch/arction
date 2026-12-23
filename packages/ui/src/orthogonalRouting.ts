import { Position } from "@xyflow/react";

export interface RoutePoint {
  x: number;
  y: number;
}

export interface RectBox {
  id?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DynamicHandleSpec {
  id: string;
  type: "source" | "target";
  position: Position;
  /** Offset along the border in pixels from top (Left/Right) or left (Top/Bottom). */
  offsetPx: number;
}

export interface ElkEdgeSectionLike {
  startPoint?: { x: number; y: number };
  bendPoints?: Array<{ x: number; y: number }>;
  endPoint?: { x: number; y: number };
}

export interface ElkEdgeLike {
  id: string;
  sections?: ElkEdgeSectionLike[];
  container?: string;
}

export interface ElkNodeLike {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  children?: ElkNodeLike[];
  edges?: ElkEdgeLike[];
}

/**
 * Deduplicate consecutive collinear or nearly identical points in an orthogonal polyline.
 */
export function simplifyOrthogonalPoints(points: RoutePoint[]): RoutePoint[] {
  if (points.length <= 2) {
    return points.map((p) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 }));
  }

  const deduped: RoutePoint[] = [];
  for (const pt of points) {
    const rounded = { x: Math.round(pt.x * 10) / 10, y: Math.round(pt.y * 10) / 10 };
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(rounded.x - prev.x, rounded.y - prev.y) > 0.5) {
      deduped.push(rounded);
    }
  }

  if (deduped.length <= 2) {
    return deduped;
  }

  const simplified: RoutePoint[] = [deduped[0]];
  for (let i = 1; i < deduped.length - 1; i += 1) {
    const a = simplified[simplified.length - 1];
    const b = deduped[i];
    const c = deduped[i + 1];
    const sameX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
    const sameY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
    if (!sameX && !sameY) {
      simplified.push(b);
    }
  }
  simplified.push(deduped[deduped.length - 1]);
  return simplified;
}

/**
 * Collect ELKjs routed edge polylines in root coordinates from a laid-out ELK graph.
 */
export function extractElkEdgeRoutes(
  root: ElkNodeLike,
): Map<string, RoutePoint[]> {
  const routes = new Map<string, RoutePoint[]>();
  const containerOffsets = new Map<string, RoutePoint>();

  function indexContainers(node: ElkNodeLike, offsetX: number, offsetY: number) {
    containerOffsets.set(node.id, { x: offsetX, y: offsetY });
    for (const child of node.children ?? []) {
      indexContainers(child, offsetX + (child.x ?? 0), offsetY + (child.y ?? 0));
    }
  }

  indexContainers(root, 0, 0);

  function collectEdges(node: ElkNodeLike, defaultOffsetX: number, defaultOffsetY: number) {
    for (const edge of node.edges ?? []) {
      const section = edge.sections?.[0];
      if (!section?.startPoint || !section.endPoint) {
        continue;
      }
      const offset =
        (edge.container ? containerOffsets.get(edge.container) : undefined) ?? {
          x: defaultOffsetX,
          y: defaultOffsetY,
        };
      const raw: RoutePoint[] = [
        { x: section.startPoint.x + offset.x, y: section.startPoint.y + offset.y },
        ...(section.bendPoints ?? []).map((bp) => ({
          x: bp.x + offset.x,
          y: bp.y + offset.y,
        })),
        { x: section.endPoint.x + offset.x, y: section.endPoint.y + offset.y },
      ];
      routes.set(edge.id, simplifyOrthogonalPoints(raw));
    }
    for (const child of node.children ?? []) {
      collectEdges(
        child,
        defaultOffsetX + (child.x ?? 0),
        defaultOffsetY + (child.y ?? 0),
      );
    }
  }

  collectEdges(root, 0, 0);
  return routes;
}

/**
 * Infer which border side of a node rectangle a point lies closest to, plus its pixel offset.
 */
export function inferSideAndOffset(
  pt: RoutePoint,
  box: RectBox,
  fallbackSide: Position,
): { side: Position; offsetPx: number } {
  const distLeft = Math.abs(pt.x - box.x);
  const distRight = Math.abs(pt.x - (box.x + box.width));
  const distTop = Math.abs(pt.y - box.y);
  const distBottom = Math.abs(pt.y - (box.y + box.height));

  const minDist = Math.min(distLeft, distRight, distTop, distBottom);
  const pad = 12;

  let side = fallbackSide;
  if (minDist === distLeft) {
    side = Position.Left;
  } else if (minDist === distRight) {
    side = Position.Right;
  } else if (minDist === distTop) {
    side = Position.Top;
  } else {
    side = Position.Bottom;
  }

  if (side === Position.Left || side === Position.Right) {
    const raw = pt.y - box.y;
    const clamped = Math.max(pad, Math.min(Math.max(pad, box.height - pad), raw));
    return { side, offsetPx: Math.round(clamped * 10) / 10 };
  }

  const raw = pt.x - box.x;
  const clamped = Math.max(pad, Math.min(Math.max(pad, box.width - pad), raw));
  return { side, offsetPx: Math.round(clamped * 10) / 10 };
}

/**
 * Check whether an axis-aligned segment intersects the interior of a rectangle (inflated by margin).
 */
export function segmentIntersectsRect(
  a: RoutePoint,
  b: RoutePoint,
  rect: RectBox,
  margin = 4,
): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);

  const rx1 = rect.x - margin;
  const ry1 = rect.y - margin;
  const rx2 = rect.x + rect.width + margin;
  const ry2 = rect.y + rect.height + margin;

  // Horizontal segment
  if (Math.abs(a.y - b.y) < 0.8) {
    return a.y > ry1 && a.y < ry2 && maxX > rx1 && minX < rx2;
  }
  // Vertical segment
  if (Math.abs(a.x - b.x) < 0.8) {
    return a.x > rx1 && a.x < rx2 && maxY > ry1 && minY < ry2;
  }
  // Fallback bounding-box check
  return maxX > rx1 && minX < rx2 && maxY > ry1 && minY < ry2;
}

export function polylineIntersectsObstacles(
  points: RoutePoint[],
  obstacles: RectBox[],
  margin = 4,
): boolean {
  for (let i = 0; i < points.length - 1; i += 1) {
    for (const obs of obstacles) {
      if (segmentIntersectsRect(points[i], points[i + 1], obs, margin)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Compute an obstacle-avoiding orthogonal polyline between two points on specified sides
 * when ELK routing is unavailable (e.g. layout overrides or nested child edges).
 */
export function buildClearOrthogonalRoute(
  start: RoutePoint,
  end: RoutePoint,
  sourceSide: Position,
  targetSide: Position,
  obstacles: RectBox[],
  laneIndex = 0,
): RoutePoint[] {
  const stub = 26 + (laneIndex % 6) * 10;
  const sOut = offsetFromSide(start, sourceSide, stub);
  const tOut = offsetFromSide(end, targetSide, stub);

  // Candidate 1: Simple 3-segment Z-route through midpoint X (for horizontal) or Y (for vertical)
  const isHorizontal =
    (sourceSide === Position.Left || sourceSide === Position.Right) &&
    (targetSide === Position.Left || targetSide === Position.Right);

  const candidates: RoutePoint[][] = [];

  if (isHorizontal) {
    const midX = (sOut.x + tOut.x) / 2 + ((laneIndex % 5) - 2) * 12;
    candidates.push([
      start,
      sOut,
      { x: midX, y: sOut.y },
      { x: midX, y: tOut.y },
      tOut,
      end,
    ]);
    candidates.push([
      start,
      { x: sOut.x, y: start.y },
      { x: sOut.x, y: end.y },
      end,
    ]);
  } else {
    const midY = (sOut.y + tOut.y) / 2 + ((laneIndex % 5) - 2) * 12;
    candidates.push([
      start,
      sOut,
      { x: sOut.x, y: midY },
      { x: tOut.x, y: midY },
      tOut,
      end,
    ]);
  }

  for (const cand of candidates) {
    const simp = simplifyOrthogonalPoints(cand);
    if (!polylineIntersectsObstacles(simp, obstacles, 6)) {
      return simp;
    }
  }

  // Candidate 2: Route cleanly above or below all obstacles (for horizontal) or left/right (for vertical)
  if (obstacles.length > 0) {
    let minY = Infinity;
    let maxY = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const obs of obstacles) {
      minY = Math.min(minY, obs.y);
      maxY = Math.max(maxY, obs.y + obs.height);
      minX = Math.min(minX, obs.x);
      maxX = Math.max(maxX, obs.x + obs.width);
    }

    const laneGap = 20 + (laneIndex % 6) * 12;
    if (isHorizontal) {
      const topY = minY - laneGap;
      const bottomY = maxY + laneGap;
      const avgY = (start.y + end.y) / 2;
      const orderedY =
        Math.abs(avgY - topY) <= Math.abs(avgY - bottomY)
          ? [topY, bottomY]
          : [bottomY, topY];

      for (const corridorY of orderedY) {
        const route = simplifyOrthogonalPoints([
          start,
          sOut,
          { x: sOut.x, y: corridorY },
          { x: tOut.x, y: corridorY },
          tOut,
          end,
        ]);
        if (!polylineIntersectsObstacles(route, obstacles, 4)) {
          return route;
        }
      }

      // Outer perimeter fallback
      const outerTopY = minY - laneGap;
      const outerRightX = Math.max(maxX + laneGap, sOut.x, tOut.x);
      const outerLeftX = Math.min(minX - laneGap, sOut.x, tOut.x);
      const sx = sourceSide === Position.Right ? outerRightX : outerLeftX;
      const tx = targetSide === Position.Right ? outerRightX : outerLeftX;
      return simplifyOrthogonalPoints([
        start,
        { x: sx, y: start.y },
        { x: sx, y: outerTopY },
        { x: tx, y: outerTopY },
        { x: tx, y: end.y },
        end,
      ]);
    } else {
      const leftX = minX - laneGap;
      const rightX = maxX + laneGap;
      const avgX = (start.x + end.x) / 2;
      const corridorX =
        Math.abs(avgX - leftX) <= Math.abs(avgX - rightX) ? leftX : rightX;
      return simplifyOrthogonalPoints([
        start,
        sOut,
        { x: corridorX, y: sOut.y },
        { x: corridorX, y: tOut.y },
        tOut,
        end,
      ]);
    }
  }

  return simplifyOrthogonalPoints(candidates[0] ?? [start, end]);
}

function offsetFromSide(pt: RoutePoint, side: Position, dist: number): RoutePoint {
  switch (side) {
    case Position.Left:
      return { x: pt.x - dist, y: pt.y };
    case Position.Right:
      return { x: pt.x + dist, y: pt.y };
    case Position.Top:
      return { x: pt.x, y: pt.y - dist };
    case Position.Bottom:
      return { x: pt.x, y: pt.y + dist };
  }
}

/**
 * Snap a precomputed orthogonal route's endpoints to the live React Flow handle coordinates
 * without introducing diagonal slants.
 */
export function snapOrthogonalRouteToEndpoints(
  points: RoutePoint[],
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
): RoutePoint[] {
  if (points.length < 2) {
    return [
      { x: sourceX, y: sourceY },
      { x: targetX, y: targetY },
    ];
  }

  const out = points.map((p) => ({ ...p }));
  const first = out[0];
  const second = out[1];
  const dxStart = sourceX - first.x;
  const dyStart = sourceY - first.y;
  if (Math.abs(dxStart) > 0.5 || Math.abs(dyStart) > 0.5) {
    const firstIsHoriz = Math.abs(first.y - second.y) < 0.8;
    out[0] = { x: sourceX, y: sourceY };
    if (out.length === 2) {
      if (firstIsHoriz) {
        const midX = (sourceX + targetX) / 2;
        out.splice(1, 0, { x: midX, y: sourceY }, { x: midX, y: targetY });
      } else {
        const midY = (sourceY + targetY) / 2;
        out.splice(1, 0, { x: sourceX, y: midY }, { x: targetX, y: midY });
      }
    } else if (firstIsHoriz) {
      out[1] = { x: out[1].x, y: sourceY };
    } else {
      out[1] = { x: sourceX, y: out[1].y };
    }
  }

  const lastIdx = out.length - 1;
  const last = out[lastIdx];
  const prev = out[lastIdx - 1];
  const dxEnd = targetX - last.x;
  const dyEnd = targetY - last.y;
  if (Math.abs(dxEnd) > 0.5 || Math.abs(dyEnd) > 0.5) {
    const lastIsHoriz = Math.abs(prev.y - last.y) < 0.8;
    out[lastIdx] = { x: targetX, y: targetY };
    if (lastIsHoriz) {
      out[lastIdx - 1] = { x: out[lastIdx - 1].x, y: targetY };
    } else {
      out[lastIdx - 1] = { x: targetX, y: out[lastIdx - 1].y };
    }
  }

  return simplifyOrthogonalPoints(out);
}

/**
 * Render an orthogonal polyline as an SVG path with clean rounded 90-degree corners.
 */
export function buildRoundedOrthogonalPath(
  points: RoutePoint[],
  cornerRadius = 8,
): string {
  if (points.length === 0) {
    return "";
  }
  if (points.length === 1) {
    return `M ${points[0].x} ${points[0].y}`;
  }
  if (points.length === 2) {
    return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
  }

  const parts: string[] = [`M ${points[0].x} ${points[0].y}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];

    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const len1 = Math.hypot(v1x, v1y);

    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len2 = Math.hypot(v2x, v2y);

    if (len1 < 1 || len2 < 1) {
      parts.push(`L ${curr.x} ${curr.y}`);
      continue;
    }

    const r = Math.min(cornerRadius, len1 / 2, len2 / 2);
    const p1x = curr.x - (v1x / len1) * r;
    const p1y = curr.y - (v1y / len1) * r;
    const p2x = curr.x + (v2x / len2) * r;
    const p2y = curr.y + (v2y / len2) * r;

    parts.push(`L ${p1x.toFixed(1)} ${p1y.toFixed(1)}`);
    parts.push(
      `Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${p2x.toFixed(1)} ${p2y.toFixed(1)}`,
    );
  }

  const last = points[points.length - 1];
  parts.push(`L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`);
  return parts.join(" ");
}

/**
 * Pick a readable label anchor along an orthogonal polyline that avoids node boxes and
 * prefers long horizontal segments.
 */
export function pickOrthogonalLabelPoint(
  points: RoutePoint[],
  obstacles: RectBox[] = [],
  existingLabels: RoutePoint[] = [],
): RoutePoint {
  if (points.length === 0) {
    return { x: 0, y: 0 };
  }
  if (points.length === 1) {
    return points[0];
  }

  interface Candidate {
    point: RoutePoint;
    score: number;
  }

  const candidates: Candidate[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 16) {
      continue;
    }
    const isHoriz = Math.abs(a.y - b.y) < 1;
    // Sample 3 positions along each segment (midpoint, 35%, 65%) so labels can spread apart
    for (const t of [0.5, 0.35, 0.65]) {
      const pt = {
        x: Math.round((a.x + (b.x - a.x) * t) * 10) / 10,
        y: Math.round((a.y + (b.y - a.y) * t) * 10) / 10,
      };
      const labelBox: RectBox = {
        x: pt.x - 48,
        y: pt.y - 11,
        width: 96,
        height: 22,
      };
      const hitsObstacle = obstacles.some((obs) => rectsOverlap(labelBox, obs, 12));
      const hitsLabel = existingLabels.some(
        (other) => Math.abs(other.x - pt.x) < 104 && Math.abs(other.y - pt.y) < 26,
      );
      let score = len + (isHoriz ? 120 : 0) - (t === 0.5 ? 0 : 12);
      if (hitsObstacle) score -= 1000;
      if (hitsLabel) score -= 400;
      candidates.push({ point: pt, score });
    }
  }

  if (candidates.length === 0) {
    const mid = Math.floor(points.length / 2);
    return {
      x: (points[mid - 1].x + points[mid].x) / 2,
      y: (points[mid - 1].y + points[mid].y) / 2,
    };
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].point;
}

function rectsOverlap(a: RectBox, b: RectBox, margin = 0): boolean {
  return (
    a.x < b.x + b.width + margin &&
    a.x + a.width + margin > b.x &&
    a.y < b.y + b.height + margin &&
    a.y + a.height + margin > b.y
  );
}
