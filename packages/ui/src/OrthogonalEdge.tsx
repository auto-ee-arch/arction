import {
  BaseEdge,
  getSmoothStepPath,
  type EdgeProps,
} from "@xyflow/react";
import {
  buildRoundedOrthogonalPath,
  pickOrthogonalLabelPoint,
  snapOrthogonalRouteToEndpoints,
  type RoutePoint,
} from "./orthogonalRouting";

export interface OrthogonalEdgeRouteData {
  routePoints?: RoutePoint[];
  labelPoint?: RoutePoint;
  cornerRadius?: number;
}

export function OrthogonalElkEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerStart,
  markerEnd,
  label,
  labelStyle,
  labelShowBg,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
  interactionWidth,
  data,
}: EdgeProps) {
  const routeData = data as OrthogonalEdgeRouteData | undefined;
  const rawPoints = routeData?.routePoints;

  let path: string;
  let labelX: number;
  let labelY: number;

  if (rawPoints && rawPoints.length >= 2) {
    const snapped = snapOrthogonalRouteToEndpoints(
      rawPoints,
      sourceX,
      sourceY,
      targetX,
      targetY,
    );
    path = buildRoundedOrthogonalPath(snapped, routeData?.cornerRadius ?? 8);
    const anchor = routeData?.labelPoint ?? pickOrthogonalLabelPoint(snapped);
    labelX = anchor.x;
    labelY = anchor.y;
  } else {
    const [fallbackPath, fx, fy] = getSmoothStepPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
      borderRadius: 8,
    });
    path = fallbackPath;
    labelX = fx;
    labelY = fy;
  }

  return (
    <BaseEdge
      id={id}
      path={path}
      labelX={labelX}
      labelY={labelY}
      label={label}
      labelStyle={labelStyle}
      labelShowBg={labelShowBg}
      labelBgStyle={labelBgStyle}
      labelBgPadding={labelBgPadding}
      labelBgBorderRadius={labelBgBorderRadius}
      markerStart={markerStart}
      markerEnd={markerEnd}
      style={style}
      interactionWidth={interactionWidth ?? 20}
    />
  );
}
