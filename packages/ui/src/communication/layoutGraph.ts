import { Position } from "@xyflow/react";
import {
  buildClearOrthogonalRoute,
  getAbsoluteNodeRect,
  pickOrthogonalLabelPoint,
  polylineIntersectsObstacles,
  simplifyOrthogonalPoints,
  type RoutePoint,
} from "../orthogonalRouting";
import type { ViewLayout } from "../types";
import { assignPortOffsets, getPortAnchorPoint } from "./ports";
import {
  BUS_PILL_WIDTH,
  BUS_RAIL_HEIGHT,
  INTEGRATED_HOST_PAD,
  SWITCHED_NET_CHILD_GAP,
  SWITCHED_NET_CONTAINER_PAD,
  SWITCHED_NET_HEADER_H,
  computeHardwareCardHeight,
  computeIntegratedHostGeometry,
  computeSwitchCardHeight,
  type BusTapAnchor,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
  type CommunicationGraphInput,
  type CommunicationGraphLayout,
  type DisplayPort,
} from "./types";

interface TopologyPartition {
  topNodes: CommunicationFlowNode[];
  busNodes: CommunicationFlowNode[];
  p2pAdj: Map<string, Set<string>>;
  busAttachedTop: Map<string, Set<string>>;
  topConnectedToBus: Map<string, Set<string>>;
  p2pTopIds: Set<string>;
  pureBusLeafIds: Set<string>;
  isolatedTopIds: Set<string>;
  resolveTop: (id: string) => string;
}

function classifyTopLevelTopology(
  nodes: CommunicationFlowNode[],
  edges: CommunicationFlowEdge[],
): TopologyPartition {
  const parentMap = new Map<string, string>();
  for (const node of nodes) {
    if (node.parentId) {
      parentMap.set(node.id, node.parentId);
    }
  }
  const resolveTop = (id: string): string => parentMap.get(id) ?? id;

  const topNodes = nodes.filter((n) => !n.parentId);
  const busNodes = topNodes.filter((n) => n.type === "busNetworkNode");
  const busIdSet = new Set(busNodes.map((n) => n.id));

  const p2pAdj = new Map<string, Set<string>>();
  const busAttachedTop = new Map<string, Set<string>>();
  const topConnectedToBus = new Map<string, Set<string>>();

  for (const edge of edges) {
    const srcTop = resolveTop(edge.source);
    const tgtTop = resolveTop(edge.target);
    if (srcTop === tgtTop) {
      continue;
    }

    if (edge.data?.linkKind === "bus_tap" && (busIdSet.has(srcTop) || busIdSet.has(tgtTop))) {
      const busId = busIdSet.has(tgtTop) ? tgtTop : srcTop;
      const attachedNodeId = busId === tgtTop ? srcTop : tgtTop;
      const bSet = busAttachedTop.get(busId) ?? new Set<string>();
      bSet.add(attachedNodeId);
      busAttachedTop.set(busId, bSet);
      const nSet = topConnectedToBus.get(attachedNodeId) ?? new Set<string>();
      nSet.add(busId);
      topConnectedToBus.set(attachedNodeId, nSet);
    } else {
      const sSet = p2pAdj.get(srcTop) ?? new Set<string>();
      sSet.add(tgtTop);
      p2pAdj.set(srcTop, sSet);
      const tSet = p2pAdj.get(tgtTop) ?? new Set<string>();
      tSet.add(srcTop);
      p2pAdj.set(tgtTop, tSet);
    }
  }

  const p2pTopIds = new Set<string>();
  const pureBusLeafIds = new Set<string>();
  const isolatedTopIds = new Set<string>();

  for (const n of topNodes) {
    if (busIdSet.has(n.id)) continue;
    const inP2P =
      (p2pAdj.get(n.id)?.size ?? 0) > 0 ||
      n.type === "integratedHostContainer" ||
      n.type === "switchedNetworkContainer" ||
      n.type === "switchNode";
    if (inP2P) {
      p2pTopIds.add(n.id);
    } else if ((topConnectedToBus.get(n.id)?.size ?? 0) > 0) {
      pureBusLeafIds.add(n.id);
    } else {
      isolatedTopIds.add(n.id);
    }
  }

  return {
    topNodes,
    busNodes,
    p2pAdj,
    busAttachedTop,
    topConnectedToBus,
    p2pTopIds,
    pureBusLeafIds,
    isolatedTopIds,
    resolveTop,
  };
}

