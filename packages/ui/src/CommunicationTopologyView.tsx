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
  applyCommunicationHighlights,
  buildCommunicationGraph,
  layoutCommunicationGraph,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
  type CommunicationNodeData,
  type DisplayPort,
  type PortProtocolKind,
} from "./communicationLayout";
import {
  computeTooltipPosition,
  EdgeTooltip,
  type EdgeTooltipContent,
  type EdgeTooltipState,
} from "./EdgeTooltip";
import { formatBandwidthUtilization, formatPct, statusBadgeClass } from "./format";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import {
  resolveNetworkTopology,
  type NodeLayout,
  type PagesModelBundle,
} from "./types";

function SwitchGlyph() {
  return (
    <svg
      className="arction-switch-glyph"
      width="15"
      height="15"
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
  );
}

function BusGlyph() {
  return (
    <svg
      className="arction-bus-glyph"
      width="16"
      height="14"
      viewBox="0 0 24 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="2" y1="6" x2="22" y2="6" />
      <line x1="6" y1="6" x2="6" y2="14" />
      <line x1="12" y1="6" x2="12" y2="14" />
      <line x1="18" y1="6" x2="18" y2="14" />
      <circle cx="6" cy="6" r="1.5" fill="currentColor" />
      <circle cx="12" cy="6" r="1.5" fill="currentColor" />
      <circle cx="18" cy="6" r="1.5" fill="currentColor" />
    </svg>
  );
}

function ChipGlyph() {
  return (
    <svg
      className="arction-chip-glyph"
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
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </svg>
  );
}

function PortProtocolIcon({ kind }: { kind: PortProtocolKind }) {
  if (kind === "ethernet") {
    return (
      <svg
        className="arction-port-icon arction-port-icon--eth"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <rect x="2" y="3" width="12" height="10" rx="1.5" />
        <path d="M5 10V7M8 10V7M11 10V7" />
      </svg>
    );
  }
  if (kind === "can") {
    return (
      <svg
        className="arction-port-icon arction-port-icon--can"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <path d="M1 8h14M5 5v6M11 5v6" />
      </svg>
    );
  }
  if (kind === "lin") {
    return (
      <svg
        className="arction-port-icon arction-port-icon--lin"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <path d="M1 11h3V5h4v6h3V5h4" />
      </svg>
    );
  }
  return (
    <svg
      className="arction-port-icon"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="4" />
    </svg>
  );
}

