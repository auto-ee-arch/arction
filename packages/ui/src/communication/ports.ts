import { Position } from "@xyflow/react";
import { getAbsoluteNodeRect, type RoutePoint } from "../orthogonalRouting";
import type {
  CommunicationPort,
  LinkEntity,
  NetworkEntity,
  NodeEntity,
  PagesModelBundle,
} from "../types";
import {
  CARD_BASE_HEADER_H,
  INTEGRATED_HOST_HEADER_H,
  INTEGRATED_HOST_PAD,
  INTEGRATED_HOST_SUBBLOCK_H,
  PORT_ROW_GAP,
  PORT_ROW_HEIGHT,
  SWITCH_BASE_HEADER_H,
  computeIntegratedHostHeaderHeight,
  formatSpeedTag,
  type CommunicationFlowNode,
  type CommunicationLinkKind,
  type DisplayPort,
  type IncidentLinkInfo,
  type PortProtocolKind,
} from "./types";

export function portHandleId(id: string): string {
  return `port-${id}`;
}

/** Layout-only placeholder ports must never become semantic Link bindings. */
export function resolvePortId(
  model: PagesModelBundle,
  nodeId: string,
  handle?: string | null,
): string | undefined {
  return model.model.nodes
    .find((n) => n.id === nodeId)
    ?.ports?.find((port) => portHandleId(port.id) === handle)?.id;
}

export function classifyPortProtocol(
  technology?: string | null,
  phy?: string | null,
  linkKind?: CommunicationLinkKind,
): PortProtocolKind {
  const combined = `${technology ?? ""} ${phy ?? ""}`.toLowerCase();
  if (combined.includes("lin")) {
    return "lin";
  }
  if (combined.includes("can")) {
    return "can";
  }
  if (
    combined.includes("eth") ||
    combined.includes("base-t") ||
    combined.includes("base-kr") ||
    combined.includes("rgmii") ||
    combined.includes("sgmii") ||
    combined.includes("someip")
  ) {
    return "ethernet";
  }
  if (linkKind === "bus_tap") {
    return "can";
  }
  if (linkKind === "switched_p2p" || linkKind === "direct_p2p") {
    return "ethernet";
  }
  return "other";
}

function defaultPortPhy(
  port: CommunicationPort,
  fallbackLink?: LinkEntity,
  fallbackNet?: NetworkEntity,
): string | undefined {
  if (port.phy && port.phy.trim().length > 0) {
    return port.phy.trim();
  }
  const tech = (port.technology ?? fallbackNet?.technology ?? "").toLowerCase();
  const bw =
    port.max_bandwidth_mbps ??
    fallbackLink?.max_bandwidth_mbps ??
    fallbackNet?.max_bandwidth_mbps;
  if (tech.includes("lin")) {
    return bw != null && bw > 0 ? `${Math.round(bw * 1000)} kbit/s` : "LIN";
  }
  if (tech.includes("can_fd") || tech.includes("can-fd")) {
    return bw != null && bw > 0 ? `CAN-FD ${bw}M` : "CAN-FD";
  }
  if (tech.includes("can")) {
    return bw != null && bw > 0 ? `${Math.round(bw * 1000)} kbit/s` : "CAN";
  }
  const speed = formatSpeedTag(bw);
  return speed ?? undefined;
}