function assignP2PColumns(
  p2pCandidates: CommunicationFlowNode[],
  p2pAdj: Map<string, Set<string>>,
  p2pTopIds: Set<string>,
  topConnectedToBus: Map<string, Set<string>>,
): Map<string, number> {
  const hubPriority = (n: CommunicationFlowNode): number => {
    if (n.type === "integratedHostContainer") return 4;
    if (n.type === "switchedNetworkContainer") return 3;
    if (n.type === "switchNode") return 2;
    return 1;
  };
  const sortedHubs = [...p2pCandidates].sort((a, b) => {
    const dp = hubPriority(b) - hubPriority(a);
    if (dp !== 0) return dp;
    const dd = (p2pAdj.get(b.id)?.size ?? 0) - (p2pAdj.get(a.id)?.size ?? 0);
    if (dd !== 0) return dd;
    return a.id.localeCompare(b.id);
  });

  const colByTopId = new Map<string, number>();
  if (sortedHubs.length === 0) {
    return colByTopId;
  }

  for (const hub of sortedHubs) {
    if (colByTopId.has(hub.id)) continue;

    const localCols = new Map<string, number>();
    localCols.set(hub.id, 0);

    const directNeighbors = [...(p2pAdj.get(hub.id) ?? [])]
      .filter((id) => p2pTopIds.has(id) && id !== hub.id && !colByTopId.has(id))
      .sort((a, b) => {
        const busA = topConnectedToBus.get(a)?.size ?? 0;
        const busB = topConnectedToBus.get(b)?.size ?? 0;
        if (busB !== busA) return busB - busA;
        return a.localeCompare(b);
      });

    let leftWeight = 0;
    let rightWeight = 0;
    const queue: Array<{ id: string; side: -1 | 1; depth: number }> = [];

    for (const nbrId of directNeighbors) {
      const side: -1 | 1 = leftWeight <= rightWeight ? -1 : 1;
      const weight = 1 + (topConnectedToBus.get(nbrId)?.size ?? 0);
      if (side === -1) {
        leftWeight += weight;
      } else {
        rightWeight += weight;
      }
      localCols.set(nbrId, side);
      queue.push({ id: nbrId, side, depth: 1 });
    }

    while (queue.length > 0) {
      const curr = queue.shift()!;
      const neighbors = [...(p2pAdj.get(curr.id) ?? [])]
        .filter((id) => p2pTopIds.has(id) && !colByTopId.has(id) && !localCols.has(id))
        .sort((a, b) => a.localeCompare(b));
      for (const nextId of neighbors) {
        const nextCol = curr.side * (curr.depth + 1);
        localCols.set(nextId, nextCol);
        queue.push({ id: nextId, side: curr.side, depth: curr.depth + 1 });
      }
    }

    const shift =
      colByTopId.size === 0
        ? 0
        : Math.max(...colByTopId.values()) + 1 - Math.min(...localCols.values());
    for (const [id, col] of localCols.entries()) {
      colByTopId.set(id, col + shift);
    }
  }

  return colByTopId;
}

