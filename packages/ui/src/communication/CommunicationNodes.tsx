import { bandwidthRow } from "../format";
import {
  Handle,
  Position,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import type { ReactNode } from "react";
import { formatBandwidthUtilization, statusBadgeClass } from "../format";
import {
  BusGlyph,
  ChipGlyph,
  PortProtocolIcon,
  SwitchGlyph,
} from "./CommunicationGlyphs";
import type {
  CommunicationFlowNode,
  CommunicationNodeData,
  DisplayPort,
} from "./types";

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
      data-highlighted={port.highlighted}
      data-port-phy={port.phy ?? ""}
      data-port-spare={port.isSpare ? "true" : "false"}
      title={`${port.label}${port.phy ? ` (${port.phy})` : ""}${port.isSpare ? " · unused" : ""}`}
    >
      {showLeftHandle && (
        <Handle
          id={port.handleId}
          type="source"
          position={Position.Left}
          style={{ left: "-13.5px", top: "50%" }}
          className={handleClass}
        />
      )}
      <PortProtocolIcon kind={port.protocolKind} />
      <span className="arction-port-chip__label arction-mono">{port.label}</span>
      {port.phy && (
        <span className="arction-port-chip__phy arction-mono">{port.phy}</span>
      )}
      {showRightHandle && (
        <Handle
          id={port.handleId}
          type="source"
          position={Position.Right}
          style={{ right: "-13.5px", top: "50%" }}
          className={handleClass}
        />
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
          </span>
        );
      })}
    </>
  );
}

function FallbackHandles() {
  return (
    <>
      <Handle id="left-source" type="source" position={Position.Left} />
      <Handle id="right-source" type="source" position={Position.Right} />
    </>
  );
}

