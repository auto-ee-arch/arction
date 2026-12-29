import { useMemo, useState } from "react";
import { statusBadgeClass } from "./format";
import type { IndexedEntity, SearchableEntityKind } from "./search";

type ArchitectureLayer = IndexedEntity["layer"];

interface LayerSpec {
  id: ArchitectureLayer;
  label: string;
  kinds: Array<{ kind: SearchableEntityKind; label: string }>;
}

const LAYER_SPECS: LayerSpec[] = [
  {
    id: "logical",
    label: "Logical",
    kinds: [
      { kind: "LogicalFunction", label: "LogicalFunctions" },
      { kind: "Interface", label: "Interfaces" },
    ],
  },
  {
    id: "communication",
    label: "Communication",
    kinds: [
      { kind: "PDU", label: "PDUs" },
      { kind: "Frame", label: "Frames" },
      { kind: "ScheduleTable", label: "ScheduleTables" },
      { kind: "SocketConnection", label: "SocketConnections" },
      { kind: "ServiceBinding", label: "ServiceBindings" },
    ],
  },
  {
    id: "physical",
    label: "Physical",
    kinds: [
      { kind: "Node", label: "Nodes" },
      { kind: "Network", label: "Networks" },
      { kind: "Link", label: "Links" },
      { kind: "PowerRail", label: "PowerRails" },
      { kind: "PowerChannel", label: "PowerChannels" },
    ],
  },
  {
    id: "allocation",
    label: "Allocation",
    kinds: [
      { kind: "FunctionAllocation", label: "FunctionAllocations" },
      { kind: "InterfaceRoute", label: "InterfaceRoutes" },
      { kind: "DiagnosticRoute", label: "DiagnosticRoutes" },
    ],
  },
  {
    id: "governance",
    label: "Governance",
    kinds: [
      { kind: "Team", label: "Teams" },
      { kind: "Domain", label: "Domains" },
    ],
  },
];

export interface ElementExplorerProps {
  entities: IndexedEntity[];
  totalCount: number;
  hasActiveFilter: boolean;
  selectedEntityId: string | null;
  onSelectEntity: (entityId: string | null) => void;
}

interface TreeKindGroup {
  key: string;
  kind: SearchableEntityKind;
  label: string;
  items: IndexedEntity[];
  nestedByParent: Map<string, IndexedEntity[]>;
  orphans: IndexedEntity[];
  count: number;
}

interface TreeLayerGroup {
  id: ArchitectureLayer;
  label: string;
  groups: TreeKindGroup[];
  count: number;
}

function groupChildrenByParent(
  parentIds: Set<string>,
  children: IndexedEntity[],
  target = new Map<string, IndexedEntity[]>(),
): { nestedByParent: Map<string, IndexedEntity[]>; orphans: IndexedEntity[] } {
  const orphans: IndexedEntity[] = [];
  for (const child of children) {
    if (child.parentId && parentIds.has(child.parentId)) {
      const list = target.get(child.parentId) ?? [];
      list.push(child);
      target.set(child.parentId, list);
    } else {
      orphans.push(child);
    }
  }
  return { nestedByParent: target, orphans };
}

