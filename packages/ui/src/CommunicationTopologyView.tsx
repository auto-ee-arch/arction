import { tsnOverlay } from "./communication/tsnOverlay";
import { assignPortOffsets } from "./communication/ports";
import { bandwidthRow, bandwidthUnit } from "./format";
import { ConnectionMode, type EdgeTypes } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { COMMUNICATION_NODE_TYPES } from "./communication/CommunicationNodes";
import { NetworkFilterBar } from "./communication/NetworkFilterBar";
import {
  applyCommunicationHighlights,
  buildCommunicationGraph,
  communicationPathHighlight,
  diagnosticPathHighlight,
  hasDiagnosticOverlayData,
  layoutCommunicationGraph,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
  type CommunicationHighlight,
} from "./communicationLayout";
import type { EdgeTooltipContent } from "./EdgeTooltip";
import { FlowCanvas, useAsyncFlowLayout } from "./flowCanvas";
import type { FlowActions } from "./flowInteraction";
import { formatPct } from "./format";
import { OrthogonalElkEdge } from "./OrthogonalEdge";
import type { FilterCriteria } from "./search";
import { computeTraceabilityChain, type TraceabilityChain } from "./traceability";
import { layoutTopology, useUnconnectedNodes } from "./unconnectedNodes";
import { ethernetHighlight, vlanLabel } from "./vlan";
import { isEthernetNetwork, resolveNetworkTopology, type PagesModelBundle, type ViewLayout } from "./types";

