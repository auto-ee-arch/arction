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
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  computeTooltipPosition,
  EdgeTooltip,
  type EdgeTooltipContent,
  type EdgeTooltipState,
} from "./EdgeTooltip";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
import { statusBadgeClass } from "./format";
import {
  applyPowerHighlights,
  buildPowerGraph,
  layoutPowerGraph,
  type PowerFlowEdge,
  type PowerFlowNode,
  type PowerNodeData,
} from "./powerLayout";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import type { NodeLayout, PagesModelBundle } from "./types";

interface PowerCardFrameProps {
  data: PowerNodeData;
  roleClass: string;
  children?: ReactNode;
}

function PowerCardFrame({ data, roleClass, children }: PowerCardFrameProps) {
  const classes = [
    "arction-rf-node",
    roleClass,
    `arction-rf-node--status-${data.status}`,
    data.isRedundant ? "arction-rf-node--redundant" : "",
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
      data-redundant={data.isRedundant ? "true" : "false"}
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
          <Handle type="target" position={Position.Top} />
          <Handle type="source" position={Position.Bottom} />
        </>
      )}
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind">
          {data.subtitle}
          {data.voltageLabel ? ` · ${data.voltageLabel}` : ""}
        </span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-rf-node__title" title={data.name}>
        {data.name}
      </div>
      <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      {(data.redundancyLabel || data.efficiencyPct !== undefined) && (
        <div className="arction-power-tags">
          {data.redundancyLabel && (
            <span className="arction-redundancy-pill">{data.redundancyLabel}</span>
          )}
          {data.efficiencyPct !== undefined && (
            <span className="arction-efficiency-pill">η {data.efficiencyPct}%</span>
          )}
        </div>
      )}
      <div className="arction-rf-node__metric arction-mono">
        <span>{data.metricText}</span>
      </div>
      {data.utilizationPct !== null && (
        <div className="arction-dim-bar__track arction-power-bar">
          <div
            className={`arction-dim-bar__fill arction-dim-bar__fill--${data.status}`}
            style={{ width: `${Math.min(100, Math.max(0, data.utilizationPct))}%` }}
          />
        </div>
      )}
      {children}
    </div>
  );
}

function PowerRailCard({ data }: NodeProps<PowerFlowNode>) {
  return <PowerCardFrame data={data} roleClass="arction-rf-node--power-rail" />;
}

function PowerChannelCard({ data }: NodeProps<PowerFlowNode>) {
  return <PowerCardFrame data={data} roleClass="arction-rf-node--power-channel" />;
}

function PowerConsumerCard({ data }: NodeProps<PowerFlowNode>) {
  return <PowerCardFrame data={data} roleClass="arction-rf-node--power-consumer" />;
}

const NODE_TYPES: NodeTypes = {
  powerRailNode: PowerRailCard,
  powerChannelNode: PowerChannelCard,
  powerConsumerNode: PowerConsumerCard,
};

const EDGE_TYPES: EdgeTypes = {
  orthogonalElk: OrthogonalElkEdge,
};

function buildPowerEdgeTooltip(
  edge: PowerFlowEdge,
  activePowerMode: string,
): EdgeTooltipContent {
  const data = edge.data;
  const isRedundant = data?.isRedundant ?? false;
  const shareRatio = data?.shareRatio;
  const kindLabel = isRedundant
    ? shareRatio != null && shareRatio < 1
      ? `Dual-Fed PowerChannel (Share ${Math.round(shareRatio * 100)}%)`
      : "N-1 Redundant PowerChannel (100%)"
    : "PowerChannel";

  const details: Array<{ label: string; value: string }> = [
    { label: "Flow", value: `${edge.source} -> ${edge.target}` },
    { label: `Load (${activePowerMode})`, value: data?.metricText ?? "0.00 W" },
  ];
  if (data?.voltageV != null) {
    details.push({ label: "Voltage", value: `${data.voltageV.toFixed(0)}V` });
  }
  if (data?.efficiencyPct !== undefined) {
    details.push({ label: "Efficiency", value: `${data.efficiencyPct}% (DC-DC)` });
  }

  return {
    title: data?.channelName ?? edge.id,
    id: data?.channelId ?? edge.id,
    kindLabel,
    status: data?.status,
    details,
  };
}

