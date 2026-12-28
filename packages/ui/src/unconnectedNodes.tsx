import type { Edge, Node } from "@xyflow/react";
import { positionFlowNode, type LayeredElkNodeData } from "./layeredElkLayout";
import { useMemo, useState } from "react";
import { matchesScope, resolveEntityOwner, type ScopeCriteria } from "./search";
import type { PagesModelBundle, ViewLayout } from "./types";

export interface NodeVisibility {
  ids: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  reveal: string | null;
}

export function unconnectedNodes(
  bundle: PagesModelBundle,
  topology: "communication" | "power",
) {
  const { nodes, links } = bundle.model;
  const connected = new Set<string>();
  if (topology === "communication") {
    for (const link of links) {
      connected.add(link.from_node);
      if (link.to_node) connected.add(link.to_node);
    }
    for (const node of nodes) {
      if (node.parent_node && connected.has(node.id)) connected.add(node.parent_node);
    }
  } else {
    for (const channel of bundle.model.power_channels) {
      connected.add(channel.source);
      for (const target of channel.targets) connected.add(target);
    }
  }
  return new Set(nodes.filter(node => !connected.has(node.id)).map(node => node.id));
}

export function useUnconnectedNodes(
  model: PagesModelBundle,
  scope: ScopeCriteria,
  topology: "communication" | "power",
  selectedId: string | null,
  onDismissReveal?: () => void,
  highlighted?: ReadonlySet<string>,
) {
  const [show, setShow] = useState(false);
  const all = useMemo(() => unconnectedNodes(model, topology), [model, topology]);
  const reveal = selectedId && all.has(selectedId) ? selectedId : null;
  // Ordinary Ethernet highlights do not change the layout.
  const extraMembers = !show && highlighted && [...all].some(id => highlighted.has(id))
    ? highlighted : undefined;
  const visibility = useMemo<NodeVisibility>(() => {
    const ids = new Set<string>();
    const hidden = new Set<string>();
    for (const node of model.model.nodes) {
      if (!all.has(node.id)) continue;
      if (node.id !== reveal && !matchesScope(node.domain, resolveEntityOwner(node, model), scope)) continue;
      ids.add(node.id);
      if (!show && node.id !== reveal && !extraMembers?.has(node.id)) hidden.add(node.id);
    }
    return { ids, hidden, reveal };
  }, [model, scope, all, reveal, show, extraMembers]);
  const toggle = (
    <label className="arction-inline-label">
      <input type="checkbox" checked={show} onChange={event => {
        onDismissReveal?.();
        setShow(event.target.checked);
      }} />
      Show unconnected nodes ({visibility.ids.size})
    </label>
  );
  return { visibility, toggle };
}

// Keep isolated hardware out of the automatic layout so revealing it cannot
// shift the wired diagram. Nested switches stay inside their host.
export async function layoutTopology<N extends Node<LayeredElkNodeData>, E extends Edge>(
  graph: { nodes: N[]; edges: E[] },
  override: ViewLayout | null | undefined,
  unconnected: ReadonlySet<string>,
  layout: (graph: { nodes: N[]; edges: E[] }, override?: ViewLayout | null) => Promise<{ nodes: N[]; edges: E[] }>,
  prepare?: (node: N) => void,
) {
  const wired: N[] = [];
  const separate: N[] = [];
  for (const node of graph.nodes) {
    if (unconnected.has(node.parentId ?? node.id)) separate.push(node);
    else wired.push(node);
  }
  const result = await layout({ nodes: wired, edges: graph.edges }, override);
  for (const node of result.nodes) {
    if (unconnected.has(node.id)) node.className = "arction-unconnected";
  }
  if (!separate.length) return result;
  let right = 0;
  for (const node of result.nodes) {
    if (!node.parentId) right = Math.max(right, node.position.x + (node.width ?? node.initialWidth ?? node.data.estimatedWidth));
  }
  const x = right + 72;
  const reserved = separate.flatMap(node => {
    const saved = override?.nodes[node.id];
    if (!saved || node.parentId) return [];
    return [{
      ...saved,
      width: saved.width ?? node.data.estimatedWidth,
      height: saved.height ?? node.data.estimatedHeight,
    }];
  }).sort((a, b) => a.y - b.y);
  let y = 40;
  for (const original of separate) {
    const saved = override?.nodes[original.id];
    if (!original.parentId && !saved) {
      const { estimatedWidth, estimatedHeight } = original.data;
      for (const box of reserved) {
        if (y + estimatedHeight + 32 <= box.y) break;
        if (x + estimatedWidth > box.x && x < box.x + box.width) {
          y = Math.max(y, box.y + box.height + 32);
        }
      }
    }
    const node = original.parentId
      ? { ...original, data: { ...original.data } }
      : positionFlowNode(original, { x, y }, saved);
    node.className = "arction-unconnected";
    if (!original.parentId && !saved) y += original.data.estimatedHeight + 32;
    prepare?.(node);
    result.nodes.push(node);
  }
  return result;
}