function orientP2PPortsAndContainers(
  nodes: CommunicationFlowNode[],
  topNodes: CommunicationFlowNode[],
  edges: CommunicationFlowEdge[],
  colByTopId: Map<string, number>,
  resolveTop: (id: string) => string,
): void {
  const orientAndBalanceSidePorts = (
    nodeId: string,
    myCol: number,
    ports: DisplayPort[],
  ) => {
    const leftAssigned: DisplayPort[] = [];
    const rightAssigned: DisplayPort[] = [];
    const spares: DisplayPort[] = [];

    for (const p of ports) {
      if (p.isSpare) {
        spares.push(p);
        continue;
      }
      const link = edges.find((e) => e.id === p.connectedLinkIds[0]);
      const peerId = link
        ? link.source === nodeId
          ? resolveTop(link.target)
          : resolveTop(link.source)
        : undefined;
      const peerCol = peerId ? (colByTopId.get(peerId) ?? 0) : 0;
      if (peerCol < myCol) {
        p.side = "left";
        leftAssigned.push(p);
      } else {
        p.side = "right";
        rightAssigned.push(p);
      }
    }
    for (const sp of spares) {
      if (leftAssigned.length <= rightAssigned.length) {
        sp.side = "left";
        leftAssigned.push(sp);
      } else {
        sp.side = "right";
        rightAssigned.push(sp);
      }
    }
  };

  for (const n of nodes) {
    const topId = resolveTop(n.id);
    const myCol = colByTopId.get(topId);
    if (myCol === undefined) continue;

    if (n.type === "switchNode" && n.data.ports) {
      const topPorts = n.data.ports.filter((p) => p.isInternalHost);
      const extPorts = n.data.ports.filter((p) => !p.isInternalHost);
      topPorts.forEach((p) => {
        p.side = "top";
      });
      orientAndBalanceSidePorts(n.id, myCol, extPorts);
      const h = computeSwitchCardHeight(
        n.data.name,
        n.data.ports,
        Boolean(n.data.hostedNetworkLabel),
      );
      n.height = h;
      n.data.estimatedHeight = h;
      n.style = { ...n.style, height: h };
    } else if (n.type === "hardwareNode" && n.data.ports) {
      for (const p of n.data.ports) {
        if (p.protocolKind === "can" || p.protocolKind === "lin") {
          p.side = "bottom";
          continue;
        }
        const link = edges.find((e) => e.id === p.connectedLinkIds[0]);
        const peerId = link
          ? link.source === n.id
            ? resolveTop(link.target)
            : resolveTop(link.source)
          : undefined;
        const peerCol = peerId ? (colByTopId.get(peerId) ?? 0) : 0;
        p.side = peerCol < myCol ? "left" : "right";
      }
      const h = computeHardwareCardHeight(n.data.name, n.data.ports);
      n.height = h;
      n.data.estimatedHeight = h;
      n.style = { ...n.style, height: h };
    } else if (n.type === "integratedHostContainer" && n.data.externalSidePorts) {
      orientAndBalanceSidePorts(n.id, myCol, n.data.externalSidePorts);
    }
  }

  for (const parent of topNodes) {
    if (parent.type === "integratedHostContainer") {
      const kids = nodes.filter((n) => n.parentId === parent.id);
      const hostBlockH = parent.data.hostBlockHeight ?? 0;
      const { hostPortTop, internalGap, busFooterH } = computeIntegratedHostGeometry(
        parent.data.name,
        parent.data.externalSidePorts ?? [],
        hostBlockH,
        parent.data.busPorts?.length ?? 0,
      );
      parent.data.hostPortTop = hostPortTop;
      let childY = hostPortTop + internalGap;
      for (const kid of kids) {
        kid.position = { x: INTEGRATED_HOST_PAD, y: childY };
        kid.data.layoutX = INTEGRATED_HOST_PAD;
        kid.data.layoutY = childY;
        childY += (kid.height ?? kid.data.estimatedHeight) + SWITCHED_NET_CHILD_GAP;
      }
      const totalH =
        childY -
        (kids.length > 0 ? SWITCHED_NET_CHILD_GAP : 0) +
        busFooterH +
        INTEGRATED_HOST_PAD;
      parent.height = totalH;
      parent.data.estimatedHeight = totalH;
      parent.style = { ...parent.style, height: totalH };
    } else if (parent.type === "switchedNetworkContainer") {
      const kids = nodes.filter((n) => n.parentId === parent.id);
      let childY = SWITCHED_NET_HEADER_H + SWITCHED_NET_CONTAINER_PAD;
      for (const kid of kids) {
        kid.position = { x: SWITCHED_NET_CONTAINER_PAD, y: childY };
        kid.data.layoutX = SWITCHED_NET_CONTAINER_PAD;
        kid.data.layoutY = childY;
        childY += (kid.height ?? kid.data.estimatedHeight) + SWITCHED_NET_CHILD_GAP;
      }
      const totalH =
        childY -
        (kids.length > 0 ? SWITCHED_NET_CHILD_GAP : 0) +
        SWITCHED_NET_CONTAINER_PAD;
      parent.height = totalH;
      parent.data.estimatedHeight = totalH;
      parent.style = { ...parent.style, height: totalH };
    }
  }
}

