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
import type { PagesModelBundle } from "./types";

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
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind">
          {data.subtitle}
          {data.voltageLabel ? ` · ${data.voltageLabel}` : ""}
        </span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-rf-node__title">{data.name}</div>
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
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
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

export interface PowerTopologyViewProps {
  model: PagesModelBundle;
  filter: FilterCriteria;
  activePowerMode: string;
  onPowerModeChange: (mode: string) => void;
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
  selectedEntityId = null,
  traceChain = null,
  readonly,
  onSelectEntity,
}: PowerTopologyViewProps) {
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
      applyPowerHighlights(
        layoutState,
        model,
        activePowerMode,
        filter.query,
        selectedEntityId,
        traceChain,
      ),
    [layoutState, model, activePowerMode, filter.query, selectedEntityId, traceChain],
  );

  const modeThreshold =
    model.budgets.power.mode_thresholds[activePowerMode] ?? {
      warning_pct: model.budgets.power.warning_pct,
      error_pct: model.budgets.power.error_pct,
    };

  return (
    <div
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
    </div>
  );
}
