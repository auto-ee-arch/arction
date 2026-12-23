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
  buildCommunicationGraph,
  layoutCommunicationGraph,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
} from "./communicationLayout";
import type { FilterCriteria } from "./search";
import type { PagesModelBundle } from "./types";

function HardwareNodeCard({ data }: NodeProps<CommunicationFlowNode>) {
  const classes = [
    "arction-rf-node",
    `arction-rf-node--status-${data.status}`,
    data.isContext ? "arction-rf-node--context" : "",
    data.isHighlighted ? "arction-rf-node--highlighted" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={classes}
      data-testid={`rf-node-${data.entityId}`}
      data-node-id={data.entityId}
      data-node-role="node"
      data-status={data.status}
      data-layout-source={data.layoutSource}
      data-x={String(data.layoutX)}
      data-y={String(data.layoutY)}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind">{data.subtitle}</span>
        <span className={`arction-badge arction-badge--${data.status}`}>
          {data.status}
        </span>
      </div>
      <div className="arction-rf-node__title">{data.name}</div>
      <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      {(data.domain || data.owner) && (
        <div className="arction-rf-node__metric arction-muted">
          <span>{data.domain ?? ""}</span>
          <span>{data.owner ?? ""}</span>
        </div>
      )}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

function NetworkNodeCard({ data }: NodeProps<CommunicationFlowNode>) {
  const classes = [
    "arction-rf-node",
    "arction-rf-node--network",
    `arction-rf-node--status-${data.status}`,
    data.isContext ? "arction-rf-node--context" : "",
    data.isHighlighted ? "arction-rf-node--highlighted" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const utilText =
    data.peakUtilizationPct !== null &&
    data.peakUtilizationPct !== undefined &&
    Number.isFinite(data.peakUtilizationPct)
      ? `${data.peakUtilizationPct.toFixed(1)}%`
      : "unbounded";

  const bwText =
    data.peakMbps !== undefined
      ? data.maxBandwidthMbps !== null && data.maxBandwidthMbps !== undefined
        ? `${data.peakMbps.toFixed(2)} / ${data.maxBandwidthMbps.toFixed(1)} Mbps`
        : `${data.peakMbps.toFixed(2)} Mbps`
      : "0.00 Mbps";

  return (
    <div
      className={classes}
      data-testid={`rf-node-${data.entityId}`}
      data-node-id={data.entityId}
      data-node-role="network"
      data-status={data.status}
      data-layout-source={data.layoutSource}
      data-x={String(data.layoutX)}
      data-y={String(data.layoutY)}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind">{data.subtitle}</span>
        <span className={`arction-badge arction-badge--${data.status}`}>
          {data.status}
        </span>
      </div>
      <div className="arction-rf-node__title">{data.name}</div>
      <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      <div className="arction-rf-node__metric arction-mono">
        <span>{bwText}</span>
        <strong>{utilText}</strong>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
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
  readonly: boolean;
  onSelectEntity?: (entityId: string | null) => void;
}

export function CommunicationTopologyView({
  model,
  filter,
  selectedEntityId = null,
  readonly,
  onSelectEntity,
}: CommunicationTopologyViewProps) {
  const graphInput = useMemo(
    () => buildCommunicationGraph(model, filter, selectedEntityId),
    [model, filter, selectedEntityId],
  );

  const layoutOverride = model.layouts.communication ?? null;
  const [layoutState, setLayoutState] = useState<{
    nodes: CommunicationFlowNode[];
    edges: CommunicationFlowEdge[];
    ready: boolean;
  }>({
    nodes: [],
    edges: [],
    ready: false,
  });

  useEffect(() => {
    let cancelled = false;
    void layoutCommunicationGraph(graphInput, layoutOverride).then((result) => {
      if (!cancelled) {
        setLayoutState({
          nodes: result.nodes,
          edges: result.edges,
          ready: true,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [graphInput, layoutOverride]);

  return (
    <div
      className="arction-canvas-host"
      data-testid="communication-topology-view"
      data-layout-ready={layoutState.ready ? "true" : "false"}
    >
      <ReactFlow
        nodes={layoutState.nodes}
        edges={layoutState.edges}
        nodeTypes={NODE_TYPES}
        fitView
        nodesDraggable={!readonly}
        nodesConnectable={!readonly}
        elementsSelectable
        deleteKeyCode={readonly ? null : "Backspace"}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_event, node) => onSelectEntity?.(node.id)}
      >
        <Background color="#334155" gap={20} />
        <Controls showInteractive={!readonly} />
      </ReactFlow>
    </div>
  );
}
