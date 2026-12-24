import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Connection,
  type EdgeTypes,
  type NodeChange,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  computeTooltipPosition,
  EdgeTooltip,
  type EdgeTooltipContent,
  type EdgeTooltipState,
} from "./EdgeTooltip";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
import { statusBadgeClass } from "./format";
import {
  applyLogicalHighlights,
  buildLogicalGraph,
  layoutLogicalGraph,
  type LogicalFlowEdge,
  type LogicalFlowNode,
} from "./logicalLayout";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import type { NodeLayout, PagesModelBundle } from "./types";

function LogicalFunctionCard({ data }: NodeProps<LogicalFlowNode>) {
  const classes = [
    "arction-rf-node",
    "arction-rf-node--logical",
    `arction-rf-node--status-${data.status}`,
    data.isContext ? "arction-rf-node--context" : "",
    data.isHighlighted ? "arction-rf-node--highlighted" : "",
    data.traceRole !== "none" ? `arction-rf-node--trace-${data.traceRole}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={classes}
      data-testid={`rf-node-${data.entityId}`}
      data-node-id={data.entityId}
      data-node-role={data.role}
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
      data-layout-source={data.layoutSource}
      data-x={String(data.layoutX)}
      data-y={String(data.layoutY)}
    >
      {(data.handles ?? []).length > 0 ? (
        (data.handles ?? []).map((h) => (
          <Handle
            key={h.id}
            id={h.id}
            type={h.type}
            position={h.position}
            style={
              h.position === Position.Left || h.position === Position.Right
                ? { top: `${h.offsetPx}px` }
                : { left: `${h.offsetPx}px` }
            }
          />
        ))
      ) : (
        <>
          <Handle type="target" position={Position.Left} />
          <Handle type="source" position={Position.Right} />
        </>
      )}
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind">
          {data.domain ?? "LogicalFunction"}
        </span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-rf-node__title" title={data.name}>
        {data.name}
      </div>
      <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      <div className="arction-rf-node__metric arction-mono">
        <span className="arction-ellipsis" title={data.hostLabel}>
          {data.hostLabel}
        </span>
      </div>
      {data.demandSummary && (
        <div
          className="arction-rf-node__submetric arction-mono arction-muted"
          title={data.demandSummary}
        >
          {data.demandSummary}
        </div>
      )}
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  logicalFunctionNode: LogicalFunctionCard,
};

const EDGE_TYPES: EdgeTypes = {
  orthogonalElk: OrthogonalElkEdge,
};

function buildLogicalEdgeTooltip(edge: LogicalFlowEdge): EdgeTooltipContent {
  const data = edge.data;
  const kindLabel =
    data?.interfaceKind === "service"
      ? "Service Interface (Dashed)"
      : "Signal Interface (Solid)";

  const details: Array<{ label: string; value: string }> = [
    { label: "Flow", value: `${edge.source} -> ${edge.target}` },
  ];
  if (data?.routeKind === "intra_node") {
    details.push({ label: "Routing", value: "Intra-Node (0 external load)" });
  } else if (data?.routeKind) {
    const nets =
      data.traversedNetworks && data.traversedNetworks.length > 0
        ? ` via ${data.traversedNetworks.join(", ")}`
        : "";
    details.push({ label: "Routing", value: `${data.routeKind}${nets}` });
  }
  if (data?.peakMbps !== undefined && data.peakMbps > 0) {
    const avgPart =
      data.avgMbps !== undefined ? `avg ${data.avgMbps.toFixed(2)} · ` : "";
    details.push({
      label: "Bandwidth",
      value: `${avgPart}peak ${data.peakMbps.toFixed(2)} Mbps`,
    });
  }

  return {
    title: data?.name ?? edge.id,
    id: data?.entityId ?? edge.id,
    kindLabel,
    status: data?.status,
    details,
  };
}

export interface LogicalInterfacesViewProps {
  model: PagesModelBundle;
  filter: FilterCriteria;
  selectedEntityId?: string | null;
  traceChain?: TraceabilityChain | null;
  readonly: boolean;
  onSelectEntity?: (entityId: string | null) => void;
  onSaveNodeLayouts?: (updates: Record<string, NodeLayout>) => void;
  onCanvasConnect?: (connection: {
    sourceId: string;
    targetId: string;
    sourceHandle?: string | null;
    targetHandle?: string | null;
  }) => void;
}

export function LogicalInterfacesView({
  model,
  filter,
  selectedEntityId = null,
  traceChain = null,
  readonly,
  onSelectEntity,
  onSaveNodeLayouts,
  onCanvasConnect,
}: LogicalInterfacesViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [edgeTooltip, setEdgeTooltip] = useState<EdgeTooltipState | null>(null);
  const [dragPositions, setDragPositions] = useState<
    Record<string, { x: number; y: number }>
  >({});

  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  const graphInput = useMemo(
    () => buildLogicalGraph(model, scope),
    [model, scope],
  );

  const layoutOverride = model.layouts.logical ?? null;
  const [layoutState, setLayoutState] = useState<{
    nodes: LogicalFlowNode[];
    edges: LogicalFlowEdge[];
    ready: boolean;
    error: string | null;
  }>({
    nodes: [],
    edges: [],
    ready: false,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    void layoutLogicalGraph(graphInput, layoutOverride)
      .then((result) => {
        if (!cancelled) {
          setDragPositions({});
          setLayoutState({
            nodes: result.nodes,
            edges: result.edges,
            ready: true,
            error: null,
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDragPositions({});
          setLayoutState({
            nodes: graphInput.nodes,
            edges: graphInput.edges,
            ready: true,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [graphInput, layoutOverride]);

  const displayedGraph = useMemo(() => {
    const highlighted = applyLogicalHighlights(
      layoutState,
      filter.query,
      selectedEntityId,
      traceChain,
    );
    if (readonly || Object.keys(dragPositions).length === 0) {
      return highlighted;
    }
    return {
      ...highlighted,
      nodes: highlighted.nodes.map((node) => {
        const pos = dragPositions[node.id];
        if (!pos) return node;
        return {
          ...node,
          position: pos,
          data: { ...node.data, layoutX: pos.x, layoutY: pos.y },
        };
      }),
    };
  }, [layoutState, filter.query, selectedEntityId, traceChain, readonly, dragPositions]);

  const handleNodesChange = (changes: NodeChange<LogicalFlowNode>[]) => {
    if (readonly) return;
    const positionUpdates: Record<string, { x: number; y: number }> = {};
    for (const change of changes) {
      if (change.type === "position" && change.position) {
        positionUpdates[change.id] = {
          x: Math.round(change.position.x),
          y: Math.round(change.position.y),
        };
      }
    }
    if (Object.keys(positionUpdates).length > 0) {
      setDragPositions((prev) => ({ ...prev, ...positionUpdates }));
    }
  };

  const handleNodeDragStop = (
    _event: unknown,
    node: LogicalFlowNode,
  ) => {
    if (readonly || node.parentId || !onSaveNodeLayouts) return;
    const x = Math.round(node.position.x);
    const y = Math.round(node.position.y);
    const baseline = layoutState.nodes.find((n) => n.id === node.id);
    if (
      baseline &&
      Math.round(baseline.position.x) === x &&
      Math.round(baseline.position.y) === y
    ) {
      return;
    }
    onSaveNodeLayouts({ [node.id]: { x, y } });
  };

  const handleConnect = (connection: Connection) => {
    if (readonly || !onCanvasConnect) return;
    if (!connection.source || !connection.target || connection.source === connection.target) {
      return;
    }
    onCanvasConnect({
      sourceId: connection.source,
      targetId: connection.target,
      sourceHandle: connection.sourceHandle,
      targetHandle: connection.targetHandle,
    });
  };

  const updateTooltipFromEvent = (
    event: React.MouseEvent,
    edge: LogicalFlowEdge,
  ) => {
    const rect = hostRef.current?.getBoundingClientRect();
    const pos = rect
      ? computeTooltipPosition(event.clientX, event.clientY, rect)
      : { x: 16, y: 16 };
    setEdgeTooltip({
      content: buildLogicalEdgeTooltip(edge),
      x: pos.x,
      y: pos.y,
    });
  };

  return (
    <div
      ref={hostRef}
      className="arction-canvas-host"
      data-testid="logical-interfaces-view"
      data-layout-ready={layoutState.ready ? "true" : "false"}
    >
      {layoutState.error && (
        <div role="alert" className="arction-layout-error">
          Auto-layout failed: {layoutState.error}
        </div>
      )}
      <ReactFlow
        nodes={displayedGraph.nodes}
        edges={displayedGraph.edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        fitView
        minZoom={0.15}
        nodesDraggable={!readonly}
        nodesConnectable={!readonly}
        elementsSelectable
        deleteKeyCode={null}
        onNodesChange={handleNodesChange}
        onNodeDragStop={handleNodeDragStop}
        onConnect={handleConnect}
        onNodeClick={(_event, node) => onSelectEntity?.(node.id)}
        onEdgeClick={(_event, edge) =>
          onSelectEntity?.(edge.data?.entityId ?? edge.id)
        }
        onEdgeMouseEnter={(event, edge) => updateTooltipFromEvent(event, edge)}
        onEdgeMouseMove={(event, edge) => updateTooltipFromEvent(event, edge)}
        onEdgeMouseLeave={() => setEdgeTooltip(null)}
        onPaneClick={() => onSelectEntity?.(null)}
      >
        <Background color="#334155" gap={20} />
        <Controls showInteractive={!readonly} />
      </ReactFlow>
      <EdgeTooltip tooltip={edgeTooltip} />
    </div>
  );
}
