import {
  Handle, ViewportPortal,
  Position,
  type EdgeTypes,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import { useCallback, useMemo, useState } from "react";
import type { EdgeTooltipContent } from "./EdgeTooltip";
import { FlowCanvas, useAsyncFlowLayout } from "./flowCanvas";
import type { FlowActions } from "./flowInteraction";
import { formatTraffic, statusBadgeClass } from "./format";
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
      data.avgMbps !== undefined ? `avg ${formatTraffic(data.avgMbps, false)} · ` : "";
    details.push({
      label: "Bandwidth",
      value: `${avgPart}peak ${formatTraffic(data.peakMbps)}`,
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
  selectedEntityId = null, initialFocus,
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

  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [edgeMode,setEdgeMode] = useState(model.model.nodes.length >= 30 || model.model.functions.length >= 25 ? "selected" : "all");
  const full = useMemo(() => buildLogicalGraph(model, scope), [model, scope]);
  const graphInput = useMemo(() => {
    if (!collapsed.length) return full;
    const nodes = full.nodes.filter(n => !collapsed.includes(n.data.domain ?? ""));
    const ids = new Set(nodes.map(n => n.id));
    return {nodes, edges:full.edges.filter(e => ids.has(e.source) && ids.has(e.target))};
  }, [full,collapsed]);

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
      selectedEntityId={selectedEntityId} initialFocus={initialFocus}
      testId="logical-interfaces-view"
      withSubbar
      onOverview={() => setCollapsed([])}
      subbar={<div className="arction-subbar">
        <label className="arction-inline-label">Interface Edges
          <select value={edgeMode} onChange={e => setEdgeMode(e.target.value)}>
            <option value="selected">On Select</option><option value="all">All</option>
          </select>
        </label>
        {model.model.domains.map(d => {
          const count = full.nodes.filter(n => n.data.domain === d.id).length;
          const folded = collapsed.includes(d.id);
          return count > 0 && <button type="button" className="arction-filter-chip" key={d.id}
            aria-label={(folded ? "Expand " : "Collapse ") + d.name} aria-expanded={!folded}
            onClick={() => setCollapsed(folded ? collapsed.filter(id => id !== d.id) : [...collapsed, d.id])}>
            {folded ? "▸" : "▾"} {d.name} ({count})
          </button>;
        })}
      </div>}
      overlay={<ViewportPortal>{model.model.domains.map(d => {
        const members = displayedGraph.nodes.filter(n => n.data.domain === d.id);
        if (!members.length) return null;
        const left = Math.min(...members.map(n => n.position.x)) - 20;
        const top = Math.min(...members.map(n => n.position.y)) - 42;
        const right = Math.max(...members.map(n => n.position.x + (n.measured?.width ?? n.data.estimatedWidth))) + 20;
        const bottom = Math.max(...members.map(n => n.position.y + (n.measured?.height ?? n.data.estimatedHeight))) + 20;
        return <div key={d.id} className="arction-domain-frame" style={{left,top,width:right-left,height:bottom-top}}>
          {d.name}
        </div>;
      })}</ViewportPortal>}
      layoutState={layoutState}
      nodes={displayedGraph.nodes}
      edges={displayedGraph.edges}
      edgesOnSelect={edgeMode === "selected"}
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