const NO_FILTERS: string[] = [];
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
    const unit = bandwidthUnit(data.maxBandwidthMbps);
    const pctPart =
      data.peakUtilizationPct != null
        ? ` (${formatPct(data.peakUtilizationPct)})`
        : "";
    details.push({
      label: "Bandwidth",
      value: `avg ${unit.number(data.avgMbps ?? 0, true)} ${unit.label} · peak ${bandwidthRow(data.peakMbps, data.maxBandwidthMbps, true)}${pctPart}`,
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
  revealNodeId?: string | null;
  onDismissReveal?: () => void;
  selectedEntityId?: string | null;
  traceChain?: TraceabilityChain | null;
  readonly: boolean;
  diagnosticOverlayActive?: boolean;
  onDiagnosticOverlayChange?: (active: boolean) => void;
  onSelectEntity?: (entityId: string | null) => void;
}

export function CommunicationTopologyView({
  model,
  filter,
  selectedEntityId = null, initialFocus, revealNodeId, onDismissReveal,
  traceChain = null,
  readonly,
  diagnosticOverlayActive: controlledDiagOverlay,
  onDiagnosticOverlayChange,
  onSelectEntity,
  onSaveNodeLayouts,
  onCanvasConnect,
}: CommunicationTopologyViewProps) {
  const [selectedNetworkIds, setSelectedNetworkIds] = useState<string[]>([]);
  const [uncontrolledDiagOverlay, setUncontrolledDiagOverlay] = useState(false);
  const isDiagOverlayControlled = controlledDiagOverlay !== undefined;
  const diagnosticOverlayActive = isDiagOverlayControlled
    ? controlledDiagOverlay
    : uncontrolledDiagOverlay;
  const setDiagnosticOverlayActive = useCallback(
    (next: boolean) => {
      if (!isDiagOverlayControlled) {
        setUncontrolledDiagOverlay(next);
      }
      onDiagnosticOverlayChange?.(next);
    },
    [isDiagOverlayControlled, onDiagnosticOverlayChange],
  );

  const [tsnRoute, setTsnRoute] = useState<string>();
  const tsn = useMemo(() => tsnOverlay(model, tsnRoute, setTsnRoute), [model, tsnRoute]);
  const [showTsn, setShowTsn] = useState(false);
  const hasDiagnostics = useMemo(() => hasDiagnosticOverlayData(model), [model]);
  const ethernet = model.model.networks.find(n => n.id === selectedEntityId && isEthernetNetwork(n));
  const effectiveDiagOverlay = hasDiagnostics && diagnosticOverlayActive && !ethernet;

  const availableNetworks = useMemo(
    () =>
      [...model.model.networks]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((net) => ({
          id: net.id,
          name: net.name,
          topology: resolveNetworkTopology(net),
          ethernet: isEthernetNetwork(net),
          status: model.budgets.network.networks[net.id]?.status ?? "ok",
        })),
    [model],
  );

  const [selectedVid, setSelectedVid] = useState<number>();
  useEffect(() => setSelectedVid(undefined), [ethernet?.id]);
  const vlans = ethernet?.ethernet?.vlans ?? [];
  const vid = vlans.find(v => v.id === selectedVid)?.id;
  const ethernetPath = useMemo(
    () => ethernet && ethernetHighlight(model.model, ethernet, vid),
    [model, ethernet, vid],
  );
  const diagnosticPath = useMemo(
    () =>
      !ethernet
        ? diagnosticPathHighlight(model, effectiveDiagOverlay, selectedEntityId)
        : undefined,
    [model, ethernet, effectiveDiagOverlay, selectedEntityId],
  );
  const commPath = useMemo(
    () =>
      !ethernet && !diagnosticPath
        ? communicationPathHighlight(model, selectedEntityId)
        : undefined,
    [model, ethernet, diagnosticPath, selectedEntityId],
  );
  const communicationHighlight: CommunicationHighlight | undefined = useMemo(() => {
    if (ethernetPath) return { kind: "path", highlight: ethernetPath };
    if (diagnosticPath) return { kind: "diagnostic", highlight: diagnosticPath };
    if (commPath) return { kind: "path", highlight: commPath };
    return undefined;
  }, [ethernetPath, diagnosticPath, commPath]);
  const highlight = communicationHighlight?.highlight;
  const commTraceChain = useMemo(
    () =>
      !highlight && traceChain
        ? computeTraceabilityChain(model, traceChain.selectedId, { excludePower: true })
        : null,
    [model, highlight, traceChain],
  );

  const activeSelectedNetworkIds = useMemo(() => {
    if (ethernet || !selectedNetworkIds.length) return NO_FILTERS;
    const validIds = new Set(availableNetworks.map((n) => n.id));
    return selectedNetworkIds.filter((id) => validIds.has(id));
  }, [availableNetworks, selectedNetworkIds, ethernet]);

  const toggleNetworkFilter = (netId: string) => {
    if (model.model.networks.some(n => n.id === netId && isEthernetNetwork(n))) {
      setSelectedNetworkIds(NO_FILTERS);
      const nextSelected = ethernet?.id === netId ? null : netId;
      if (nextSelected && diagnosticOverlayActive) {
        setDiagnosticOverlayActive(false);
      }
      onSelectEntity?.(nextSelected);
      return;
    }
    if (ethernet) onSelectEntity?.(null);
    setSelectedNetworkIds((prev) =>
      prev.includes(netId) ? prev.filter((id) => id !== netId) : [...prev, netId],
    );
  };

  const scope = useMemo(
    () => ({ domainId: filter.domainId, teamId: filter.teamId }),
    [filter.domainId, filter.teamId],
  );

  const { visibility, toggle } = useUnconnectedNodes(
    model, scope, "communication", revealNodeId ?? initialFocus ?? null, onDismissReveal, highlight?.nodes,
  );
  const dense = availableNetworks.filter(n => n.topology === "bus").length >= 6;
  const [folds, setFolds] = useState<Record<string,boolean>>({});
  const activePathHighlight = diagnosticPath ?? commPath;
  const commUnfoldedBusKey = dense && activePathHighlight
    ? availableNetworks
        .filter(n => n.topology === "bus" && activePathHighlight.nodes.has(n.id))
        .map(n => n.id)
        .join(",")
    : "";
  const graphInput = useMemo(() => {
    const unfoldedByCommPath = commUnfoldedBusKey ? new Set(commUnfoldedBusKey.split(",")) : null;
    const graph = buildCommunicationGraph(model, scope, activeSelectedNetworkIds, visibility);
    const hidden = new Set<string>();
    const byNode = new Map<string, Set<string>>();
    for (const link of model.model.links) {
      for (const id of [link.from_node, link.to_node]) {
        if (!id) continue;
        const nets = byNode.get(id) ?? new Set<string>();
        nets.add(link.to_node ? link.id : link.network ?? link.id);
        byNode.set(id, nets);
      }
    }
    // A folded bus must not hide an unwired member of an Ethernet Network.
    for (const node of model.model.nodes) {
      for (const port of node.ports ?? []) {
        if (port.ethernet?.vlan_network) byNode.get(node.id)?.add(port.ethernet.vlan_network);
      }
    }
    for (const bus of graph.nodes.filter(n => n.type === "busNetworkNode")) {
      const links = model.model.links.filter(l => l.network === bus.id && !l.to_node);
      const attached = new Set(links.map(l => l.from_node));
      const reveal =
        Boolean(unfoldedByCommPath?.has(bus.id)) ||
        Boolean(
          initialFocus &&
            (bus.id === initialFocus ||
              attached.has(initialFocus) ||
              links.some(l => l.id === initialFocus)),
        );
      const collapsed = folds[bus.id] ?? (dense && !reveal && !activeSelectedNetworkIds.length);
      bus.data.branch = {count: attached.size, collapsed,
        toggle: () => setFolds(prev => ({...prev,[bus.id]: !collapsed}))};
      if (collapsed) for (const id of attached) {
        if (byNode.get(id)?.size === 1 && !graph.nodes.some(n => n.parentId === id || (n.id === id && n.parentId))) hidden.add(id);
      }
    }
    return {nodes:graph.nodes.filter(n => !hidden.has(n.id)),
      edges:graph.edges.filter(e => !hidden.has(e.source) && !hidden.has(e.target))};
  }, [model, scope, activeSelectedNetworkIds, dense, folds, initialFocus, visibility, commUnfoldedBusKey]);

  const layoutOverride = model.layouts.communication ?? null;
  const runLayout = useCallback(
    (
      graph: { nodes: CommunicationFlowNode[]; edges: CommunicationFlowEdge[] },
      override?: ViewLayout | null,
    ) => layoutTopology(graph, override, visibility.ids, layoutCommunicationGraph, assignPortOffsets),
    [visibility],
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
    const base = applyCommunicationHighlights(
      layoutState,
      filter.query,
      selectedEntityId,
      commTraceChain,
      communicationHighlight,
    );
    const highlighted = showTsn && tsn ? tsn.decorate(base) : base;
    const nodes = decorateNodes(
      highlighted.nodes,
      (node) => !readonly && !node.parentId,
    );
    const edges = decorateEdgesForDrag(highlighted.edges, nodes);
    return { nodes, edges };
  }, [
    layoutState,
    showTsn, tsn,
    filter.query,
    selectedEntityId,
    commTraceChain,
    communicationHighlight,
    readonly,
    decorateNodes,
    decorateEdgesForDrag,
  ]);

  const members = ethernetPath && displayedGraph.nodes.filter(n => n.data.isHighlighted);
  const portCount = members?.reduce((count, n) =>
    count + (n.data.ports?.filter(p => p.highlighted).length ?? 0), 0);
  const linkCount = ethernetPath && displayedGraph.edges.filter(e => e.data?.isHighlighted).length;

  return (
    <FlowCanvas
      selectedEntityId={selectedEntityId} initialFocus={initialFocus}
      focusTargets={highlight}
      onFocusEntity={id => {
        if (highlight) return;
        const branches = model.model.links.filter(l => !l.to_node && l.network &&
          (l.id === id || l.from_node === id || l.network === id));
        setFolds(prev => ({...prev, ...Object.fromEntries(branches.map(l => [l.network, false]))}));
      }}
      onOverview={() => {
        setSelectedNetworkIds(NO_FILTERS);
        setFolds(prev => Object.keys(prev).length ? {} : prev);
      }}
      testId="communication-topology-view"
      withSubbar
      subbar={
        <NetworkFilterBar
          networks={availableNetworks}
          selectedNetworkIds={ethernet ? [ethernet.id] : activeSelectedNetworkIds}
          onClearSelection={() => {
            setSelectedNetworkIds(NO_FILTERS);
            if (ethernet) onSelectEntity?.(null);
          }}
          onToggleNetwork={toggleNetworkFilter}
        >
          {toggle}
          {tsn && <button type="button" className={`arction-filter-chip${showTsn ? " arction-filter-chip--active" : ""}`}
            aria-pressed={showTsn} onClick={() => setShowTsn(!showTsn)}>TSN</button>}
          {showTsn && tsn?.legend}
          {hasDiagnostics && (
            <button
              type="button"
              className={`arction-net-chip${effectiveDiagOverlay ? " arction-net-chip--active" : ""}`}
              aria-pressed={effectiveDiagOverlay}
              data-testid="toggle-diagnostic-paths-overlay"
              onClick={() => {
                if (ethernet) {
                  onSelectEntity?.(null);
                  setDiagnosticOverlayActive(true);
                } else {
                  setDiagnosticOverlayActive(!diagnosticOverlayActive);
                }
              }}
            >
              Diagnostic Paths
            </button>
          )}
          {diagnosticPath && (
            <span role="status" className="arction-inline-label" data-testid="diagnostic-paths-status">
              {diagnosticPath.focusedLabel ? `Trace: ${diagnosticPath.focusedLabel} · ` : ""}
              {diagnosticPath.routeCount} route{diagnosticPath.routeCount === 1 ? "" : "s"} ·{" "}
              {diagnosticPath.targetCount} target{diagnosticPath.targetCount === 1 ? "" : "s"}
              {model.budgets.reprogramming
                ? ` · eff ${model.budgets.reprogramming.efficiency}`
                : ""}
            </span>
          )}
          {vlans.length > 0 && (
            <label className="arction-inline-label">
              VLAN{" "}
              <select aria-label="VLAN" value={vid ?? ""}
                onChange={event => setSelectedVid(Number(event.target.value) || undefined)}>
                <option value="">All VLANs</option>
                {vlans.map(v => <option key={v.id} value={v.id}>{vlanLabel(ethernet, v.id)}</option>)}
              </select>
            </label>
          )}
          {members && (
            <span role="status" className="arction-inline-label">
              {members.length} device{members.length === 1 ? "" : "s"} · {portCount} port{portCount === 1 ? "" : "s"} · {linkCount} Link{linkCount === 1 ? "" : "s"}
            </span>
          )}
        </NetworkFilterBar>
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