function computeP2PAutoCoords(
  p2pCandidates: CommunicationFlowNode[],
  colByTopId: Map<string, number>,
  topConnectedToBus: Map<string, Set<string>>,
): Map<string, { x: number; y: number }> {
  const autoCoords = new Map<string, { x: number; y: number }>();
  if (colByTopId.size === 0) {
    return autoCoords;
  }

  const columns = new Map<number, CommunicationFlowNode[]>();
  for (const n of p2pCandidates) {
    const col = colByTopId.get(n.id) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(n);
    columns.set(col, list);
  }
  const sortedCols = [...columns.keys()].sort((a, b) => a - b);

  const COL_GAP = 204;
  const ROW_GAP = 54;
  const colWidths = new Map<number, number>();
  const colHeights = new Map<number, number>();
  let maxColHeight = 0;

  for (const col of sortedCols) {
    const list = columns.get(col)!;
    list.sort((a, b) => {
      const busA = topConnectedToBus.get(a.id)?.size ?? 0;
      const busB = topConnectedToBus.get(b.id)?.size ?? 0;
      if (busA !== busB) return busA - busB;
      return a.id.localeCompare(b.id);
    });
    const maxW = Math.max(...list.map((n) => n.width ?? n.data.estimatedWidth));
    const totalH =
      list.reduce((acc, n) => acc + (n.height ?? n.data.estimatedHeight), 0) +
      Math.max(0, list.length - 1) * ROW_GAP;
    colWidths.set(col, maxW);
    colHeights.set(col, totalH);
    maxColHeight = Math.max(maxColHeight, totalH);
  }

  let cursorX = 80;
  const topTierStartY = 60;
  for (const col of sortedCols) {
    const list = columns.get(col)!;
    const colW = colWidths.get(col)!;
    const colH = colHeights.get(col)!;
    let cursorY = topTierStartY + Math.round((maxColHeight - colH) / 2);
    for (const n of list) {
      const nw = n.width ?? n.data.estimatedWidth;
      const nh = n.height ?? n.data.estimatedHeight;
      const nx = cursorX + Math.round((colW - nw) / 2);
      autoCoords.set(n.id, { x: nx, y: cursorY });
      cursorY += nh + ROW_GAP;
    }
    cursorX += colW + COL_GAP;
  }

  return autoCoords;
}

