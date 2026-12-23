import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useEffect, useMemo, useState } from "react";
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
import type { PagesModelBundle } from "./types";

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
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind">
          {data.domain ?? "LogicalFunction"}
        </span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-rf-node__title">{data.name}</div>
      <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      <div className="arction-rf-node__metric arction-mono">
        <span>{data.hostLabel}</span>
        {data.demandSummary && <span>{data.demandSummary}</span>}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  logicalFunctionNode: LogicalFunctionCard,
};

export interface LogicalInterfacesViewProps {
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

  const displayedGraph = useMemo(
    () =>
      applyLogicalHighlights(
        layoutState,
        filter.query,
        selectedEntityId,
        traceChain,
      ),
    [layoutState, filter.query, selectedEntityId, traceChain],
  );

  return (
    <div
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
        fitView
        nodesDraggable={!readonly}
        nodesConnectable={!readonly}
        elementsSelectable
        deleteKeyCode={readonly ? null : "Backspace"}
        onNodeClick={(_event, node) => onSelectEntity?.(node.id)}
        onEdgeClick={(_event, edge) =>
          onSelectEntity?.(edge.data?.entityId ?? edge.id)
        }
        onPaneClick={() => onSelectEntity?.(null)}
      >
        <Background color="#334155" gap={20} />
        <Controls showInteractive={!readonly} />
      </ReactFlow>
    </div>
  );
}
