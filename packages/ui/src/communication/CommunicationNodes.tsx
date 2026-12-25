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
  const hostPortTop = data.hostPortTop ?? 82 + hostBlockH;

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

export const COMMUNICATION_NODE_TYPES: NodeTypes = {
  hardwareNode: HardwareNodeCard,
  switchNode: SwitchNodeCard,
  integratedHostContainer: IntegratedHostContainer,
  busNetworkNode: BusNetworkRail,
  switchedNetworkNode: SwitchedNetworkCard,
  switchedNetworkContainer: SwitchedNetworkContainer,
};