export function resolveNodePorts(
  node: NodeEntity,
  incidentLinks: IncidentLinkInfo[],
  internalPeerIds: Set<string>,
): {
  ports: DisplayPort[];
  linkPortHandleMap: Map<string, string>;
} {
  const linkPortHandleMap = new Map<string, string>();
  const declared = node.ports ?? [];

  if (declared.length > 0) {
    const byId = new Map<string, DisplayPort>();
    const ordered: DisplayPort[] = [];

    for (const p of declared) {
      const protocolKind = classifyPortProtocol(p.technology, p.phy);
      const dp: DisplayPort = {
        id: p.id,
        label: (p.name && p.name.trim()) || p.id.toUpperCase(),
        technology: p.technology ?? undefined,
        phy: defaultPortPhy(p),
        maxBandwidthMbps: p.max_bandwidth_mbps ?? null,
        protocolKind,
        side: protocolKind === "can" || protocolKind === "lin" ? "bottom" : "right",
        handleId: portHandleId(p.id),
        offsetPx: 0,
        connectedLinkIds: [],
        isSpare: true,
        isInternalHost: false,
      };
      byId.set(p.id, dp);
      ordered.push(dp);
    }

    const unmatchedLinks: IncidentLinkInfo[] = [];
    for (const inc of incidentLinks) {
      if (inc.portId && byId.has(inc.portId)) {
        const dp = byId.get(inc.portId)!;
        dp.connectedLinkIds.push(inc.link.id);
        dp.isSpare = false;
        if (internalPeerIds.has(inc.peerId)) {
          dp.isInternalHost = true;
        }
        if (!dp.phy) {
          dp.phy = defaultPortPhy(
            {
              id: dp.id,
              technology: dp.technology,
              max_bandwidth_mbps: dp.maxBandwidthMbps,
            },
            inc.link,
            inc.network,
          );
        }
        linkPortHandleMap.set(inc.link.id, dp.handleId);
      } else {
        unmatchedLinks.push(inc);
      }
    }

    let synthIdx = 0;
    for (const inc of unmatchedLinks) {
      const wantKind = classifyPortProtocol(
        inc.network?.technology,
        undefined,
        inc.linkKind,
      );
      // Only an explicit binding can consume a port provisioned for a VLAN catalog.
      const freePort = ordered.find(
        (dp, i) => dp.isSpare && dp.protocolKind === wantKind && !declared[i]?.ethernet?.vlan_network,
      );
      if (freePort) {
        freePort.connectedLinkIds.push(inc.link.id);
        freePort.isSpare = false;
        if (internalPeerIds.has(inc.peerId)) {
          freePort.isInternalHost = true;
        }
        linkPortHandleMap.set(inc.link.id, freePort.handleId);
      } else {
        const sid = `auto-${synthIdx}`;
        synthIdx += 1;
        const prefix =
          wantKind === "can"
            ? "CAN"
            : wantKind === "lin"
              ? "LIN"
              : node.kind === "switch"
                ? "P"
                : "ETH";
        const dp: DisplayPort = {
          id: sid,
          label: `${prefix}${synthIdx}`,
          technology: inc.network?.technology ?? undefined,
          phy: defaultPortPhy({ id: sid }, inc.link, inc.network),
          maxBandwidthMbps:
            inc.link.max_bandwidth_mbps ?? inc.network?.max_bandwidth_mbps ?? null,
          protocolKind: wantKind,
          side: wantKind === "can" || wantKind === "lin" ? "bottom" : "right",
          handleId: portHandleId(sid),
          offsetPx: 0,
          connectedLinkIds: [inc.link.id],
          isSpare: false,
          isInternalHost: internalPeerIds.has(inc.peerId),
        };
        ordered.push(dp);
        linkPortHandleMap.set(inc.link.id, dp.handleId);
      }
    }

    return { ports: ordered, linkPortHandleMap };
  }

  const ports: DisplayPort[] = [];
  const counts: Record<PortProtocolKind, number> = {
    ethernet: 0,
    can: 0,
    lin: 0,
    other: 0,
  };

  for (const inc of incidentLinks) {
    const proto = classifyPortProtocol(
      inc.network?.technology,
      undefined,
      inc.linkKind,
    );
    const num = counts[proto];
    counts[proto] = num + 1;
    const isInternal = internalPeerIds.has(inc.peerId);
    const label = isInternal
      ? node.kind === "switch"
        ? "HOST"
        : "ETH0"
      : proto === "can"
        ? `CAN${num}`
        : proto === "lin"
          ? `LIN${num}`
          : node.kind === "switch"
            ? `P${num + 1}`
            : `ETH${num}`;
    const pid = inc.portId ?? `${proto}-${num}`;
    const dp: DisplayPort = {
      id: pid,
      label,
      technology: inc.network?.technology ?? undefined,
      phy: defaultPortPhy({ id: pid }, inc.link, inc.network),
      maxBandwidthMbps:
        inc.link.max_bandwidth_mbps ?? inc.network?.max_bandwidth_mbps ?? null,
      protocolKind: proto,
      side: proto === "can" || proto === "lin" ? "bottom" : "right",
      handleId: portHandleId(pid),
      offsetPx: 0,
      connectedLinkIds: [inc.link.id],
      isSpare: false,
      isInternalHost: isInternal,
    };
    ports.push(dp);
    linkPortHandleMap.set(inc.link.id, dp.handleId);
  }

  return { ports, linkPortHandleMap };
}

