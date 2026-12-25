import {
  Background,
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
  testId,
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
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        minZoom={0.15}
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
        <Background color="#334155" gap={20} />
        <Controls showInteractive={!readonly} />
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