export interface PowerTopologyViewProps {
  model: PagesModelBundle;
  filter: FilterCriteria;
  activePowerMode: string;
  onPowerModeChange: (mode: string) => void;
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

export function PowerTopologyView({
  model,
  filter,
  activePowerMode,
  onPowerModeChange,
  selectedEntityId = null,
  traceChain = null,
  readonly,
  onSelectEntity,
  onSaveNodeLayouts,
  onCanvasConnect,
}: PowerTopologyViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [edgeTooltip, setEdgeTooltip] = useState<EdgeTooltipState | null>(null);
  const [dragPositions, setDragPositions] = useState<
    Record<string, { x: number; y: number }>
  >({});

  const powerModes = useMemo(
    () =>
      model.budgets.power.power_modes.length > 0
        ? model.budgets.power.power_modes
        : model.power_modes,
    [model],
  );

  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  // Build structural power graph only when model or Domain/Team scope changes;
  // PowerMode updates are applied synchronously without re-running ELKjs.
  const graphInput = useMemo(
    () => buildPowerGraph(model, scope, powerModes[0] ?? "normal"),
    [model, scope, powerModes],
  );

  const layoutOverride = model.layouts.power ?? null;
  const [layoutState, setLayoutState] = useState<{
    nodes: PowerFlowNode[];
    edges: PowerFlowEdge[];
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
    void layoutPowerGraph(graphInput, layoutOverride)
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
    const highlighted = applyPowerHighlights(
      layoutState,
      model,
      activePowerMode,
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
  }, [
    layoutState,
    model,
    activePowerMode,
    filter.query,
    selectedEntityId,
    traceChain,
    readonly,
    dragPositions,
  ]);

  const handleNodesChange = (changes: NodeChange<PowerFlowNode>[]) => {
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
    node: PowerFlowNode,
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

  const modeThreshold =
    model.budgets.power.mode_thresholds[activePowerMode] ?? {
      warning_pct: model.budgets.power.warning_pct,
      error_pct: model.budgets.power.error_pct,
    };

  const updateTooltipFromEvent = (
    event: React.MouseEvent,
    edge: PowerFlowEdge,
  ) => {
    const rect = hostRef.current?.getBoundingClientRect();
    const pos = rect
      ? computeTooltipPosition(event.clientX, event.clientY, rect)
      : { x: 16, y: 16 };
    setEdgeTooltip({
      content: buildPowerEdgeTooltip(edge, activePowerMode),
      x: pos.x,
      y: pos.y,
    });
  };

  return (
    <div
      ref={hostRef}
      className="arction-canvas-host arction-canvas-host--with-subbar"
      data-testid="power-topology-view"
      data-power-mode={activePowerMode}
      data-layout-ready={layoutState.ready ? "true" : "false"}
    >
      <div className="arction-subbar" role="region" aria-label="Power Topology Controls">
        <label className="arction-inline-label">
          <span>Power Mode</span>
          <select
            aria-label="Power Mode"
            value={activePowerMode}
            onChange={(e) => onPowerModeChange(e.target.value)}
          >
            {powerModes.map((mode) => (
              <option key={mode} value={mode}>
                {mode}
              </option>
            ))}
          </select>
        </label>
        {activePowerMode === "sleep" && (
          <span className="arction-mode-hint">Quiescent / Dark Current</span>
        )}
        <span className="arction-muted arction-mono">
          warn &gt; {modeThreshold.warning_pct.toFixed(0)}% · err &gt;{" "}
          {modeThreshold.error_pct.toFixed(0)}%
        </span>
        <span className="arction-redundancy-pill">Dual-Fed N-1 Highlighted</span>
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
    </div>
  );
}
