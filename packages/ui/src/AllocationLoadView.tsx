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
import {
  applyAllocationHighlights,
  buildAllocationGraph,
  layoutAllocationGraph,
  type AllocationDimensionBar,
  type AllocationFlowEdge,
  type AllocationFlowNode,
} from "./allocationLayout";
import { formatPct, statusBadgeClass } from "./format";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import type { PagesModelBundle } from "./types";

function ComputeDimensionBars({ bars }: { bars: AllocationDimensionBar[] }) {
  if (bars.length === 0) {
    return null;
  }
  return (
    <div className="arction-dim-bars arction-alloc-bars">
      {bars.map((bar) => {
        const pct = bar.utilizationPct ?? 0;
        const clampedPct = Math.min(100, Math.max(0, pct));
        return (
          <div key={bar.key} className="arction-dim-bar">
            <div className="arction-dim-bar__head">
              <span>{bar.label}</span>
              <span className="arction-mono">
                {bar.demand.toFixed(1)}
                {bar.capacity != null ? `/${bar.capacity.toFixed(1)}` : ""}{" "}
                {bar.unit} · {formatPct(bar.utilizationPct)}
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
      <div className="arction-alloc-container__header">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind">{data.subtitle}</span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title">{data.name}</div>
        <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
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
      <div className="arction-alloc-container__header">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind">ComputePartition</span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title">{data.name}</div>
        <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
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
        <div className="arction-rf-node__title">{data.name}</div>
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
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind">{data.subtitle}</span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-rf-node__title">{data.name}</div>
      <div className="arction-rf-node__metric arction-mono">
        <span>{data.entityId}</span>
        {data.demandSummary && <span>{data.demandSummary}</span>}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  allocationNodeContainer: AllocationNodeContainer,
  partitionContainer: PartitionContainer,
  unallocatedContainer: UnallocatedContainer,
  allocatedFunctionNode: AllocatedFunctionCard,
};

export interface AllocationLoadViewProps {
  model: PagesModelBundle;
  filter: FilterCriteria;
  selectedEntityId?: string | null;
  traceChain?: TraceabilityChain | null;
  readonly: boolean;
  onSelectEntity?: (entityId: string | null) => void;
}

export function AllocationLoadView({
  model,
  filter,
  selectedEntityId = null,
  traceChain = null,
  readonly,
  onSelectEntity,
}: AllocationLoadViewProps) {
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
      applyAllocationHighlights(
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
      data-testid="allocation-load-view"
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
        onNodeClick={(_event, node) => {
          if (node.data.role !== "unallocated_group") {
            onSelectEntity?.(node.id);
          }
        }}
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