function layoutBusRailSection(
  busNodes: CommunicationFlowNode[],
  nodeById: Map<string, CommunicationFlowNode>,
  busAttachedTop: Map<string, Set<string>>,
  p2pTopIds: Set<string>,
  pureBusLeafIds: Set<string>,
  hasP2PNodes: boolean,
  upperTierMaxY: number,
  layoutOverride?: ViewLayout | null,
): { claimedLeafIds: Set<string>; busSectionBottomY: number } {
  const BUS_TOP_GAP = 86;
  const BUS_LEAF_GAP_Y = 64;
  const BUS_LEAF_GAP_X = 28;
  const BUS_BAND_GAP_Y = 76;
  const BUS_SIDE_GAP_X = 96;

  interface BusBlockPlan {
    busNode: CommunicationFlowNode;
    bridgeIds: string[];
    leafNodes: CommunicationFlowNode[];
    preferredCenterX: number;
    leafRowWidth: number;
    leafMaxHeight: number;
  }

  const claimedLeafIds = new Set<string>();
  const busPlans: BusBlockPlan[] = busNodes.map((busNode, busIdx) => {
    const attached = [...(busAttachedTop.get(busNode.id) ?? [])].sort((a, b) =>
      a.localeCompare(b),
    );
    const bridgeIds = attached.filter((id) => p2pTopIds.has(id));
    const leafNodes = attached
      .filter((id) => pureBusLeafIds.has(id) && !claimedLeafIds.has(id))
      .map((id) => nodeById.get(id)!)
      .filter(Boolean);

    for (const leaf of leafNodes) {
      claimedLeafIds.add(leaf.id);
      // Leaf Nodes sit directly below their bus rail -> bus port on TOP edge
      for (const p of leaf.data.ports ?? []) {
        if (p.protocolKind === "can" || p.protocolKind === "lin") {
          p.side = "top";
        }
      }
      const h = computeHardwareCardHeight(leaf.data.name, leaf.data.ports ?? []);
      leaf.height = h;
      leaf.data.estimatedHeight = h;
      leaf.style = { ...leaf.style, height: h };
      assignPortOffsets(leaf);
    }

    const leafRowWidth =
      leafNodes.reduce((acc, n) => acc + (n.width ?? n.data.estimatedWidth), 0) +
      Math.max(0, leafNodes.length - 1) * BUS_LEAF_GAP_X;
    const leafMaxHeight =
      leafNodes.length > 0
        ? Math.max(...leafNodes.map((n) => n.height ?? n.data.estimatedHeight))
        : 0;

    let preferredCenterX = 240 + busIdx * 760;
    if (bridgeIds.length > 0) {
      const xs = bridgeIds.map((id) => {
        const bn = nodeById.get(id)!;
        return bn.position.x + (bn.width ?? bn.data.estimatedWidth) / 2;
      });
      preferredCenterX = xs.reduce((a, b) => a + b, 0) / xs.length;
    }

    return {
      busNode,
      bridgeIds,
      leafNodes,
      preferredCenterX,
      leafRowWidth,
      leafMaxHeight,
    };
  });

  busPlans.sort(
    (a, b) => a.preferredCenterX - b.preferredCenterX || a.busNode.id.localeCompare(b.busNode.id),
  );

  const sharedBridgeExists = (() => {
    const seen = new Set<string>();
    for (const plan of busPlans) {
      for (const bId of plan.bridgeIds) {
        if (seen.has(bId)) return true;
        seen.add(bId);
      }
    }
    return false;
  })();

  let busSectionBottomY = upperTierMaxY;

  const positionBusAndLeaves = (
    plan: BusBlockPlan,
    busX: number,
    busY: number,
    finalRailW: number,
    leafStartX: number,
  ): { railRight: number; leafRight: number; leafY: number } => {
    const busOverride = layoutOverride?.nodes[plan.busNode.id];
    const finalBusX = busOverride ? busOverride.x : busX;
    const finalBusY = busOverride ? busOverride.y : busY;
    plan.busNode.position = { x: finalBusX, y: finalBusY };
    plan.busNode.width = busOverride?.width ?? finalRailW;
    plan.busNode.height = busOverride?.height ?? BUS_RAIL_HEIGHT;
    plan.busNode.data.estimatedWidth = plan.busNode.width;
    plan.busNode.data.estimatedHeight = plan.busNode.height;
    plan.busNode.style = {
      ...plan.busNode.style,
      width: plan.busNode.width,
      height: plan.busNode.height,
    };
    plan.busNode.data.layoutSource = busOverride ? "override" : "auto";
    plan.busNode.data.layoutX = finalBusX;
    plan.busNode.data.layoutY = finalBusY;

    let lx = Math.max(finalBusX + BUS_PILL_WIDTH + 28, leafStartX);
    const leafY = finalBusY + BUS_RAIL_HEIGHT + BUS_LEAF_GAP_Y;
    for (const leaf of plan.leafNodes) {
      const leafOverride = layoutOverride?.nodes[leaf.id];
      const fx = leafOverride ? leafOverride.x : lx;
      const fy = leafOverride ? leafOverride.y : leafY;
      leaf.position = { x: fx, y: fy };
      leaf.data.layoutSource = leafOverride ? "override" : "auto";
      leaf.data.layoutX = fx;
      leaf.data.layoutY = fy;
      lx += (leaf.width ?? leaf.data.estimatedWidth) + BUS_LEAF_GAP_X;
    }

    return { railRight: finalBusX + plan.busNode.width, leafRight: lx, leafY };
  };

  if (!sharedBridgeExists && busPlans.length > 0) {
    const busY = upperTierMaxY + (hasP2PNodes ? BUS_TOP_GAP : 20);
    let minNextX = 60;

    for (const plan of busPlans) {
      const bridgeXs = plan.bridgeIds.map((id) => {
        const bn = nodeById.get(id)!;
        return bn.position.x + (bn.width ?? bn.data.estimatedWidth) / 2;
      });
      const minBridgeX =
        bridgeXs.length > 0 ? Math.min(...bridgeXs) : minNextX + BUS_PILL_WIDTH + 60;
      const maxBridgeX = bridgeXs.length > 0 ? Math.max(...bridgeXs) : minBridgeX;

      const leafStartX = Math.max(
        minNextX + BUS_PILL_WIDTH + 28,
        Math.round(plan.preferredCenterX - plan.leafRowWidth / 2),
      );
      const busX = Math.max(minNextX, leafStartX - BUS_PILL_WIDTH - 28);
      const leavesRight = leafStartX + plan.leafRowWidth;
      const railRight = Math.max(
        leavesRight + 24,
        maxBridgeX + 40,
        busX + BUS_PILL_WIDTH + 180,
      );
      const finalRailW = Math.round(railRight - busX);

      const placed = positionBusAndLeaves(plan, busX, busY, finalRailW, leafStartX);
      minNextX = Math.max(placed.railRight, placed.leafRight) + BUS_SIDE_GAP_X;
      busSectionBottomY = Math.max(
        busSectionBottomY,
        placed.leafY + plan.leafMaxHeight,
        plan.busNode.position.y + BUS_RAIL_HEIGHT,
      );
    }
  } else {
    let bandY = upperTierMaxY + (hasP2PNodes ? BUS_TOP_GAP : 20);
    for (const plan of busPlans) {
      const bridgeXs = plan.bridgeIds.map((id) => {
        const bn = nodeById.get(id)!;
        return bn.position.x + (bn.width ?? bn.data.estimatedWidth) / 2;
      });
      const leafStartX = 60 + BUS_PILL_WIDTH + 28;
      const leavesRight = leafStartX + plan.leafRowWidth;
      const maxBridgeX = bridgeXs.length > 0 ? Math.max(...bridgeXs) : leavesRight;
      const busX = 60;
      const finalRailW = Math.round(
        Math.max(leavesRight + 28, maxBridgeX + 48, busX + BUS_PILL_WIDTH + 180) - busX,
      );

      const placed = positionBusAndLeaves(plan, busX, bandY, finalRailW, leafStartX);
      bandY = placed.leafY + plan.leafMaxHeight + BUS_BAND_GAP_Y;
      busSectionBottomY = Math.max(busSectionBottomY, placed.leafY + plan.leafMaxHeight);
    }
  }

  return { claimedLeafIds, busSectionBottomY };
}

