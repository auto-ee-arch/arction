import {
  Background, MiniMap, Panel, useReactFlow,
  Controls,
  ReactFlow,
  type Connection,
  type ConnectionMode,
  type Edge,
  type EdgeTypes,
  type Node,
  type NodeChange,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  computeTooltipPosition,
  EdgeTooltip,
  type EdgeTooltipContent,
  type EdgeTooltipState,
} from "./EdgeTooltip";
import {
  NodeInternalsSync,
  useInteractiveFlowNodes,
  type FlowActions,
} from "./flowInteraction";
import type { ViewLayout } from "./types";

export interface AsyncFlowLayoutState<
  TNode extends Node,
  TEdge extends Edge,
> {
  nodes: TNode[];
  edges: TEdge[];
  ready: boolean;
  error: string | null;
  revision: number;
}

export interface UseAsyncFlowLayoutParams<
  TNode extends Node,
  TEdge extends Edge,
> extends FlowActions {
  graphInput: { nodes: TNode[]; edges: TEdge[] };
  layoutOverride: ViewLayout | null;
  layoutGraph: (
    graph: { nodes: TNode[]; edges: TEdge[] },
    override?: ViewLayout | null,
  ) => Promise<{ nodes: TNode[]; edges: TEdge[] }>;
  readonly: boolean;
}

