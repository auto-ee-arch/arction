import { ConnectionMode, type EdgeTypes } from "@xyflow/react";
import { useCallback, useMemo, useState } from "react";
import { COMMUNICATION_NODE_TYPES } from "./communication/CommunicationNodes";
import { NetworkFilterBar } from "./communication/NetworkFilterBar";
import {
  applyCommunicationHighlights,
  buildCommunicationGraph,
  layoutCommunicationGraph,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
} from "./communicationLayout";
import type { EdgeTooltipContent } from "./EdgeTooltip";
import { FlowCanvas, useAsyncFlowLayout } from "./flowCanvas";
import type { FlowActions } from "./flowInteraction";
import { formatPct } from "./format";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
import type { FilterCriteria } from "./search";
import type { TraceabilityChain } from "./traceability";
import { resolveNetworkTopology, type PagesModelBundle, type ViewLayout } from "./types";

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

export interface CommunicationTopologyViewProps extends FlowActions {
  model: PagesModelBundle;
  filter: FilterCriteria;
  selectedEntityId?: string | null;
  traceChain?: TraceabilityChain | null;
  readonly: boolean;
  onSelectEntity?: (entityId: string | null) => void;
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
  const [selectedNetworkIds, setSelectedNetworkIds] = useState<string[]>([]);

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
  const runLayout = useCallback(
    (
      graph: { nodes: CommunicationFlowNode[]; edges: CommunicationFlowEdge[] },
      override?: ViewLayout | null,
    ) => layoutCommunicationGraph(graph, override),
    [],
  );

  const {
    layoutState,
    handleNodesChange,
    handleConnect,
    handleNodeDragStop,
    decorateNodes,
    decorateEdgesForDrag,
  } = useAsyncFlowLayout<CommunicationFlowNode, CommunicationFlowEdge>({
    graphInput,
    layoutOverride,
    layoutGraph: runLayout,
    readonly,
    onSaveNodeLayouts,
    onCanvasConnect,
  });

  const displayedGraph = useMemo(() => {
    const highlighted = applyCommunicationHighlights(
      layoutState,
      filter.query,
      selectedEntityId,
      traceChain,
    );
    const nodes = decorateNodes(
      highlighted.nodes,
      (node) => !readonly && !node.parentId,
    );
    const edges = decorateEdgesForDrag(highlighted.edges, nodes);
    return { nodes, edges };
  }, [
    layoutState,
    filter.query,
    selectedEntityId,
    traceChain,
    readonly,
    decorateNodes,
    decorateEdgesForDrag,
  ]);

  return (
    <FlowCanvas
      testId="communication-topology-view"
      withSubbar
      subbar={
        <NetworkFilterBar
          networks={availableNetworks}
          selectedNetworkIds={activeSelectedNetworkIds}
          onClearSelection={() => setSelectedNetworkIds([])}
          onToggleNetwork={toggleNetworkFilter}
        />
      }
      layoutState={layoutState}
      nodes={displayedGraph.nodes}
      edges={displayedGraph.edges}
      nodeTypes={COMMUNICATION_NODE_TYPES}
      edgeTypes={EDGE_TYPES}
      readonly={readonly}
      connectionMode={ConnectionMode.Loose}
      onNodesChange={handleNodesChange}
      onNodeDragStop={handleNodeDragStop}
      onConnect={handleConnect}
      onNodeClick={(node) => onSelectEntity?.(node.id)}
      onEdgeClick={(edge) => onSelectEntity?.(edge.data?.linkId ?? edge.id)}
      onPaneClick={() => onSelectEntity?.(null)}
      buildEdgeTooltip={buildCommunicationEdgeTooltip}
    />
  );
}
