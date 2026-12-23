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
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  applyCommunicationHighlights,
  buildCommunicationGraph,
  layoutCommunicationGraph,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
  type CommunicationNodeData,
} from "./communicationLayout";
import { formatBandwidthUtilization, statusBadgeClass } from "./format";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import type { PagesModelBundle } from "./types";

interface TopologyNodeFrameProps {
  data: CommunicationNodeData;
  roleClass?: string;
  children?: ReactNode;
}

function TopologyNodeFrame({ data, roleClass, children }: TopologyNodeFrameProps) {
  const classes = [
    "arction-rf-node",
    roleClass ?? "",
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
        <span className="arction-rf-node__kind">{data.subtitle}</span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-rf-node__title">{data.name}</div>
      <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      {children}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

function HardwareNodeCard({ data }: NodeProps<CommunicationFlowNode>) {
  return (
    <TopologyNodeFrame data={data}>
      {(data.domain || data.owner) && (
        <div className="arction-rf-node__metric arction-muted">
          <span>{data.domain ?? ""}</span>
          <span>{data.owner ?? ""}</span>
        </div>
      )}
    </TopologyNodeFrame>
  );
}

function NetworkNodeCard({ data }: NodeProps<CommunicationFlowNode>) {
  const utilText = formatBandwidthUtilization(
    data.peakUtilizationPct,
    data.maxBandwidthMbps,
  );

  const bwText =
    data.peakMbps !== undefined
      ? data.maxBandwidthMbps !== null && data.maxBandwidthMbps !== undefined
        ? `${data.peakMbps.toFixed(2)} / ${data.maxBandwidthMbps.toFixed(1)} Mbps`
        : `${data.peakMbps.toFixed(2)} Mbps`
      : "0.00 Mbps";

  return (
    <TopologyNodeFrame data={data} roleClass="arction-rf-node--network">
      <div className="arction-rf-node__metric arction-mono">
        <span>{bwText}</span>
        <strong>{utilText}</strong>
      </div>
    </TopologyNodeFrame>
  );
}

const NODE_TYPES: NodeTypes = {
  hardwareNode: HardwareNodeCard,
  networkNode: NetworkNodeCard,
};

export interface CommunicationTopologyViewProps {
  model: PagesModelBundle;
  filter: FilterCriteria;
  selectedEntityId?: string | null;
  traceChain?: TraceabilityChain | null;
  readonly: boolean;
  onSelectEntity?: (entityId: string | null) => void;
}

export function CommunicationTopologyView({
  model,
  filter,
  selectedEntityId = null,
  traceChain = null,
  readonly,
  onSelectEntity,
}: CommunicationTopologyViewProps) {
  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  const graphInput = useMemo(
    () => buildCommunicationGraph(model, scope),
    [model, scope],
  );

  const layoutOverride = model.layouts.communication ?? null;
  const [layoutState, setLayoutState] = useState<{
    nodes: CommunicationFlowNode[];
    edges: CommunicationFlowEdge[];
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
    void layoutCommunicationGraph(graphInput, layoutOverride)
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
      applyCommunicationHighlights(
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
      data-testid="communication-topology-view"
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
        onEdgeClick={(_event, edge) => onSelectEntity?.(edge.id)}
        onPaneClick={() => onSelectEntity?.(null)}
      >
        <Background color="#334155" gap={20} />
        <Controls showInteractive={!readonly} />
      </ReactFlow>
    </div>
  );
}