export function useAsyncFlowLayout<TNode extends Node, TEdge extends Edge>({
  graphInput,
  layoutOverride,
  layoutGraph,
  readonly,
  onSaveNodeLayouts,
  onCanvasConnect,
}: UseAsyncFlowLayoutParams<TNode, TEdge>) {
  const [layoutState, setLayoutState] = useState<
    AsyncFlowLayoutState<TNode, TEdge>
  >({
    nodes: [],
    edges: [],
    ready: false,
    error: null,
    revision: 0,
  });

  const interactive = useInteractiveFlowNodes<TNode>(readonly, layoutState.nodes, {
    onSaveNodeLayouts,
    onCanvasConnect,
  });
  const { resetDragState } = interactive;

  useEffect(() => {
    let cancelled = false;
    void layoutGraph(graphInput, layoutOverride)
      .then((result) => {
        if (!cancelled) {
          resetDragState();
          setLayoutState((prev) => ({
            nodes: result.nodes,
            edges: result.edges,
            ready: true,
            error: null,
            revision: prev.revision + 1,
          }));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          resetDragState();
          setLayoutState((prev) => ({
            nodes: graphInput.nodes,
            edges: graphInput.edges,
            ready: true,
            error: err instanceof Error ? err.message : String(err),
            revision: prev.revision + 1,
          }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [graphInput, layoutOverride, layoutGraph, resetDragState]);

  return {
    layoutState,
    ...interactive,
  };
}

export interface FlowCanvasProps<TNode extends Node, TEdge extends Edge> {
  testId: string;
  selectedEntityId?: string | null;
  initialFocus?: string | null;
  edgesOnSelect?: boolean;
  focusTargets?: { nodes: ReadonlySet<string>; links: ReadonlySet<string> };
  onFocusEntity?: (id: string) => void;
  onOverview?: () => void;
  overlay?: ReactNode;
  withSubbar?: boolean;
  hostDataAttributes?: Record<`data-${string}`, string>;
  subbar?: ReactNode;
  layoutState: AsyncFlowLayoutState<TNode, TEdge>;
  nodes: TNode[];
  edges: TEdge[];
  nodeTypes: NodeTypes;
  edgeTypes: EdgeTypes;
  readonly: boolean;
  connectionMode?: ConnectionMode;
  onNodesChange: (changes: NodeChange<TNode>[]) => void;
  onNodeDragStop: (event: unknown, node: TNode) => void;
  onConnect: (connection: Connection) => void;
  onNodeClick?: (node: TNode) => void;
  onEdgeClick?: (edge: TEdge) => void;
  onPaneClick?: () => void;
  buildEdgeTooltip: (edge: TEdge) => EdgeTooltipContent;
}

export function FlowCanvas<TNode extends Node, TEdge extends Edge>({
  testId, selectedEntityId, initialFocus, edgesOnSelect, focusTargets, onFocusEntity, onOverview, overlay,
  withSubbar = false,
  hostDataAttributes,
  subbar,
  layoutState,
  nodes,
  edges,
  nodeTypes,
  edgeTypes,
  readonly,
  connectionMode,
  onNodesChange,
  onNodeDragStop,
  onConnect,
  onNodeClick,
  onEdgeClick,
  onPaneClick,
  buildEdgeTooltip,
}: FlowCanvasProps<TNode, TEdge>) {
  const [focused, setFocused] = useState(Boolean(initialFocus));
  const [overview, setOverview] = useState(0);
  // Guide and Budget jumps request focus before the asynchronous layout arrives.
  const canFocus = !!selectedEntityId && (!focusTargets || (layoutState.ready
    ? nodes.some(n => focusTargets.nodes.has(n.id))
    : focusTargets.nodes.size > 0));
  const focusId = focused && canFocus ? selectedEntityId : null;
  const adjacent = new Set(focusId ? focusTargets?.nodes : undefined);
  if (focusId && !focusTargets) {
    adjacent.add(focusId);
    for (const e of edges) {
      if ([e.source, e.target, e.id, e.data?.entityId, e.data?.networkId, e.data?.linkId].includes(focusId) ||
          ["upstream","downstream","both","selected"].includes(String(e.data?.traceRole))) {
        adjacent.add(e.source);
        adjacent.add(e.target);
      }
    }
  }
  if (focusId) {
    for (const node of nodes) {
      if (node.parentId && adjacent.has(node.id)) adjacent.add(node.parentId);
    }
  }
  const inFocus = nodes.filter(n => adjacent.has(n.id));
  const isolate = inFocus.length > 0;
  const visibleEdges = isolate
    ? edges.filter(e => focusTargets?.links.has(e.id) ?? (adjacent.has(e.source) && adjacent.has(e.target)))
    : edgesOnSelect
      ? edges.filter(e => e.source === selectedEntityId || e.target === selectedEntityId || e.data?.entityId === selectedEntityId)
      : edges;
  const hostRef = useRef<HTMLDivElement>(null);
  const [edgeTooltip, setEdgeTooltip] = useState<EdgeTooltipState | null>(null);

  const updateTooltipFromEvent = (event: MouseEvent, edge: TEdge) => {
    const rect = hostRef.current?.getBoundingClientRect();
    const pos = rect
      ? computeTooltipPosition(event.clientX, event.clientY, rect)
      : { x: 16, y: 16 };
    setEdgeTooltip({
      content: buildEdgeTooltip(edge),
      x: pos.x,
      y: pos.y,
    });
  };

  const flowContent = (
    <>
      <ReactFlow
        nodes={isolate ? nodes.map(n => adjacent.has(n.id) ? n : {...n, style:{...n.style, opacity:0.16}}) : nodes}
        edges={visibleEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        minZoom={0.03}
        nodesDraggable={!readonly}
        connectionMode={connectionMode}
        nodesConnectable={!readonly}
        elementsSelectable
        deleteKeyCode={null}
        onNodesChange={onNodesChange}
        onNodeDragStop={onNodeDragStop}
        onConnect={onConnect}
        onNodeClick={(_event, node) => onNodeClick?.(node)}
        onEdgeClick={(_event, edge) => onEdgeClick?.(edge)}
        onEdgeMouseEnter={(event, edge) => updateTooltipFromEvent(event, edge)}
        onEdgeMouseMove={(event, edge) => updateTooltipFromEvent(event, edge)}
        onEdgeMouseLeave={() => setEdgeTooltip(null)}
        onPaneClick={onPaneClick}
      >
        {overlay}
        <Background color="#334155" gap={20} />
        <Controls showInteractive={!readonly} />
        <MiniMap pannable zoomable style={{width:124,height:82}} />
        <Panel position="top-right" className="arction-focus-controls">
          <button type="button" className="arction-view-tab-btn" disabled={!canFocus}
            aria-pressed={!!focusId} onClick={() => {
              if (!focused && selectedEntityId) onFocusEntity?.(selectedEntityId);
              setFocused(!focused);
            }}>Focus</button>
          <button type="button" className="arction-view-tab-btn" onClick={() => {
            setFocused(false);
            setOverview(v => v + 1);
            onOverview?.();
            onPaneClick?.();
          }}>Back to Overview</button>
        </Panel>
        <FitDiagram ids={inFocus.map(n => n.id).join(",")} revision={layoutState.revision} overview={overview} />
        <NodeInternalsSync
          nodes={layoutState.nodes}
          revision={layoutState.revision}
        />
      </ReactFlow>
      <EdgeTooltip tooltip={edgeTooltip} />
    </>
  );

  return (
    <div
      ref={hostRef}
      className={
        withSubbar
          ? "arction-canvas-host arction-canvas-host--with-subbar"
          : "arction-canvas-host"
      }
      data-testid={testId}
      data-layout-ready={layoutState.ready ? "true" : "false"}
      {...hostDataAttributes}
    >
      {subbar}
      {layoutState.error && (
        <div role="alert" className="arction-layout-error">
          Auto-layout failed: {layoutState.error}
        </div>
      )}
      {withSubbar ? (
        <div className="arction-canvas-flow-wrap">{flowContent}</div>
      ) : (
        flowContent
      )}
    </div>
  );
}

function FitDiagram({ids, revision, overview}: {ids:string; revision:number; overview:number}) {
  const {fitView} = useReactFlow();
  useEffect(() => {
    if (!revision) return;
    const frame = requestAnimationFrame(() => {
      // Newly revealed cards may have initial dimensions but no DOM measurement yet.
      void fitView({includeHiddenNodes:true, nodes:ids ? ids.split(",").map(id => ({id})) : undefined, padding:0.18, maxZoom:1.2});
    });
    return () => cancelAnimationFrame(frame);
  }, [fitView, ids, revision, overview]);
  return null;
}