function buildHierarchy(entities: IndexedEntity[]): TreeLayerGroup[] {
  const byKind = new Map<SearchableEntityKind, IndexedEntity[]>();
  for (const item of entities) {
    const list = byKind.get(item.kind) ?? [];
    list.push(item);
    byKind.set(item.kind, list);
  }

  const allNodes = byKind.get("Node") ?? [];
  const partitions = byKind.get("ComputePartition") ?? [];
  const visibleNodeIds = new Set(allNodes.map((n) => n.id));
  const nestedByNode = new Map<string, IndexedEntity[]>();
  const topLevelNodes: IndexedEntity[] = [];

  for (const nodeItem of allNodes) {
    if (nodeItem.parentId && visibleNodeIds.has(nodeItem.parentId)) {
      const list = nestedByNode.get(nodeItem.parentId) ?? [];
      list.push(nodeItem);
      nestedByNode.set(nodeItem.parentId, list);
    } else {
      topLevelNodes.push(nodeItem);
    }
  }

  const { orphans: partitionOrphans } = groupChildrenByParent(
    visibleNodeIds,
    partitions,
    nestedByNode,
  );

  const layers: TreeLayerGroup[] = [];

  for (const layerSpec of LAYER_SPECS) {
    const groups: TreeKindGroup[] = [];
    let layerCount = 0;

    for (const kindSpec of layerSpec.kinds) {
      const items = byKind.get(kindSpec.kind) ?? [];
      if (kindSpec.kind === "Node") {
        let nestedCount = 0;
        for (const nodeItem of topLevelNodes) {
          nestedCount += (nestedByNode.get(nodeItem.id) ?? []).length;
        }
        const total = topLevelNodes.length + nestedCount + partitionOrphans.length;
        if (total === 0) {
          continue;
        }
        groups.push({
          key: `${layerSpec.id}:${kindSpec.kind}`,
          kind: kindSpec.kind,
          label: kindSpec.label,
          items: topLevelNodes,
          nestedByParent: nestedByNode,
          orphans: partitionOrphans,
          count: total,
        });
        layerCount += total;
      } else {
        const children = kindSpec.kind === "Interface" ? byKind.get("DataElement") ?? [] : [];
        const count = items.length + children.length;
        if (!count) continue;
        const parentIds = new Set(items.map((item) => item.id));
        const { nestedByParent, orphans } = groupChildrenByParent(parentIds, children);
        groups.push({
          key: `${layerSpec.id}:${kindSpec.kind}`,
          kind: kindSpec.kind,
          label: kindSpec.label,
          items,
          nestedByParent,
          orphans,
          count,
        });
        layerCount += count;
      }
    }

    if (layerCount > 0) {
      layers.push({
        id: layerSpec.id,
        label: layerSpec.label,
        groups,
        count: layerCount,
      });
    }
  }

  return layers;
}

