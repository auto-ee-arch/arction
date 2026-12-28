import { layoutTopology, useUnconnectedNodes } from "./unconnectedNodes";
import {
  Handle,
  Position,
  type EdgeTypes,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { EdgeTooltipContent } from "./EdgeTooltip";
import { FlowCanvas, useAsyncFlowLayout } from "./flowCanvas";
import type { FlowActions } from "./flowInteraction";
import { resolvePowerModes, statusBadgeClass } from "./format";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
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
import type { PagesModelBundle, ViewLayout } from "./types";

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
      {(data.handles ?? []).map((h) => (
        <Handle
          isConnectable={data.role === "power_channel" ? false : undefined}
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
      {data.role === "node" && !data.handles?.some((h) => h.type === "target") && (
        <Handle type="target" position={Position.Top} />
      )}
      {data.role !== "power_channel" && !data.handles?.some((h) => h.type === "source") && (
        <Handle type="source" position={Position.Bottom} />
      )}
      {data.role === "power_channel" ? <>
        <strong className="arction-ellipsis" title={data.name}>{data.name}</strong>
        <span className="arction-ellipsis" title={data.metricText}>{data.metricText}</span>
        <small>{data.redundancyLabel} {data.efficiencyPct != null && `η ${data.efficiencyPct}%`}</small>
      </> : <>
      <div className="arction-rf-node__header">
        {data.branch && <button type="button" className="nodrag arction-branch-toggle"
          aria-label={(data.branch.collapsed ? "Expand " : "Collapse ") + data.name}
          aria-expanded={!data.branch.collapsed}
          onClick={e => {e.stopPropagation(); data.branch?.toggle();}}>
          {data.branch.collapsed ? "▸" : "▾"}
        </button>}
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
      </>}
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

export interface PowerTopologyViewProps extends FlowActions {
  model: PagesModelBundle;
  filter: FilterCriteria;
  activePowerMode: string;
  onPowerModeChange: (mode: string) => void;
  revealNodeId?: string | null;
  onDismissReveal?: () => void;
  selectedEntityId?: string | null;
  traceChain?: TraceabilityChain | null;
  readonly: boolean;
  onSelectEntity?: (entityId: string | null) => void;
}

export function PowerTopologyView({
  model,
  filter,
  activePowerMode,
  onPowerModeChange,
  selectedEntityId = null, initialFocus, revealNodeId, onDismissReveal,
  traceChain = null,
  readonly,
  onSelectEntity,
  onSaveNodeLayouts,
  onCanvasConnect,
}: PowerTopologyViewProps) {
  const powerModes = useMemo(() => resolvePowerModes(model), [model]);

  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  // Build structural power graph only when model or Domain/Team scope changes;
  // PowerMode updates are applied synchronously without re-running ELKjs.
  const { visibility, toggle } = useUnconnectedNodes(
    model, scope, "power", revealNodeId ?? initialFocus ?? null, onDismissReveal,
  );
  const [collapsed,setCollapsed] = useState<string[]>([]);
  const graphInput = useMemo(() => {
    const graph = buildPowerGraph(model, scope, powerModes[0] ?? "normal", visibility);
    const children = new Map<string,string[]>();
    const supplied = new Set<string>();
    for (const edge of graph.edges) {
      children.set(edge.source, [...children.get(edge.source) ?? [], edge.target]);
      supplied.add(edge.target);
    }
    for (const n of graph.nodes) {
      if (n.data.role === "power_channel" || !children.has(n.id)) continue;
      const folded = collapsed.includes(n.id);
      n.data.branch = {collapsed:folded, toggle:() =>
        setCollapsed(folded ? collapsed.filter(id => id !== n.id) : [...collapsed,n.id])};
    }
    if (!collapsed.length) return graph;
    // Keep a dual-fed load if any path from a supply remains visible.
    const visible = new Set(graph.nodes.filter(n => !supplied.has(n.id)).map(n => n.id));
    for (const id of visible) {
      if (!collapsed.includes(id)) for (const child of children.get(id) ?? []) visible.add(child);
    }
    return {nodes:graph.nodes.filter(n => visible.has(n.id)),
      edges:graph.edges.filter(e => !collapsed.includes(e.source) && visible.has(e.source) && visible.has(e.target))};
  }, [model, scope, powerModes, visibility, collapsed]);

  const layoutOverride = model.layouts.power ?? null;
  const runLayout = useCallback(
    (
      graph: { nodes: PowerFlowNode[]; edges: PowerFlowEdge[] },
      override?: ViewLayout | null,
    ) => layoutTopology(graph, override, visibility.ids, layoutPowerGraph),
    [visibility],
  );

  const {
    layoutState,
    handleNodesChange,
    handleConnect,
    handleNodeDragStop,
    decorateNodes,
    decorateEdgesForDrag,
  } = useAsyncFlowLayout<PowerFlowNode, PowerFlowEdge>({
    graphInput,
    layoutOverride,
    layoutGraph: runLayout,
    readonly,
    onSaveNodeLayouts,
    onCanvasConnect,
  });

  const displayedGraph = useMemo(() => {
    const highlighted = applyPowerHighlights(
      layoutState,
      model,
      activePowerMode,
      filter.query,
      selectedEntityId,
      traceChain,
    );
    const nodes = decorateNodes(highlighted.nodes);
    const edges = decorateEdgesForDrag(highlighted.edges, nodes);
    return { nodes, edges };
  }, [
    layoutState,
    model,
    activePowerMode,
    filter.query,
    selectedEntityId,
    traceChain,
    decorateNodes,
    decorateEdgesForDrag,
  ]);

  const modeThreshold =
    model.budgets.power.mode_thresholds[activePowerMode] ?? {
      warning_pct: model.budgets.power.warning_pct,
      error_pct: model.budgets.power.error_pct,
    };

  return (
    <FlowCanvas
      selectedEntityId={selectedEntityId} initialFocus={initialFocus}
      onOverview={() => setCollapsed([])}
      testId="power-topology-view"
      withSubbar
      hostDataAttributes={{ "data-power-mode": activePowerMode }}
      subbar={
        <div className="arction-subbar arction-power-controls" role="region" aria-label="Power Topology Controls">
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
          {toggle}
          {activePowerMode === "sleep" && (
            <span className="arction-mode-hint">Quiescent / Dark Current</span>
          )}
          <span className="arction-muted arction-mono">
            warn &gt; {modeThreshold.warning_pct.toFixed(0)}% · err &gt;{" "}
            {modeThreshold.error_pct.toFixed(0)}%
          </span>
          <span className="arction-redundancy-pill">Dual-Fed N-1 Highlighted</span>
        </div>
      }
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
      buildEdgeTooltip={(edge) => buildPowerEdgeTooltip(edge, activePowerMode)}
    />
  );
}