function computeBusTapAnchors(
  busNodes: CommunicationFlowNode[],
  edges: CommunicationFlowEdge[],
  nodeById: Map<string, CommunicationFlowNode>,
): void {
  for (const busNode of busNodes) {
    const busRect = getAbsoluteNodeRect(
      busNode,
      nodeById,
      busNode.data.estimatedWidth,
      busNode.data.estimatedHeight,
    );
    const pillW = busNode.data.busRailPillWidth ?? BUS_PILL_WIDTH;
    const minTapX = pillW + 24;
    const anchors: BusTapAnchor[] = [];

    const busEdges = edges.filter(
      (e) =>
        e.data?.linkKind === "bus_tap" &&
        (e.target === busNode.id || e.source === busNode.id),
    );

    let maxRequiredRight = busRect.x + busRect.width;
    for (const edge of busEdges) {
      const attachedNodeId = edge.source === busNode.id ? edge.target : edge.source;
      const attachedNode = nodeById.get(attachedNodeId);
      if (!attachedNode) continue;
      const attachedHandleId =
        edge.source === busNode.id ? edge.targetHandle : edge.sourceHandle;
      const anchor = getPortAnchorPoint(
        attachedNode,
        attachedHandleId ?? undefined,
        nodeById,
        Position.Bottom,
      );
      const attachedTopY = getAbsoluteNodeRect(
        attachedNode,
        nodeById,
        attachedNode.data.estimatedWidth,
        attachedNode.data.estimatedHeight,
      ).y;
      const side: "top" | "bottom" = attachedTopY < busRect.y ? "top" : "bottom";
      let offsetX = Math.round(anchor.point.x - busRect.x);
      if (offsetX < minTapX) {
        offsetX = minTapX;
      }
      maxRequiredRight = Math.max(maxRequiredRight, busRect.x + offsetX + 28);
      const handleId = `tap-${edge.id}`;
      anchors.push({
        linkId: edge.id,
        handleId,
        side,
        offsetX,
        status: edge.data?.status ?? "ok",
      });
      if (edge.target === busNode.id) {
        edge.targetHandle = handleId;
      } else {
        edge.sourceHandle = handleId;
      }
    }

    for (const side of ["top", "bottom"] as const) {
      const sideAnchors = anchors
        .filter((a) => a.side === side)
        .sort((a, b) => a.offsetX - b.offsetX);
      for (let i = 1; i < sideAnchors.length; i += 1) {
        if (sideAnchors[i].offsetX - sideAnchors[i - 1].offsetX < 26) {
          sideAnchors[i].offsetX = sideAnchors[i - 1].offsetX + 26;
          maxRequiredRight = Math.max(
            maxRequiredRight,
            busRect.x + sideAnchors[i].offsetX + 28,
          );
        }
      }
    }

    const updatedWidth = Math.max(busRect.width, Math.round(maxRequiredRight - busRect.x));
    busNode.width = updatedWidth;
    busNode.data.estimatedWidth = updatedWidth;
    busNode.style = { ...busNode.style, width: updatedWidth };
    busNode.data.busTapAnchors = anchors;
  }
}

