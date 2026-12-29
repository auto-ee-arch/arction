import { getProblemStatus, worstStatus } from "../traceability";
import {
  isEthernetNetwork,
  type CheckStatus,
  type DiagnosticRole,
  type LinkEntity,
  type NetworkEntity,
  type PagesModelBundle,
  type ResolvedDiagnosticRoute,
} from "../types";
import type { TopologyPathHighlight } from "../vlan";

export interface DiagnosticNodeOverlay {
  role: DiagnosticRole;
  isTranslation: boolean;
  status: CheckStatus;
  reprogLabel?: string;
}

export interface DiagnosticOverlayHighlight extends TopologyPathHighlight {
  nodeOverlays: Map<string, DiagnosticNodeOverlay>;
  linkStatuses: Map<string, CheckStatus>;
  routeCount: number;
  targetCount: number;
  focusedLabel?: string;
}

function formatReprogLabel(
  bundle: PagesModelBundle,
  nodeId: string,
): { label?: string; status: CheckStatus } {
  const problemStatus = getProblemStatus(bundle, nodeId);
  const reprog = bundle.budgets.reprogramming?.nodes[nodeId];
  if (!reprog) {
    return { status: problemStatus };
  }
  const status = worstStatus(reprog.status, problemStatus);
  const est =
    reprog.estimated_time_min != null
      ? `${reprog.estimated_time_min.toFixed(2)}m`
      : "n/a";
  return {
    label: `${est} / ${reprog.max_time_min.toFixed(2)}m`,
    status,
  };
}

export function hasDiagnosticOverlayData(bundle: PagesModelBundle): boolean {
  return (
    (bundle.resolved_diagnostic_routes?.length ?? 0) > 0 ||
    bundle.model.nodes.some((n) => Boolean(n.diagnostics))
  );
}

/**
 * Computes the Communication Topology highlight for the toggleable Diagnostic Paths overlay
 * (and for direct DiagnosticRoute selection even when the overlay is off), respecting ADR 0016
 * by projecting only traversed diagnostic Nodes, bus Networks, Links, and bound Ports.
 */
export function diagnosticPathHighlight(
  bundle: PagesModelBundle,
  overlayEnabled: boolean,
  selectedEntityId?: string | null,
): DiagnosticOverlayHighlight | undefined {
  const allRoutes = bundle.resolved_diagnostic_routes ?? [];
  const selectedExplicitRoute = selectedEntityId
    ? (bundle.model.diagnostic_routes ?? []).find((r) => r.id === selectedEntityId)
    : undefined;

  if (!overlayEnabled && !selectedExplicitRoute) {
    return undefined;
  }

  const routed = allRoutes.filter((r) => r.kind !== "unrouted");
  const nodeById = new Map(bundle.model.nodes.map((n) => [n.id, n]));
  const netById = new Map<string, NetworkEntity>(
    bundle.model.networks.map((n) => [n.id, n]),
  );
  const linkById = new Map<string, LinkEntity>(
    bundle.model.links.map((l) => [l.id, l]),
  );

  let activeRoutes: ResolvedDiagnosticRoute[] = routed;
  let focusedLabel: string | undefined;

  if (selectedExplicitRoute) {
    const matched = routed.filter(
      (r) =>
        r.route_id === selectedExplicitRoute.id ||
        (r.tester === selectedExplicitRoute.tester &&
          r.target === selectedExplicitRoute.target),
    );
    activeRoutes = matched;
    focusedLabel = selectedExplicitRoute.id;
  } else if (overlayEnabled && selectedEntityId) {
    const selectedNode = nodeById.get(selectedEntityId);
    if (selectedNode?.diagnostics) {
      if (selectedNode.diagnostics.role === "tester") {
        activeRoutes = routed.filter((r) => r.tester === selectedNode.id);
        focusedLabel = selectedNode.id;
      } else {
        const matching = routed.filter(
          (r) =>
            r.target === selectedNode.id ||
            (r.translation_nodes ?? []).includes(selectedNode.id),
        );
        if (matching.length > 0) {
          activeRoutes = matching;
          focusedLabel = selectedNode.id;
        }
      }
    }
  }

  const nodes = new Set<string>();
  const links = new Set<string>();
  const ports = new Map<string, Set<string>>();
  const linkStatuses = new Map<string, CheckStatus>();
  const translationNodeIds = new Set<string>();

  const markPort = (nodeId: string, portId: string | null | undefined) => {
    if (!portId) return;
    let set = ports.get(nodeId);
    if (!set) {
      set = new Set<string>();
      ports.set(nodeId, set);
    }
    set.add(portId);
  };

  for (const route of activeRoutes) {
    const targetReprog = formatReprogLabel(bundle, route.target);
    for (const nodeId of route.traversed_nodes) {
      nodes.add(nodeId);
    }
    for (const txId of route.translation_nodes ?? []) {
      translationNodeIds.add(txId);
    }
    for (const netId of route.traversed_networks) {
      const net = netById.get(netId);
      if (net && !isEthernetNetwork(net)) {
        nodes.add(netId);
      }
    }
    for (const linkId of route.traversed_links) {
      links.add(linkId);
      const prev = linkStatuses.get(linkId) ?? "ok";
      linkStatuses.set(linkId, worstStatus(prev, targetReprog.status));
      const link = linkById.get(linkId);
      if (link) {
        nodes.add(link.from_node);
        markPort(link.from_node, link.from_port);
        if (link.to_node) {
          nodes.add(link.to_node);
          markPort(link.to_node, link.to_port);
        } else if (link.network) {
          const net = netById.get(link.network);
          if (net && !isEthernetNetwork(net)) {
            nodes.add(link.network);
          }
        }
      }
    }
  }

  // If overlay is enabled and there are diagnostic nodes with no resolved routes yet (e.g. unrouted),
  // keep those diagnostic nodes highlighted when nothing else is focused so users can spot them.
  if (overlayEnabled && !focusedLabel && activeRoutes.length === 0) {
    for (const node of bundle.model.nodes) {
      if (node.diagnostics) {
        nodes.add(node.id);
      }
    }
  }

  const nodeOverlays = new Map<string, DiagnosticNodeOverlay>();
  for (const node of bundle.model.nodes) {
    if (!node.diagnostics) continue;
    if (!nodes.has(node.id) && !overlayEnabled) continue;
    const { label, status } = formatReprogLabel(bundle, node.id);
    nodeOverlays.set(node.id, {
      role: node.diagnostics.role,
      isTranslation: translationNodeIds.has(node.id),
      status,
      reprogLabel: label,
    });
  }

  const targetSet = new Set(activeRoutes.map((r) => r.target));

  return {
    nodes,
    links,
    ports,
    nodeOverlays,
    linkStatuses,
    routeCount: activeRoutes.length,
    targetCount: targetSet.size,
    focusedLabel,
  };
}