function PortChip({
  port,
  alignRight = false,
  inlineSideHandle = false,
}: {
  port: DisplayPort;
  alignRight?: boolean;
  inlineSideHandle?: boolean;
}) {
  const showLeftHandle = inlineSideHandle && port.side === "left";
  const showRightHandle = inlineSideHandle && port.side === "right";
  const handleClass = `arction-port-handle arction-port-handle--${port.protocolKind}${
    port.isSpare ? " arction-port-handle--spare" : ""
  }`;

  return (
    <div
      className={[
        "arction-port-chip",
        `arction-port-chip--${port.protocolKind}`,
        port.isSpare ? "arction-port-chip--spare" : "",
        alignRight ? "arction-port-chip--right" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-port-id={port.id}
      data-port-phy={port.phy ?? ""}
      data-port-spare={port.isSpare ? "true" : "false"}
      title={`${port.label}${port.phy ? ` (${port.phy})` : ""}${port.isSpare ? " · unused" : ""}`}
    >
      {showLeftHandle && (
        <>
          <Handle
            id={port.handleId}
            type="source"
            position={Position.Left}
            style={{ left: "-13.5px", top: "50%" }}
            className={handleClass}
          />
          <Handle
            id={port.handleId}
            type="target"
            position={Position.Left}
            style={{ left: "-13.5px", top: "50%" }}
            className={handleClass}
          />
        </>
      )}
      <PortProtocolIcon kind={port.protocolKind} />
      <span className="arction-port-chip__label arction-mono">{port.label}</span>
      {port.phy && (
        <span className="arction-port-chip__phy arction-mono">{port.phy}</span>
      )}
      {showRightHandle && (
        <>
          <Handle
            id={port.handleId}
            type="source"
            position={Position.Right}
            style={{ right: "-13.5px", top: "50%" }}
            className={handleClass}
          />
          <Handle
            id={port.handleId}
            type="target"
            position={Position.Right}
            style={{ right: "-13.5px", top: "50%" }}
            className={handleClass}
          />
        </>
      )}
    </div>
  );
}

function PortHandles({ ports }: { ports: DisplayPort[] }) {
  return (
    <>
      {ports.map((port) => {
        const position =
          port.side === "left"
            ? Position.Left
            : port.side === "right"
              ? Position.Right
              : port.side === "top"
                ? Position.Top
                : Position.Bottom;
        const style =
          position === Position.Left || position === Position.Right
            ? { top: `${port.offsetPx}px` }
            : { left: `${port.offsetPx}px` };
        return (
          <span key={port.handleId}>
            <Handle
              id={port.handleId}
              type="source"
              position={position}
              style={style}
              className={`arction-port-handle arction-port-handle--${port.protocolKind}${
                port.isSpare ? " arction-port-handle--spare" : ""
              }`}
            />
            <Handle
              id={port.handleId}
              type="target"
              position={position}
              style={style}
              className={`arction-port-handle arction-port-handle--${port.protocolKind}${
                port.isSpare ? " arction-port-handle--spare" : ""
              }`}
            />
          </span>
        );
      })}
    </>
  );
}

function FallbackHandles() {
  return (
    <>
      <Handle id="left-target" type="target" position={Position.Left} />
      <Handle id="left-source" type="source" position={Position.Left} />
      <Handle id="right-target" type="target" position={Position.Right} />
      <Handle id="right-source" type="source" position={Position.Right} />
    </>
  );
}

interface TopologyNodeFrameProps {
  data: CommunicationNodeData;
  roleClass?: string;
  showFallbackHandles?: boolean;
  icon?: ReactNode;
  children?: ReactNode;
}

function TopologyNodeFrame({
  data,
  roleClass,
  showFallbackHandles = false,
  icon,
  children,
}: TopologyNodeFrameProps) {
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
      data-node-kind={data.nodeKind}
      data-network-topology={data.networkTopology}
      data-parent-id={data.parentEntityId}
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
      data-layout-source={data.layoutSource}
      data-x={String(data.layoutX)}
      data-y={String(data.layoutY)}
    >
      {showFallbackHandles && <FallbackHandles />}
      <div className="arction-rf-node__header">
        <span className="arction-rf-node__kind arction-rf-node__kind--with-icon">
          {icon}
          <span>{data.subtitle}</span>
        </span>
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
      </div>
      <div className="arction-rf-node__title" title={data.name}>
        {data.name}
      </div>
      <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      {children}
    </div>
  );
}

function formatBandwidthSummary(data: CommunicationNodeData): {
  bwText: string;
  utilText: string;
} {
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
  return { bwText, utilText };
}

function HardwareNodeCard({ data }: NodeProps<CommunicationFlowNode>) {
  const ports = data.ports ?? [];
  const sidePorts = ports.filter((p) => p.side === "left" || p.side === "right");
  const tbPorts = ports.filter((p) => p.side === "top" || p.side === "bottom");

  return (
    <TopologyNodeFrame
      data={data}
      icon={<ChipGlyph />}
      showFallbackHandles={ports.length === 0}
    >
      {tbPorts.length > 0 && <PortHandles ports={tbPorts} />}
      {sidePorts.length > 0 && (
        <div className="arction-port-list">
          {sidePorts.map((port) => (
            <PortChip
              key={port.id}
              port={port}
              alignRight={port.side === "right"}
              inlineSideHandle
            />
          ))}
        </div>
      )}
      {tbPorts.length > 0 && (
        <div
          className="arction-port-row"
          style={{
            gridTemplateColumns: `repeat(${tbPorts.length}, minmax(0, 1fr))`,
          }}
        >
          {tbPorts.map((port) => (
            <PortChip key={port.id} port={port} />
          ))}
        </div>
      )}
      {ports.length === 0 && (data.domain || data.owner) && (
        <div className="arction-rf-node__metric arction-muted">
          <span>{data.domain ?? ""}</span>
          <span>{data.owner ?? ""}</span>
        </div>
      )}
    </TopologyNodeFrame>
  );
}

function SwitchNodeCard({ data }: NodeProps<CommunicationFlowNode>) {
  const ports = data.ports ?? [];
  const topPorts = ports.filter((p) => p.side === "top");
  const leftPorts = ports.filter((p) => p.side === "left");
  const rightPorts = ports.filter((p) => p.side === "right");

  return (
    <TopologyNodeFrame
      data={data}
      roleClass="arction-rf-node--switch"
      icon={<SwitchGlyph />}
      showFallbackHandles={ports.length === 0}
    >
      {topPorts.length > 0 && <PortHandles ports={topPorts} />}
      {data.hostedNetworkLabel && (
        <div className="arction-switch-net-pill arction-mono" title={data.hostedNetworkLabel}>
          <span
            className={`arction-status-dot arction-status-dot--${
              data.hostedNetworkStatus ?? "ok"
            }`}
          />
          <span className="arction-ellipsis">{data.hostedNetworkLabel}</span>
        </div>
      )}
      {topPorts.length > 0 && (
        <div className="arction-switch-top-ports">
          {topPorts.map((port) => (
            <PortChip key={port.id} port={port} />
          ))}
        </div>
      )}
      {(leftPorts.length > 0 || rightPorts.length > 0) && (
        <div className="arction-switch-port-grid">
          <div className="arction-switch-port-col">
            {leftPorts.map((port) => (
              <PortChip key={port.id} port={port} inlineSideHandle />
            ))}
          </div>
          <div className="arction-switch-port-col arction-switch-port-col--right">
            {rightPorts.map((port) => (
              <PortChip key={port.id} port={port} alignRight inlineSideHandle />
            ))}
          </div>
        </div>
      )}
      {ports.length === 0 && (
        <div className="arction-rf-node__metric arction-mono">
          <span>
            {data.connectedPortCount !== undefined
              ? `${data.connectedPortCount} P2P ports`
              : "Switched P2P"}
          </span>
          <span>{data.owner ?? data.domain ?? ""}</span>
        </div>
      )}
    </TopologyNodeFrame>
  );
}

function IntegratedHostContainer({ data }: NodeProps<CommunicationFlowNode>) {
  const hostPorts = data.hostPorts ?? [];
  const externalSidePorts = data.externalSidePorts ?? [];
  const busPorts = data.busPorts ?? [];
  const hostBlockH = data.hostBlockHeight ?? 74;
  const hostPinTop = data.hostPinTop ?? 82 + hostBlockH;

  const classes = [
    "arction-alloc-container",
    "arction-integrated-host-container",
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
      data-node-kind={data.nodeKind}
      data-integrated-host="true"
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
      data-layout-source={data.layoutSource}
      data-x={String(data.layoutX)}
      data-y={String(data.layoutY)}
    >
      {hostPorts.map((port) => (
        <span key={port.handleId}>
          <Handle
            id={port.handleId}
            type="source"
            position={Position.Bottom}
            style={{
              left: `${port.offsetPx}px`,
              top: `${hostPinTop}px`,
              bottom: "auto",
            }}
            className="arction-port-handle arction-port-handle--ethernet"
          />
          <Handle
            id={port.handleId}
            type="target"
            position={Position.Bottom}
            style={{
              left: `${port.offsetPx}px`,
              top: `${hostPinTop}px`,
              bottom: "auto",
            }}
            className="arction-port-handle arction-port-handle--ethernet"
          />
        </span>
      ))}
      {externalSidePorts.length > 0 && <PortHandles ports={externalSidePorts} />}
      {busPorts.length > 0 && <PortHandles ports={busPorts} />}

      <div className="arction-integrated-host__header">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind arction-rf-node__kind--with-icon">
            <ChipGlyph />
            <span>{data.subtitle}</span>
          </span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title arction-ellipsis" title={data.name}>
          {data.name}
        </div>
        <div className="arction-rf-node__id arction-mono">{data.entityId}</div>
      </div>

      {hostPorts.length > 0 && (
        <div
          className="arction-integrated-host__compute-box"
          style={{ height: `${hostBlockH}px` }}
        >
          <div className="arction-integrated-host__compute-label">
            <ChipGlyph />
            <span>Host Compute Complex</span>
          </div>
          <div
            className="arction-port-row"
            style={{
              gridTemplateColumns: `repeat(${hostPorts.length}, minmax(0, 1fr))`,
            }}
          >
            {hostPorts.map((port) => (
              <PortChip key={port.id} port={port} />
            ))}
          </div>
        </div>
      )}

      {busPorts.length > 0 && (
        <div
          className="arction-integrated-host__bus-footer"
          style={{
            gridTemplateColumns: `repeat(${busPorts.length}, minmax(0, 1fr))`,
          }}
        >
          {busPorts.map((port) => (
            <PortChip key={port.id} port={port} />
          ))}
        </div>
      )}
    </div>
  );
}

function BusNetworkRail({ data }: NodeProps<CommunicationFlowNode>) {
  const { bwText, utilText } = formatBandwidthSummary(data);
  const utilPct = data.peakUtilizationPct;
  const pillW = data.busRailPillWidth ?? 286;
  const pins = data.busTapPins ?? [];

  const classes = [
    "arction-bus-rail-node",
    `arction-bus-rail-node--status-${data.status}`,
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
      data-network-topology={data.networkTopology}
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
      data-layout-source={data.layoutSource}
      data-x={String(data.layoutX)}
      data-y={String(data.layoutY)}
    >
      {pins.length > 0 ? (
        pins.map((pin) => {
          const position = pin.side === "top" ? Position.Top : Position.Bottom;
          return (
            <span key={pin.handleId}>
              <Handle
                id={pin.handleId}
                type="target"
                position={position}
                style={{ left: `${pin.offsetX}px` }}
                className={`arction-bus-tap-handle arction-bus-tap-handle--${pin.status}`}
              />
              <Handle
                id={pin.handleId}
                type="source"
                position={position}
                style={{ left: `${pin.offsetX}px` }}
                className={`arction-bus-tap-handle arction-bus-tap-handle--${pin.status}`}
              />
              <span
                className={`arction-bus-rail__junction arction-bus-rail__junction--${pin.status}`}
                style={{ left: `${pin.offsetX}px` }}
                aria-hidden="true"
              />
              <span
                className={`arction-bus-rail__stub arction-bus-rail__stub--${pin.side} arction-bus-rail__stub--${pin.status}`}
                style={{ left: `${pin.offsetX}px` }}
                aria-hidden="true"
              />
            </span>
          );
        })
      ) : (
        <FallbackHandles />
      )}

      <div className="arction-bus-rail__pill" style={{ width: `${pillW}px` }}>
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind arction-rf-node__kind--with-icon">
            <BusGlyph />
            <span>{data.subtitle}</span>
          </span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-bus-rail__title-row">
          <span className="arction-rf-node__title arction-ellipsis" title={data.name}>
            {data.name}
          </span>
          <strong className="arction-mono arction-bus-rail__util">{utilText}</strong>
        </div>
        <div className="arction-bus-rail__metric-row arction-mono">
          <span>{bwText}</span>
          {utilPct !== null && utilPct !== undefined && (
            <div className="arction-dim-bar__track arction-bus-rail__bar">
              <div
                className={`arction-dim-bar__fill arction-dim-bar__fill--${data.status}`}
                style={{ width: `${Math.min(100, Math.max(0, utilPct))}%` }}
              />
            </div>
          )}
        </div>
      </div>

      <div
        className={`arction-bus-rail__spine arction-bus-rail__spine--${data.status}`}
        style={{ left: `${pillW}px` }}
        aria-hidden="true"
      />
    </div>
  );
}

function SwitchedNetworkCard({ data }: NodeProps<CommunicationFlowNode>) {
  const { bwText, utilText } = formatBandwidthSummary(data);
  const utilPct = data.peakUtilizationPct;

  return (
    <TopologyNodeFrame
      data={data}
      roleClass="arction-rf-node--network arction-rf-node--switched"
      icon={<SwitchGlyph />}
      showFallbackHandles
    >
      <div className="arction-rf-node__metric arction-mono">
        <span>{bwText}</span>
        <strong>{utilText}</strong>
      </div>
      {utilPct !== null && utilPct !== undefined && (
        <div className="arction-dim-bar__track arction-power-bar">
          <div
            className={`arction-dim-bar__fill arction-dim-bar__fill--${data.status}`}
            style={{ width: `${Math.min(100, Math.max(0, utilPct))}%` }}
          />
        </div>
      )}
    </TopologyNodeFrame>
  );
}

function SwitchedNetworkContainer({ data }: NodeProps<CommunicationFlowNode>) {
  const { bwText, utilText } = formatBandwidthSummary(data);
  const utilPct = data.peakUtilizationPct;

  const classes = [
    "arction-alloc-container",
    "arction-switched-container",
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
      data-network-topology={data.networkTopology}
      data-status={data.status}
      data-highlighted={data.isHighlighted ? "true" : "false"}
      data-trace-role={data.traceRole}
      data-layout-source={data.layoutSource}
      data-x={String(data.layoutX)}
      data-y={String(data.layoutY)}
    >
      <div className="arction-alloc-container__header">
        <div className="arction-rf-node__header">
          <span className="arction-rf-node__kind arction-rf-node__kind--with-icon">
            <SwitchGlyph />
            <span>{data.subtitle}</span>
          </span>
          <span className={statusBadgeClass(data.status)}>{data.status}</span>
        </div>
        <div className="arction-rf-node__title" title={data.name}>
          {data.name}
        </div>
        <div className="arction-rf-node__metric arction-mono">
          <span>{bwText}</span>
          <strong>{utilText}</strong>
        </div>
        {utilPct !== null && utilPct !== undefined && (
          <div className="arction-dim-bar__track arction-power-bar">
            <div
              className={`arction-dim-bar__fill arction-dim-bar__fill--${data.status}`}
              style={{ width: `${Math.min(100, Math.max(0, utilPct))}%` }}
            />
          </div>
        )}
      </div>
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  hardwareNode: HardwareNodeCard,
  switchNode: SwitchNodeCard,
  integratedHostContainer: IntegratedHostContainer,
  busNetworkNode: BusNetworkRail,
  switchedNetworkNode: SwitchedNetworkCard,
  switchedNetworkContainer: SwitchedNetworkContainer,
};

const EDGE_TYPES: EdgeTypes = {
  orthogonalElk: OrthogonalElkEdge,
};

function buildCommunicationEdgeTooltip(
  edge: CommunicationFlowEdge,
): EdgeTooltipContent {
  const data = edge.data;
  const kindLabel = data?.isInternalHostLink
    ? "Internal Host-to-Switch Link"
    : data?.linkKind === "bus_tap"
      ? "Shared Bus Tap"
      : data?.linkKind === "direct_p2p"
        ? "Direct Point-to-Point Link"
        : "Switched Ethernet P2P Link";

  const fromLabel = data?.fromPortId
    ? `${edge.source}.${data.fromPortId}`
    : edge.source;
  const toLabel = data?.toPortId
    ? `${edge.target}.${data.toPortId}`
    : edge.target;

  const details: Array<{ label: string; value: string }> = [
    { label: "Endpoints", value: `${fromLabel} <-> ${toLabel}` },
  ];
  if (data?.networkId) {
    details.push({
      label: "Network",
      value: data.networkName
        ? `${data.networkName} (${data.networkId})`
        : data.networkId,
    });
  }
  if (data?.peakMbps !== undefined) {
    const capPart =
      data.maxBandwidthMbps != null
        ? ` / ${data.maxBandwidthMbps.toFixed(1)} Mbps`
        : " (unbounded)";
    const pctPart =
      data.peakUtilizationPct != null
        ? ` (${formatPct(data.peakUtilizationPct)})`
        : "";
    details.push({
      label: "Bandwidth",
      value: `avg ${(data.avgMbps ?? 0).toFixed(2)} · peak ${data.peakMbps.toFixed(2)} Mbps${capPart}${pctPart}`,
    });
  }

  return {
    title: data?.name ?? edge.id,
    id: data?.linkId ?? edge.id,
    kindLabel,
    status: data?.status,
    details,
  };
}

export interface CommunicationTopologyViewProps {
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

export function CommunicationTopologyView({
  model,
  filter,
  selectedEntityId = null,
  traceChain = null,
  readonly,
  onSelectEntity,
  onSaveNodeLayouts,
  onCanvasConnect,
}: CommunicationTopologyViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [selectedNetworkIds, setSelectedNetworkIds] = useState<string[]>([]);
  const [edgeTooltip, setEdgeTooltip] = useState<EdgeTooltipState | null>(null);
  const [dragPositions, setDragPositions] = useState<
    Record<string, { x: number; y: number }>
  >({});

  const availableNetworks = useMemo(
    () =>
      [...model.model.networks]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((net) => ({
          id: net.id,
          name: net.name,
          topology: resolveNetworkTopology(net),
          status: model.budgets.network.networks[net.id]?.status ?? "ok",
        })),
    [model],
  );

  const activeSelectedNetworkIds = useMemo(() => {
    const validIds = new Set(availableNetworks.map((n) => n.id));
    return selectedNetworkIds.filter((id) => validIds.has(id));
  }, [availableNetworks, selectedNetworkIds]);

  const toggleNetworkFilter = (netId: string) => {
    setSelectedNetworkIds((prev) =>
      prev.includes(netId) ? prev.filter((id) => id !== netId) : [...prev, netId],
    );
  };

  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  const graphInput = useMemo(
    () => buildCommunicationGraph(model, scope, activeSelectedNetworkIds),
    [model, scope, activeSelectedNetworkIds],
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
    const highlighted = applyCommunicationHighlights(
      layoutState,
      filter.query,
      selectedEntityId,
      traceChain,
    );
    return {
      ...highlighted,
      nodes: highlighted.nodes.map((node) => {
        const draggable = !readonly && !node.parentId;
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
  }, [layoutState, filter.query, selectedEntityId, traceChain, readonly, dragPositions]);

  const handleNodesChange = (changes: NodeChange<CommunicationFlowNode>[]) => {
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
    node: CommunicationFlowNode,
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

  const updateTooltipFromEvent = (
    event: React.MouseEvent,
    edge: CommunicationFlowEdge,
  ) => {
    const rect = hostRef.current?.getBoundingClientRect();
    const pos = rect
      ? computeTooltipPosition(event.clientX, event.clientY, rect)
      : { x: 16, y: 16 };
    setEdgeTooltip({
      content: buildCommunicationEdgeTooltip(edge),
      x: pos.x,
      y: pos.y,
    });
  };

  return (
    <div
      ref={hostRef}
      className="arction-canvas-host arction-canvas-host--with-subbar"
      data-testid="communication-topology-view"
      data-layout-ready={layoutState.ready ? "true" : "false"}
    >
      {availableNetworks.length > 0 && (
        <div
          className="arction-subbar arction-network-filter-bar"
          role="region"
          aria-label="Network Filter"
          data-testid="network-filter-bar"
        >
          <span className="arction-inline-label">Networks</span>
          <button
            type="button"
            className={`arction-filter-chip${
              activeSelectedNetworkIds.length === 0
                ? " arction-filter-chip--active"
                : ""
            }`}
            aria-pressed={activeSelectedNetworkIds.length === 0}
            onClick={() => setSelectedNetworkIds([])}
          >
            All ({availableNetworks.length})
          </button>
          {availableNetworks.map((net) => {
            const isSelected = activeSelectedNetworkIds.includes(net.id);
            const topoTag =
              net.topology === "bus"
                ? "Bus"
                : net.topology === "switched"
                  ? "Switched"
                  : "P2P";
            return (
              <button
                key={net.id}
                type="button"
                className={`arction-filter-chip arction-filter-chip--${net.topology}${
                  isSelected ? " arction-filter-chip--active" : ""
                }`}
                aria-pressed={isSelected}
                data-network-filter-id={net.id}
                onClick={() => toggleNetworkFilter(net.id)}
              >
                <span className={`arction-status-dot arction-status-dot--${net.status}`} />
                <span>{net.name}</span>
                <span className="arction-filter-chip__tag">{topoTag}</span>
              </button>
            );
          })}
        </div>
      )}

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
          onEdgeClick={(_event, edge) => onSelectEntity?.(edge.data?.linkId ?? edge.id)}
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