function buildNodeStateClasses(
  data: CommunicationNodeData,
  baseClasses: string[],
  statusPrefix = "arction-rf-node--status-",
): string {
  return [
    ...baseClasses,
    `${statusPrefix}${data.status}`,
    data.isContext ? "arction-rf-node--context" : "",
    data.isHighlighted ? "arction-rf-node--highlighted" : "",
    data.traceRole !== "none" ? `arction-rf-node--trace-${data.traceRole}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function buildNodeDataAttributes(
  data: CommunicationNodeData,
  extra?: {
    includeNodeKind?: boolean;
    includeNetworkTopology?: boolean;
    includeParentId?: boolean;
    integratedHost?: boolean;
  },
) {
  return {
    "data-testid": `rf-node-${data.entityId}`,
    "data-node-id": data.entityId,
    "data-node-role": data.role,
    ...(extra?.includeNodeKind ? { "data-node-kind": data.nodeKind } : {}),
    ...(extra?.includeNetworkTopology
      ? { "data-network-topology": data.networkTopology }
      : {}),
    ...(extra?.includeParentId ? { "data-parent-id": data.parentEntityId } : {}),
    ...(extra?.integratedHost ? { "data-integrated-host": "true" } : {}),
    ...(data.diagnosticOverlay
      ? {
          "data-diag-role": data.diagnosticOverlay.role,
          "data-diag-overlay-status": data.diagnosticOverlay.status,
        }
      : {}),
    "data-status": data.status,
    "data-highlighted": data.isHighlighted ? "true" : "false",
    "data-trace-role": data.traceRole,
    "data-layout-source": data.layoutSource,
    "data-x": String(data.layoutX),
    "data-y": String(data.layoutY),
  };
}

function UtilizationBar({
  pct,
  status,
  trackClass,
}: {
  pct: number | null | undefined;
  status: CommunicationNodeData["status"];
  trackClass: string;
}) {
  if (pct === null || pct === undefined) {
    return null;
  }
  return (
    <div className={`arction-dim-bar__track ${trackClass}`}>
      <div
        className={`arction-dim-bar__fill arction-dim-bar__fill--${status}`}
        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
      />
    </div>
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
  const classes = buildNodeStateClasses(data, ["arction-rf-node", roleClass ?? ""]);

  return (
    <div
      className={classes}
      {...buildNodeDataAttributes(data, {
        includeNodeKind: true,
        includeNetworkTopology: true,
        includeParentId: true,
      })}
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
      {data.diagnosticOverlay && (
        <div
          className={`arction-diag-badge arction-diag-badge--${data.diagnosticOverlay.role}`}
        >
          <span className="arction-diag-badge__role">
            {data.diagnosticOverlay.role}
            {data.diagnosticOverlay.isTranslation ? " · xlat" : ""}
          </span>
          {data.diagnosticOverlay.reprogLabel && (
            <span className={statusBadgeClass(data.diagnosticOverlay.status)}>
              {data.diagnosticOverlay.reprogLabel}
            </span>
          )}
        </div>
      )}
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
  const bwText = bandwidthRow(data.peakMbps ?? 0, data.maxBandwidthMbps);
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
  const hostPortTop = data.hostPortTop ?? 82 + hostBlockH;

  const classes = buildNodeStateClasses(data, [
    "arction-alloc-container",
    "arction-integrated-host-container",
  ]);

  return (
    <div
      className={classes}
      {...buildNodeDataAttributes(data, {
        includeNodeKind: true,
        integratedHost: true,
      })}
    >
      {hostPorts.length + externalSidePorts.length + busPorts.length === 0 && (
        <FallbackHandles />
      )}
      {hostPorts.map((port) => (
        <span key={port.handleId}>
          <Handle
            id={port.handleId}
            type="source"
            position={Position.Bottom}
            style={{
              left: `${port.offsetPx}px`,
              top: `${hostPortTop}px`,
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
        {data.diagnosticOverlay && (
          <div
            className={`arction-diag-badge arction-diag-badge--${data.diagnosticOverlay.role}`}
          >
            <span className="arction-diag-badge__role">
              {data.diagnosticOverlay.role}
              {data.diagnosticOverlay.isTranslation ? " · xlat" : ""}
            </span>
            {data.diagnosticOverlay.reprogLabel && (
              <span className={statusBadgeClass(data.diagnosticOverlay.status)}>
                {data.diagnosticOverlay.reprogLabel}
              </span>
            )}
          </div>
        )}
      </div>

      {externalSidePorts.length > 0 && (
        <div className="arction-integrated-host__external-ports">
          <div className="arction-switch-port-col">
            {externalSidePorts
              .filter((p) => p.side === "left")
              .map((port) => (
                <PortChip key={port.id} port={port} />
              ))}
          </div>
          <div className="arction-switch-port-col arction-switch-port-col--right">
            {externalSidePorts
              .filter((p) => p.side === "right")
              .map((port) => (
                <PortChip key={port.id} port={port} alignRight />
              ))}
          </div>
        </div>
      )}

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
  const tapAnchors = data.busTapAnchors ?? [];

  const classes = buildNodeStateClasses(
    data,
    ["arction-bus-rail-node"],
    "arction-bus-rail-node--status-",
  );

  return (
    <div
      className={classes}
      {...buildNodeDataAttributes(data, { includeNetworkTopology: true })}
    >
      {tapAnchors.length > 0 ? (
        tapAnchors.map((tap) => {
          const position = tap.side === "top" ? Position.Top : Position.Bottom;
          return (
            <span key={tap.handleId}>
              <Handle
                id={tap.handleId}
                type="source"
                position={position}
                style={{ left: `${tap.offsetX}px` }}
                className={`arction-bus-tap-handle arction-bus-tap-handle--${tap.status}`}
              />
              <span
                className={`arction-bus-rail__junction arction-bus-rail__junction--${tap.status}`}
                style={{ left: `${tap.offsetX}px` }}
                aria-hidden="true"
              />
              <span
                className={`arction-bus-rail__stub arction-bus-rail__stub--${tap.side} arction-bus-rail__stub--${tap.status}`}
                style={{ left: `${tap.offsetX}px` }}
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
            {data.branch ? <button type="button" className="nodrag arction-branch-toggle"
              aria-expanded={!data.branch.collapsed}
              aria-label={`${data.branch.collapsed ? "Expand" : "Collapse"} ${data.name}`}
              onClick={e => { e.stopPropagation(); data.branch?.toggle(); }}>
              {data.branch.collapsed ? "▸" : "▾"} {data.branch.count} nodes · {data.technology}
            </button> : <span>{data.subtitle}</span>}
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
          <UtilizationBar
            pct={utilPct}
            status={data.status}
            trackClass="arction-bus-rail__bar"
          />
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
      <UtilizationBar
        pct={data.peakUtilizationPct}
        status={data.status}
        trackClass="arction-power-bar"
      />
    </TopologyNodeFrame>
  );
}

function SwitchedNetworkContainer({ data }: NodeProps<CommunicationFlowNode>) {
  const { bwText, utilText } = formatBandwidthSummary(data);
  const classes = buildNodeStateClasses(data, [
    "arction-alloc-container",
    "arction-switched-container",
  ]);

  return (
    <div
      className={classes}
      {...buildNodeDataAttributes(data, { includeNetworkTopology: true })}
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
        <UtilizationBar
          pct={data.peakUtilizationPct}
          status={data.status}
          trackClass="arction-power-bar"
        />
      </div>
    </div>
  );
}

export const COMMUNICATION_NODE_TYPES: NodeTypes = {
  hardwareNode: HardwareNodeCard,
  switchNode: SwitchNodeCard,
  integratedHostContainer: IntegratedHostContainer,
  busNetworkNode: BusNetworkRail,
  switchedNetworkNode: SwitchedNetworkCard,
  switchedNetworkContainer: SwitchedNetworkContainer,
};
