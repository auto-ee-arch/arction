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
  applyAllocationHighlights,
  buildAllocationGraph,
  layoutAllocationGraph,
  type AllocationDimensionBar,
  type AllocationFlowEdge,
  type AllocationFlowNode,
} from "./allocationLayout";
import {
  computeTooltipPosition,
  EdgeTooltip,
  type EdgeTooltipContent,
  type EdgeTooltipState,
} from "./EdgeTooltip";
import { formatPct, statusBadgeClass } from "./format";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import type { NodeLayout, PagesModelBundle } from "./types";

function ComputeDimensionBars({ bars }: { bars: AllocationDimensionBar[] }) {
  if (bars.length === 0) {
    return null;
  }
  return (
    <div className="arction-dim-bars arction-alloc-bars">
      {bars.map((bar) => {
        const pct = bar.utilizationPct ?? 0;
        const clampedPct = Math.min(100, Math.max(0, pct));
        const metricLabel = `${bar.demand.toFixed(1)}${
          bar.capacity != null ? `/${bar.capacity.toFixed(1)}` : ""
        } ${bar.unit} · ${formatPct(bar.utilizationPct)}`;
        return (
          <div key={bar.key} className="arction-dim-bar">
            <div className="arction-dim-bar__head">
              <span className="arction-dim-bar__label">{bar.label}</span>
              <span className="arction-mono arction-dim-bar__value" title={metricLabel}>
                {metricLabel}
              </span>
            </div>
            <div
              className="arction-dim-bar__track"
              role="progressbar"
              aria-label={`${bar.label} utilization`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(clampedPct)}
              data-dimension={bar.key}
              data-status={bar.status}
            >
              <div
                className={`arction-dim-bar__fill arction-dim-bar__fill--${bar.status}`}
                style={{ width: `${clampedPct}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function AllocationNodeContainer({ data }: NodeProps<AllocationFlowNode>) {
  const classes = [
    "arction-alloc-container",
    "arction-alloc-container--node",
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
      <Handle id="alloc-target" type="target" position={Position.Left} />
      <div className="arction-alloc-container__header">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind">{data.subtitle}</span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title arction-ellipsis" title={data.name}>
          {data.name}
        </div>
        <div className="arction-rf-node__id arction-mono arction-ellipsis" title={data.entityId}>
          {data.entityId}
        </div>
        <ComputeDimensionBars bars={data.dimensions} />
      </div>
    </div>
  );
}

function PartitionContainer({ data }: NodeProps<AllocationFlowNode>) {
  const classes = [
    "arction-alloc-container",
    "arction-alloc-container--partition",
    `arction-rf-node--status-${data.status}`,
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
      data-parent-id={data.parentEntityId}
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
    >
      <Handle id="alloc-target" type="target" position={Position.Left} />
      <div className="arction-alloc-container__header">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind">ComputePartition</span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title arction-ellipsis" title={data.name}>
          {data.name}
        </div>
        <div className="arction-rf-node__id arction-mono arction-ellipsis" title={data.entityId}>
          {data.entityId}
        </div>
        <ComputeDimensionBars bars={data.dimensions} />
      </div>
    </div>
  );
}

function UnallocatedContainer({ data }: NodeProps<AllocationFlowNode>) {
  return (
    <div
      className="arction-alloc-container arction-alloc-container--unallocated arction-rf-node--status-warning"
      data-testid="rf-node-unallocated"
      data-node-role={data.role}
      data-status={data.status}
    >
      <div className="arction-alloc-container__header">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind">{data.subtitle}</span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title arction-ellipsis" title={data.name}>
          {data.name}
        </div>
      </div>
    </div>
  );
}

function AllocatedFunctionCard({ data }: NodeProps<AllocationFlowNode>) {
  const classes = [
    "arction-rf-node",
    "arction-rf-node--alloc-fn",
    `arction-rf-node--status-${data.status}`,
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
      data-parent-id={data.parentEntityId}
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
    >
      <Handle type="target" position={Position.Left} />
      <div className="arction-alloc-fn-body">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind arction-ellipsis">{data.subtitle}</span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title arction-ellipsis" title={data.name}>
          {data.name}
        </div>
        <div className="arction-rf-node__id arction-mono arction-ellipsis" title={data.entityId}>
          {data.entityId}
        </div>
        {data.demandSummary && (
          <div
            className="arction-rf-node__metric arction-rf-node__metric--single arction-mono arction-ellipsis"
            title={data.demandSummary}
          >
            {data.demandSummary}
          </div>
        )}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function IntegratedSwitchBlock({ data }: NodeProps<AllocationFlowNode>) {
  const classes = [
    "arction-rf-node",
    "arction-rf-node--switch",
    "arction-alloc-switch-block",
    `arction-rf-node--status-${data.status}`,
    data.isHighlighted ? "arction-rf-node--highlighted" : "",
    data.traceRole !== "none" ? `arction-rf-node--trace-${data.traceRole}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const ports = data.switchPorts ?? [];

  return (
    <div
      className={classes}
      data-testid={`rf-node-${data.entityId}`}
      data-node-id={data.entityId}
      data-node-role={data.role}
      data-node-kind="switch"
      data-parent-id={data.parentEntityId}
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
    >
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind arction-rf-node__kind--with-icon">
          <svg
            className="arction-switch-glyph"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M16 3h5v5" />
            <path d="M4 20 21 3" />
            <path d="M21 16v5h-5" />
            <path d="M15 15 21 21" />
            <path d="M4 4l5 5" />
          </svg>
          <span>{data.subtitle}</span>
        </span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-alloc-switch-block__head">
        <span className="arction-rf-node__title arction-ellipsis" title={data.name}>
          {data.name}
        </span>
        <span className="arction-rf-node__id arction-mono">{data.entityId}</span>
      </div>
      {ports.length > 0 && (
        <div className="arction-alloc-switch-ports">
          {ports.map((p) => (
            <span
              key={p.id}
              className="arction-alloc-switch-port-tag arction-mono"
              data-port-id={p.id}
            >
              <strong>{p.label}</strong>
              {p.phy ? ` ${p.phy}` : ""}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  allocationNodeContainer: AllocationNodeContainer,
  partitionContainer: PartitionContainer,
  integratedSwitchBlock: IntegratedSwitchBlock,
  unallocatedContainer: UnallocatedContainer,
  allocatedFunctionNode: AllocatedFunctionCard,
};

const EDGE_TYPES: EdgeTypes = {
  orthogonalElk: OrthogonalElkEdge,
};

function buildAllocationEdgeTooltip(
  edge: AllocationFlowEdge,
): EdgeTooltipContent {
  const data = edge.data;
  const kindLabel =
    data?.interfaceKind === "service"
      ? "Cross-Function Service Interface"
      : "Cross-Function Signal Interface";

  const details: Array<{ label: string; value: string }> = [
    { label: "Flow", value: `${edge.source} -> ${edge.target}` },
  ];
  if (data?.routeKind === "intra_node") {
    details.push({ label: "Routing", value: "Intra-Node (0 external load)" });
  } else if (data?.peakMbps !== undefined && data.peakMbps > 0) {
    details.push({ label: "Peak Bandwidth", value: `${data.peakMbps.toFixed(2)} Mbps` });
  }

  return {
    title: data?.name ?? edge.id,
    id: data?.entityId ?? edge.id,
    kindLabel,
    status: data?.status,
    details,
  };
}

export interface AllocationLoadViewProps {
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

export function AllocationLoadView({
  model,
  filter,
  selectedEntityId = null,
  traceChain = null,
  readonly,
  onSelectEntity,
  onSaveNodeLayouts,
  onCanvasConnect,
}: AllocationLoadViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [edgeTooltip, setEdgeTooltip] = useState<EdgeTooltipState | null>(null);
  const [showAllInterfaceEdges, setShowAllInterfaceEdges] = useState(false);
  const [dragPositions, setDragPositions] = useState<
    Record<string, { x: number; y: number }>
  >({});

  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  const graphInput = useMemo(
    () => buildAllocationGraph(model, scope),
    [model, scope],
  );

  const layoutOverride = model.layouts.allocation ?? null;
  const [layoutState, setLayoutState] = useState<{
    nodes: AllocationFlowNode[];
    edges: AllocationFlowEdge[];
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
    void layoutAllocationGraph(graphInput, layoutOverride)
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
    const highlighted = applyAllocationHighlights(
      layoutState,
      filter.query,
      selectedEntityId,
      traceChain,
      showAllInterfaceEdges,
    );
    return {
      ...highlighted,
      nodes: highlighted.nodes.map((node) => {
        const draggable =
          !readonly && !node.parentId && node.data.role !== "unallocated_group";
        const pos = !readonly ? dragPositions[node.id] : undefined;
        return {
          ...node,
          draggable,
          ...(pos
            ? {
                position: pos,
                data: { ...node.data, layoutX: pos.x, layoutY: pos.y },
              }
            : {}),
        };
      }),
    };
  }, [
    layoutState,
    filter.query,
    selectedEntityId,
    traceChain,
    showAllInterfaceEdges,
    readonly,
    dragPositions,
  ]);

  const handleNodesChange = (changes: NodeChange<AllocationFlowNode>[]) => {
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
    node: AllocationFlowNode,
  ) => {
    if (
      readonly ||
      node.parentId ||
      node.data.role === "unallocated_group" ||
      !onSaveNodeLayouts
    ) {
      return;
    }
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
    edge: AllocationFlowEdge,
  ) => {
    const rect = hostRef.current?.getBoundingClientRect();
    const pos = rect
      ? computeTooltipPosition(event.clientX, event.clientY, rect)
      : { x: 16, y: 16 };
    setEdgeTooltip({
      content: buildAllocationEdgeTooltip(edge),
      x: pos.x,
      y: pos.y,
    });
  };

  return (
    <div
      ref={hostRef}
      className="arction-canvas-host arction-canvas-host--with-subbar"
      data-testid="allocation-load-view"
      data-layout-ready={layoutState.ready ? "true" : "false"}
    >
      <div className="arction-subbar" role="region" aria-label="Allocation View Controls">
        <button
          type="button"
          className={`arction-filter-chip${
            showAllInterfaceEdges ? " arction-filter-chip--active" : ""
          }`}
          aria-pressed={showAllInterfaceEdges}
          data-testid="allocation-edges-toggle"
          onClick={() => setShowAllInterfaceEdges((prev) => !prev)}
        >
          <span>Interface Edges</span>
          <span className="arction-filter-chip__tag">
            {showAllInterfaceEdges ? `All (${layoutState.edges.length})` : "On Select"}
          </span>
        </button>
        <span className="arction-muted">
          {showAllInterfaceEdges
            ? `Showing ${displayedGraph.edges.length} routed cross-function interface edges`
            : displayedGraph.edges.length > 0
              ? `Showing ${displayedGraph.edges.length} traced interface edges`
              : "Click any function or node to trace interface dependencies"}
        </span>
      </div>
      {layoutState.error && (
        <div role="alert" className="arction-layout-error">
          Auto-layout failed: {layoutState.error}
        </div>
      )}
      <div className="arction-canvas-flow-wrap">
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
          onNodeClick={(_event, node) => {
            if (node.data.role !== "unallocated_group") {
              onSelectEntity?.(node.id);
            }
          }}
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
    </div>
  );
}