export function ElementExplorer({
  entities,
  totalCount,
  hasActiveFilter,
  selectedEntityId,
  onSelectEntity,
}: ElementExplorerProps) {
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());

  const tree = useMemo(() => buildHierarchy(entities), [entities]);

  const allCollapsibleKeys = useMemo(() => {
    const keys: string[] = [];
    for (const layer of tree) {
      keys.push(`layer:${layer.id}`);
      for (const group of layer.groups) {
        keys.push(`kind:${group.key}`);
      }
    }
    return keys;
  }, [tree]);

  const isCollapsed = (key: string): boolean => {
    if (hasActiveFilter) {
      return false;
    }
    return collapsedKeys.has(key);
  };

  const toggleKey = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const allCollapsed =
    !hasActiveFilter &&
    allCollapsibleKeys.length > 0 &&
    allCollapsibleKeys.every((k) => collapsedKeys.has(k));

  const renderEntityRow = (item: IndexedEntity, nested = false) => {
    const isSelected = selectedEntityId === item.id;
    return (
      <li
        key={`${item.kind}-${item.id}`}
        className={`arction-result-item${
          nested ? " arction-result-item--nested" : ""
        }${isSelected ? " arction-result-item--selected" : ""}`}
        data-entity-id={item.id}
        data-entity-kind={item.kind}
      >
        <button
          type="button"
          className="arction-result-item__btn"
          aria-pressed={isSelected}
          onClick={() => onSelectEntity(isSelected ? null : item.id)}
        >
          <div className="arction-result-item__head">
            <span className="arction-result-item__name" title={item.name}>
              {item.name}
            </span>
            {item.status && (
              <span className={statusBadgeClass(item.status)}>{item.status}</span>
            )}
          </div>
          <div className="arction-result-item__meta">
            <span className="arction-mono">{item.id}</span>
            {nested && <span>{item.kind}</span>}
            {item.domain && <span>{item.domain}</span>}
            {item.owner && <span>{item.owner}</span>}
          </div>
        </button>
      </li>
    );
  };

  return (
    <aside className="arction-sidebar" aria-label="Architecture Explorer">
      <div className="arction-sidebar__header">
        <h2>
          Elements ({entities.length} / {totalCount})
        </h2>
        {!hasActiveFilter && tree.length > 0 && (
          <button
            type="button"
            className="arction-tree-toggle-all"
            onClick={() =>
              setCollapsedKeys(allCollapsed ? new Set() : new Set(allCollapsibleKeys))
            }
          >
            {allCollapsed ? "Expand All" : "Collapse All"}
          </button>
        )}
      </div>

      <div className="arction-tree" data-testid="search-results">
        {tree.length === 0 ? (
          <p className="arction-muted arction-tree__empty">
            No matching architecture elements.
          </p>
        ) : (
          tree.map((layer) => {
            const layerKey = `layer:${layer.id}`;
            const layerCollapsed = isCollapsed(layerKey);
            return (
              <section
                key={layer.id}
                className="arction-tree__layer"
                data-explorer-layer={layer.id}
              >
                <button
                  type="button"
                  className="arction-tree__layer-btn"
                  aria-expanded={!layerCollapsed}
                  onClick={() => toggleKey(layerKey)}
                >
                  <span className="arction-tree__chevron" aria-hidden="true">
                    {layerCollapsed ? "▸" : "▾"}
                  </span>
                  <span className="arction-tree__layer-label">{layer.label}</span>
                  <span className="arction-tree__count">{layer.count}</span>
                </button>

                {!layerCollapsed && (
                  <div className="arction-tree__groups">
                    {layer.groups.map((group) => {
                      const groupKey = `kind:${group.key}`;
                      const groupCollapsed = isCollapsed(groupKey);
                      return (
                        <div
                          key={group.key}
                          className="arction-tree__group"
                          data-explorer-kind={group.kind}
                        >
                          <button
                            type="button"
                            className="arction-tree__group-btn"
                            aria-expanded={!groupCollapsed}
                            onClick={() => toggleKey(groupKey)}
                          >
                            <span className="arction-tree__chevron" aria-hidden="true">
                              {groupCollapsed ? "▸" : "▾"}
                            </span>
                            <span className="arction-tree__group-label">
                              {group.label}
                            </span>
                            <span className="arction-tree__count">{group.count}</span>
                          </button>

                          {!groupCollapsed && (
                            <ul className="arction-results-list arction-tree__items">
                              {group.items.map((item) => {
                                const nestedChildren =
                                  group.nestedByParent.get(item.id) ?? [];
                                if (nestedChildren.length === 0) {
                                  return renderEntityRow(item, false);
                                }
                                return (
                                  <li
                                    key={`${item.kind}-${item.id}`}
                                    className="arction-tree__node-branch"
                                  >
                                    <div
                                      className={`arction-result-item${
                                        selectedEntityId === item.id
                                          ? " arction-result-item--selected"
                                          : ""
                                      }`}
                                      data-entity-id={item.id}
                                      data-entity-kind={item.kind}
                                    >
                                      <button
                                        type="button"
                                        className="arction-result-item__btn"
                                        aria-pressed={selectedEntityId === item.id}
                                        onClick={() =>
                                          onSelectEntity(
                                            selectedEntityId === item.id ? null : item.id,
                                          )
                                        }
                                      >
                                        <div className="arction-result-item__head">
                                          <span
                                            className="arction-result-item__name"
                                            title={item.name}
                                          >
                                            {item.name}
                                          </span>
                                          {item.status && (
                                            <span className={statusBadgeClass(item.status)}>
                                              {item.status}
                                            </span>
                                          )}
                                        </div>
                                        <div className="arction-result-item__meta">
                                          <span className="arction-mono">{item.id}</span>
                                          {item.domain && <span>{item.domain}</span>}
                                          {item.owner && <span>{item.owner}</span>}
                                        </div>
                                      </button>
                                    </div>
                                    <ul
                                      className="arction-results-list arction-tree__children"
                                      aria-label={`${item.name} nested elements`}
                                    >
                                      {nestedChildren.map((child) =>
                                        renderEntityRow(child, true),
                                      )}
                                    </ul>
                                  </li>
                                );
                              })}
                              {group.orphans.map((part) =>
                                renderEntityRow(part, true),
                              )}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>
    </aside>
  );
}