export function assignPortOffsets(node: CommunicationFlowNode): void {
  const data = node.data;
  const width = node.width ?? data.estimatedWidth;

  if (node.type === "switchNode" && data.ports) {
    const titleExtra = data.name.length > 28 ? 18 : 0;
    const badgeExtra = data.hostedNetworkLabel ? 22 : 0;
    const topPorts = data.ports.filter((p) => p.side === "top");
    const topH = topPorts.length > 0 ? PORT_ROW_HEIGHT + 10 : 0;
    const listStartY = SWITCH_BASE_HEADER_H + titleExtra + badgeExtra + topH + 6;

    for (let i = 0; i < topPorts.length; i += 1) {
      topPorts[i].offsetPx = Math.round(((i + 1) / (topPorts.length + 1)) * width);
    }

    const leftPorts = data.ports.filter((p) => p.side === "left");
    leftPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(
        listStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP) + PORT_ROW_HEIGHT / 2,
      );
    });

    const rightPorts = data.ports.filter((p) => p.side === "right");
    rightPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(
        listStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP) + PORT_ROW_HEIGHT / 2,
      );
    });
    return;
  }

  if (node.type === "integratedHostContainer") {
    const innerPad = INTEGRATED_HOST_PAD;
    const innerWidth = Math.max(40, width - innerPad * 2);
    const hostPorts = data.hostPorts ?? [];
    for (let i = 0; i < hostPorts.length; i += 1) {
      hostPorts[i].offsetPx = Math.round(
        innerPad + ((i + 0.5) / hostPorts.length) * innerWidth,
      );
    }
    const extSidePorts = data.externalSidePorts ?? [];
    const leftExt = extSidePorts.filter((p) => p.side === "left");
    const rightExt = extSidePorts.filter((p) => p.side === "right");
    const hostHeaderH = computeIntegratedHostHeaderHeight(data.name);
    const sideStartY = hostHeaderH + 4 + PORT_ROW_HEIGHT / 2;
    leftExt.forEach((p, idx) => {
      p.offsetPx = Math.round(sideStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP));
    });
    rightExt.forEach((p, idx) => {
      p.offsetPx = Math.round(sideStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP));
    });
    const busPorts = data.busPorts ?? [];
    for (let i = 0; i < busPorts.length; i += 1) {
      busPorts[i].offsetPx = Math.round(
        innerPad + ((i + 0.5) / busPorts.length) * innerWidth,
      );
    }
    return;
  }

  if (node.type === "hardwareNode" && data.ports) {
    const titleExtra = data.name.length > 26 ? 18 : 0;
    const sidePorts = data.ports.filter((p) => p.side === "left" || p.side === "right");
    const topPorts = data.ports.filter((p) => p.side === "top");
    const bottomPorts = data.ports.filter((p) => p.side === "bottom");

    const listStartY = CARD_BASE_HEADER_H + titleExtra + 6;
    const cardPad = 12;
    const innerWidth = Math.max(40, width - cardPad * 2);
    sidePorts.forEach((p, idx) => {
      p.offsetPx = Math.round(
        listStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP) + PORT_ROW_HEIGHT / 2,
      );
    });
    topPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(cardPad + ((idx + 0.5) / topPorts.length) * innerWidth);
    });
    bottomPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(
        cardPad + ((idx + 0.5) / bottomPorts.length) * innerWidth,
      );
    });
  }
}

export function getPortAnchorPoint(
  node: CommunicationFlowNode,
  handleId: string | undefined,
  nodeById: Map<string, CommunicationFlowNode>,
  fallbackSide: Position,
): { point: RoutePoint; side: Position } {
  const rect = getAbsoluteNodeRect(
    node,
    nodeById,
    node.data.estimatedWidth,
    node.data.estimatedHeight,
  );

  if (node.type === "busNetworkNode" && handleId) {
    const tap = (node.data.busTapAnchors ?? []).find((t) => t.handleId === handleId);
    if (tap) {
      return {
        point: {
          x: rect.x + tap.offsetX,
          y: tap.side === "top" ? rect.y : rect.y + rect.height,
        },
        side: tap.side === "top" ? Position.Top : Position.Bottom,
      };
    }
  }

  if (node.type === "integratedHostContainer" && handleId) {
    const hp = (node.data.hostPorts ?? []).find((p) => p.handleId === handleId);
    if (hp) {
      const hostBottomY =
        rect.y +
        (node.data.hostPortTop ??
          INTEGRATED_HOST_HEADER_H +
            (node.data.hostBlockHeight ?? INTEGRATED_HOST_SUBBLOCK_H));
      return {
        point: { x: rect.x + hp.offsetPx, y: hostBottomY },
        side: Position.Bottom,
      };
    }
    const ep = (node.data.externalSidePorts ?? []).find((p) => p.handleId === handleId);
    if (ep) {
      return {
        point: {
          x: ep.side === "left" ? rect.x : rect.x + rect.width,
          y: rect.y + ep.offsetPx,
        },
        side: ep.side === "left" ? Position.Left : Position.Right,
      };
    }
    const bp = (node.data.busPorts ?? []).find((p) => p.handleId === handleId);
    if (bp) {
      return {
        point: { x: rect.x + bp.offsetPx, y: rect.y + rect.height },
        side: Position.Bottom,
      };
    }
  }

  if (handleId && node.data.ports) {
    const port = node.data.ports.find((p) => p.handleId === handleId);
    if (port) {
      switch (port.side) {
        case "left":
          return {
            point: { x: rect.x, y: rect.y + port.offsetPx },
            side: Position.Left,
          };
        case "right":
          return {
            point: { x: rect.x + rect.width, y: rect.y + port.offsetPx },
            side: Position.Right,
          };
        case "top":
          return {
            point: { x: rect.x + port.offsetPx, y: rect.y },
            side: Position.Top,
          };
        case "bottom":
          return {
            point: { x: rect.x + port.offsetPx, y: rect.y + rect.height },
            side: Position.Bottom,
          };
      }
    }
  }

  switch (fallbackSide) {
    case Position.Left:
      return { point: { x: rect.x, y: rect.y + rect.height / 2 }, side: Position.Left };
    case Position.Right:
      return {
        point: { x: rect.x + rect.width, y: rect.y + rect.height / 2 },
        side: Position.Right,
      };
    case Position.Top:
      return { point: { x: rect.x + rect.width / 2, y: rect.y }, side: Position.Top };
    case Position.Bottom:
      return {
        point: { x: rect.x + rect.width / 2, y: rect.y + rect.height },
        side: Position.Bottom,
      };
  }
}
