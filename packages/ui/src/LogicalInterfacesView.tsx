import {
  Handle,
  Position,
  type EdgeTypes,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import { useCallback, useMemo } from "react";
import type { EdgeTooltipContent } from "./EdgeTooltip";
import { FlowCanvas, useAsyncFlowLayout } from "./flowCanvas";
import type { FlowActions } from "./flowInteraction";
import { statusBadgeClass } from "./format";
import {
  applyLogicalHighlights,
  buildLogicalGraph,
  layoutLogicalGraph,
  type LogicalFlowEdge,
  type LogicalFlowNode,
} from "./logicalLayout";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import type { PagesModelBundle, ViewLayout } from "./types";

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
      {(data.handles ?? []).map((h) => (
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
      ))}
      {!data.handles?.some((h) => h.type === "target") && (
        <Handle type="target" position={Position.Left} />
      )}
      {!data.handles?.some((h) => h.type === "source") && (
        <Handle type="source" position={Position.Right} />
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

export interface LogicalInterfacesViewProps extends FlowActions {
  model: PagesModelBundle;
  filter: FilterCriteria;
  selectedEntityId?: string | null;
  traceChain?: TraceabilityChain | null;
  readonly: boolean;
  onSelectEntity?: (entityId: string | null) => void;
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
  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  const graphInput = useMemo(
    () => buildLogicalGraph(model, scope),
    [model, scope],
  );

  const layoutOverride = model.layouts.logical ?? null;
  const runLayout = useCallback(
    (
      graph: { nodes: LogicalFlowNode[]; edges: LogicalFlowEdge[] },
      override?: ViewLayout | null,
    ) => layoutLogicalGraph(graph, override),
    [],
  );

  const {
    layoutState,
    handleNodesChange,
    handleConnect,
    handleNodeDragStop,
    decorateNodes,
    decorateEdgesForDrag,
  } = useAsyncFlowLayout<LogicalFlowNode, LogicalFlowEdge>({
    graphInput,
    layoutOverride,
    layoutGraph: runLayout,
    readonly,
    onSaveNodeLayouts,
    onCanvasConnect,
  });

  const displayedGraph = useMemo(() => {
    const highlighted = applyLogicalHighlights(
      layoutState,
      filter.query,
      selectedEntityId,
      traceChain,
    );
    const nodes = decorateNodes(highlighted.nodes);
    const edges = decorateEdgesForDrag(highlighted.edges, nodes);
    return { nodes, edges };
  }, [
    layoutState,
    filter.query,
    selectedEntityId,
    traceChain,
    decorateNodes,
    decorateEdgesForDrag,
  ]);

  return (
    <FlowCanvas
      testId="logical-interfaces-view"
      layoutState={layoutState}
      nodes={displayedGraph.nodes}
      edges={displayedGraph.edges}
      nodeTypes={NODE_TYPES}
      edgeTypes={EDGE_TYPES}
      readonly={readonly}
      onNodesChange={handleNodesChange}
      onNodeDragStop={handleNodeDragStop}
      onConnect={handleConnect}
      onNodeClick={(node) => onSelectEntity?.(node.id)}
      onEdgeClick={(edge) => onSelectEntity?.(edge.data?.entityId ?? edge.id)}
      onPaneClick={() => onSelectEntity?.(null)}
      buildEdgeTooltip={buildLogicalEdgeTooltip}
    />
  );
}