function routeCommunicationEdges(
  nodes: CommunicationFlowNode[],
  edges: CommunicationFlowEdge[],
  nodeById: Map<string, CommunicationFlowNode>,
): void {
  const allRects = nodes.map((n) =>
    getAbsoluteNodeRect(n, nodeById, n.data.estimatedWidth, n.data.estimatedHeight),
  );
  const placedLabels: RoutePoint[] = [];
  const corridorCounts = new Map<string, number>();

  for (let idx = 0; idx < edges.length; idx += 1) {
    const edge = edges[idx];
    const srcNode = nodeById.get(edge.source);
    const tgtNode = nodeById.get(edge.target);
    if (!srcNode || !tgtNode) continue;

    const srcAnchor = getPortAnchorPoint(
      srcNode,
      edge.sourceHandle ?? undefined,
      nodeById,
      Position.Right,
    );
    const tgtAnchor = getPortAnchorPoint(
      tgtNode,
      edge.targetHandle ?? undefined,
      nodeById,
      Position.Left,
    );

    const excludedIds = new Set<string>([srcNode.id, tgtNode.id]);
    if (srcNode.parentId) excludedIds.add(srcNode.parentId);
    if (tgtNode.parentId) excludedIds.add(tgtNode.parentId);
    for (const n of nodes) {
      if (n.parentId === srcNode.id || n.parentId === tgtNode.id) {
        excludedIds.add(n.id);
      }
    }
    const obstacles = allRects.filter((r) => !r.id || !excludedIds.has(r.id));

    let routePoints: RoutePoint[];

    if (edge.data?.isInternalHostLink) {
      // Straight vertical internal link from Host Node port down into integrated Switch HOST port
      const midY = (srcAnchor.point.y + tgtAnchor.point.y) / 2;
      routePoints = simplifyOrthogonalPoints([
        srcAnchor.point,
        { x: srcAnchor.point.x, y: midY },
        { x: tgtAnchor.point.x, y: midY },
        tgtAnchor.point,
      ]);
    } else if (edge.data?.linkKind === "bus_tap") {
      const dx = Math.abs(srcAnchor.point.x - tgtAnchor.point.x);
      if (dx < 2) {
        routePoints = simplifyOrthogonalPoints([srcAnchor.point, tgtAnchor.point]);
      } else {
        const midY = (srcAnchor.point.y + tgtAnchor.point.y) / 2;
        routePoints = simplifyOrthogonalPoints([
          srcAnchor.point,
          { x: srcAnchor.point.x, y: midY },
          { x: tgtAnchor.point.x, y: midY },
          tgtAnchor.point,
        ]);
      }
      if (polylineIntersectsObstacles(routePoints, obstacles, 4)) {
        routePoints = buildClearOrthogonalRoute(
          srcAnchor.point,
          tgtAnchor.point,
          srcAnchor.side,
          tgtAnchor.side,
          obstacles,
          idx,
        );
      }
    } else {
      const minX = Math.min(srcAnchor.point.x, tgtAnchor.point.x);
      const maxX = Math.max(srcAnchor.point.x, tgtAnchor.point.x);
      const corridorKey = `${Math.round(minX / 120)}-${Math.round(maxX / 120)}`;
      const laneIdx = corridorCounts.get(corridorKey) ?? 0;
      corridorCounts.set(corridorKey, laneIdx + 1);

      const corridorCenter = (srcAnchor.point.x + tgtAnchor.point.x) / 2;
      const laneOffset = (laneIdx % 2 === 0 ? 1 : -1) * Math.ceil(laneIdx / 2) * 26;
      const midX = Math.round(corridorCenter + laneOffset);

      const candidate = simplifyOrthogonalPoints([
        srcAnchor.point,
        { x: midX, y: srcAnchor.point.y },
        { x: midX, y: tgtAnchor.point.y },
        tgtAnchor.point,
      ]);

      if (!polylineIntersectsObstacles(candidate, obstacles, 6)) {
        routePoints = candidate;
      } else {
        routePoints = buildClearOrthogonalRoute(
          srcAnchor.point,
          tgtAnchor.point,
          srcAnchor.side,
          tgtAnchor.side,
          obstacles,
          idx,
        );
      }
    }

    const labelPoint = pickOrthogonalLabelPoint(
      routePoints,
      allRects.filter((r) => r.id !== srcNode.parentId && r.id !== tgtNode.parentId),
      placedLabels,
    );
    placedLabels.push(labelPoint);

    if (edge.data) {
      edge.data.routePoints = routePoints;
      edge.data.labelPoint = labelPoint;
    }
    if (edge.data?.isInternalHostLink) {
      edge.label = undefined;
    }
  }
}

