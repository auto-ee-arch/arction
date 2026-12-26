import {
  useUpdateNodeInternals,
  useStore,
  type Edge,
  type Connection,
  type Node,
  type NodeChange,
} from "@xyflow/react";
import { useCallback, useEffect, useState } from "react";

export interface NodeInternalsSyncProps {
  nodes: Node[];
  revision: number;
}

/**
 * Keeps React Flow's internal `handleBounds` synchronized whenever a layout pass
 * repositions dynamic handles (e.g. orthogonal ELK ports or bus rail tap anchors)
 * without changing a node's outer DOM dimensions.
 */
export function NodeInternalsSync({ nodes, revision }: NodeInternalsSyncProps) {
  const updateNodeInternals = useUpdateNodeInternals();
  const host = useStore(state => state.domNode);
  const zoom = useStore(state => state.transform[2]);

  // Keep the hover target visible at fit-to-view zoom without moving edge anchors.
  useEffect(() => {
    host?.style.setProperty("--arction-handle-size", `${Math.max(10, 10 / zoom)}px`);
  }, [host, zoom]);

  useEffect(() => {
    if (
      revision === 0 ||
      nodes.length === 0 ||
      typeof window === "undefined" ||
      typeof window.DOMMatrixReadOnly !== "function"
    ) {
      return;
    }
    updateNodeInternals(nodes.map((node) => node.id));
  }, [nodes, revision, updateNodeInternals]);

  return null;
}

export interface CanvasConnection {
  sourceId: string;
  targetId: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export interface FlowActions {
  initialFocus?: string | null;
  onSaveNodeLayouts?: (updates: Record<string, { x: number; y: number }>) => void;
  onCanvasConnect?: (connection: CanvasConnection) => void;
}

export function useInteractiveFlowNodes<TNode extends Node>(
  readonly: boolean,
  nodes: TNode[],
  { onSaveNodeLayouts, onCanvasConnect }: FlowActions,
) {
  const handleNodeDragStop = (_event: unknown, node: TNode) => {
    if (readonly || node.parentId || !node.draggable || !onSaveNodeLayouts) return;
    const x = Math.round(node.position.x);
    const y = Math.round(node.position.y);
    const baseline = nodes.find((n) => n.id === node.id);
    if (baseline && Math.round(baseline.position.x) === x && Math.round(baseline.position.y) === y) return;
    onSaveNodeLayouts({ [node.id]: { x, y } });
  };

  const handleConnect = ({ source, target, sourceHandle, targetHandle }: Connection) => {
    if (readonly || !source || !target || source === target) return;
    onCanvasConnect?.({ sourceId: source, targetId: target, sourceHandle, targetHandle });
  };

  const [measuredById, setMeasuredById] = useState<
    Record<string, { width: number; height: number }>
  >({});
  const [dragPositions, setDragPositions] = useState<
    Record<string, { x: number; y: number }>
  >({});
  const [draggingNodeIds, setDraggingNodeIds] = useState<Set<string>>(
    () => new Set(),
  );

  const resetDragState = useCallback(() => {
    setDragPositions({});
    setDraggingNodeIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);

  const handleNodesChange = useCallback(
    (changes: NodeChange<TNode>[]) => {
      let dimUpdates: Record<string, { width: number; height: number }> | null =
        null;
      let posUpdates: Record<string, { x: number; y: number }> | null = null;
      let dragDelta: Array<{ id: string; dragging: boolean }> | null = null;

      for (const change of changes) {
        if (change.type === "dimensions" && change.dimensions) {
          dimUpdates ??= {};
          dimUpdates[change.id] = {
            width: change.dimensions.width,
            height: change.dimensions.height,
          };
        } else if (!readonly && change.type === "position") {
          if (change.position) {
            posUpdates ??= {};
            posUpdates[change.id] = {
              x: Math.round(change.position.x),
              y: Math.round(change.position.y),
            };
          }
          if (typeof change.dragging === "boolean") {
            dragDelta ??= [];
            dragDelta.push({ id: change.id, dragging: change.dragging });
          }
        }
      }

      if (dimUpdates) {
        const nextDims = dimUpdates;
        setMeasuredById((prev) => {
          let changed = false;
          for (const [id, dim] of Object.entries(nextDims)) {
            const cur = prev[id];
            if (!cur || cur.width !== dim.width || cur.height !== dim.height) {
              changed = true;
              break;
            }
          }
          return changed ? { ...prev, ...nextDims } : prev;
        });
      }

      if (posUpdates) {
        const nextPos = posUpdates;
        setDragPositions((prev) => ({ ...prev, ...nextPos }));
      }

      if (dragDelta) {
        const delta = dragDelta;
        setDraggingNodeIds((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const item of delta) {
            if (item.dragging && !next.has(item.id)) {
              next.add(item.id);
              changed = true;
            } else if (!item.dragging && next.has(item.id)) {
              next.delete(item.id);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    },
    [readonly],
  );

  const decorateNodes = useCallback(
    (
      nodes: TNode[],
      isNodeDraggable?: (node: TNode) => boolean,
    ): TNode[] => {
      return nodes.map((node) => {
        const measured = measuredById[node.id] ?? node.measured;
        const dragPos = !readonly ? dragPositions[node.id] : undefined;
        const draggable = isNodeDraggable ? isNodeDraggable(node) : !readonly;
        return {
          ...node,
          draggable,
          ...(measured ? { measured } : {}),
          ...(dragPos
            ? {
                position: dragPos,
                data: {
                  ...node.data,
                  layoutX: dragPos.x,
                  layoutY: dragPos.y,
                },
              }
            : {}),
        };
      });
    },
    [measuredById, dragPositions, readonly],
  );

  const decorateEdgesForDrag = useCallback(
    <TEdge extends Edge>(edges: TEdge[], nodes: TNode[]): TEdge[] => {
      if (readonly || draggingNodeIds.size === 0) {
        return edges;
      }
      // Include child nodes (e.g. integrated switches, partitions, functions) whose parent container is being dragged
      const affectedIds = new Set<string>(draggingNodeIds);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const node of nodes) {
          if (
            node.parentId &&
            affectedIds.has(node.parentId) &&
            !affectedIds.has(node.id)
          ) {
            affectedIds.add(node.id);
            expanded = true;
          }
        }
      }

      return edges.map((edge) => {
        if (!affectedIds.has(edge.source) && !affectedIds.has(edge.target)) {
          return edge;
        }
        if (!edge.data) {
          return edge;
        }
        return {
          ...edge,
          data: {
            ...edge.data,
            routePoints: undefined,
            labelPoint: undefined,
          },
        };
      });
    },
    [readonly, draggingNodeIds],
  );

  return {
    handleConnect,
    handleNodeDragStop,
    handleNodesChange,
    resetDragState,
    decorateNodes,
    decorateEdgesForDrag,
  };
}