export async function layoutCommunicationGraph(
  graph: CommunicationGraphInput,
  layoutOverride?: ViewLayout | null,
): Promise<CommunicationGraphLayout> {
  const topLevelNodes = graph.nodes.filter((n) => !n.parentId);
  if (topLevelNodes.length === 0) {
    return { nodes: [], edges: graph.edges };
  }

  // Clone nodes shallowly so layout passes never mutate input state
  const nodes: CommunicationFlowNode[] = graph.nodes.map((n) => ({
    ...n,
    position: { ...n.position },
    style: n.style ? { ...n.style } : undefined,
    data: {
      ...n.data,
      ports: n.data.ports ? n.data.ports.map((p) => ({ ...p })) : undefined,
      hostPorts: n.data.hostPorts ? n.data.hostPorts.map((p) => ({ ...p })) : undefined,
      externalSidePorts: n.data.externalSidePorts
        ? n.data.externalSidePorts.map((p) => ({ ...p }))
        : undefined,
      busPorts: n.data.busPorts ? n.data.busPorts.map((p) => ({ ...p })) : undefined,
      busTapAnchors: n.data.busTapAnchors ? [...n.data.busTapAnchors] : undefined,
    },
  }));
  const edges: CommunicationFlowEdge[] = graph.edges.map((e) => ({
    ...e,
    data: e.data ? { ...e.data } : undefined,
  }));

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const topo = classifyTopLevelTopology(nodes, edges);
  const p2pCandidates = topo.topNodes.filter((n) => topo.p2pTopIds.has(n.id));

  const colByTopId = assignP2PColumns(
    p2pCandidates,
    topo.p2pAdj,
    topo.p2pTopIds,
    topo.topConnectedToBus,
  );
  if (colByTopId.size > 0) {
    orientP2PPortsAndContainers(nodes, topo.topNodes, edges, colByTopId, topo.resolveTop);
  }
  const autoCoords = computeP2PAutoCoords(
    p2pCandidates,
    colByTopId,
    topo.topConnectedToBus,
  );

  // Apply layout overrides to P2P upper-tier nodes first so bus rails align with their X coordinates
  for (const n of topo.topNodes) {
    if (topo.p2pTopIds.has(n.id)) {
      const override = layoutOverride?.nodes[n.id];
      const auto = autoCoords.get(n.id) ?? { x: 80, y: 60 };
      const x = override ? override.x : auto.x;
      const y = override ? override.y : auto.y;
      n.position = { x, y };
      n.data.layoutSource = override ? "override" : "auto";
      n.data.layoutX = x;
      n.data.layoutY = y;
      if (override?.width) {
        n.width = override.width;
        n.data.estimatedWidth = override.width;
        n.style = { ...n.style, width: override.width };
      }
      if (override?.height) {
        n.height = override.height;
        n.data.estimatedHeight = override.height;
        n.style = { ...n.style, height: override.height };
      }
    }
  }

  for (const n of nodes) {
    if (topo.p2pTopIds.has(topo.resolveTop(n.id))) {
      assignPortOffsets(n);
    }
  }

  let upperTierMaxY = 60;
  for (const n of topo.topNodes) {
    if (topo.p2pTopIds.has(n.id)) {
      upperTierMaxY = Math.max(
        upperTierMaxY,
        n.position.y + (n.height ?? n.data.estimatedHeight),
      );
    }
  }

  const { claimedLeafIds, busSectionBottomY } = layoutBusRailSection(
    topo.busNodes,
    nodeById,
    topo.busAttachedTop,
    topo.p2pTopIds,
    topo.pureBusLeafIds,
    p2pCandidates.length > 0,
    upperTierMaxY,
    layoutOverride,
  );

  const placeRow = (rowNodes: CommunicationFlowNode[], startY: number) => {
    let cursorX = 60;
    for (const n of rowNodes) {
      const override = layoutOverride?.nodes[n.id];
      const fx = override ? override.x : cursorX;
      const fy = override ? override.y : startY;
      n.position = { x: fx, y: fy };
      n.data.layoutSource = override ? "override" : "auto";
      n.data.layoutX = fx;
      n.data.layoutY = fy;
      assignPortOffsets(n);
      cursorX += (n.width ?? n.data.estimatedWidth) + 28;
    }
  };

  const isolatedNodes = topo.topNodes
    .filter((n) => topo.isolatedTopIds.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (isolatedNodes.length > 0) {
    placeRow(isolatedNodes, busSectionBottomY + 72);
  }

  const unclaimedLeaves = topo.topNodes.filter(
    (n) => topo.pureBusLeafIds.has(n.id) && !claimedLeafIds.has(n.id),
  );
  if (unclaimedLeaves.length > 0) {
    placeRow(unclaimedLeaves, busSectionBottomY + 72);
  }

  computeBusTapAnchors(topo.busNodes, edges, nodeById);
  routeCommunicationEdges(nodes, edges, nodeById);

  return { nodes, edges };
}
