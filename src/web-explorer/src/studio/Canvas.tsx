import { useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Node,
  type NodeProps,
  type XYPosition,
} from '@xyflow/react';
import { Box, Cable, CircuitBoard, Cpu, LayoutGrid, Network, Radio, Zap } from 'lucide-react';
import { computeElkLayout } from '../lib/elkLayout';
import { type Diagram, type Part, type Link, instructions } from './diagram';
import { type View, label, singular } from './model';

const glyphs: Record<string, [typeof Box, string]> = {
  ecus: [Cpu, '#69d3c4'],
  networks: [Network, '#85afff'],
  logical_components: [Box, '#b19bff'],
  ecu_pin: [Cable, '#7ec2f8'],
  fuse: [Zap, '#ffc075'],
  signals: [Radio, '#ffa489'],
  frames: [CircuitBoard, '#83bdff'],
};
function Card({ data, selected }: NodeProps<Node<{ part: Part }>>) {
  const { id, title, kind, value } = data.part;
  const [Icon, color] = glyphs[kind] ?? [Box, '#77c5d5'];
  const ethernet = kind === 'networks' && value.bus_type === 'AUTOMOTIVE_ETHERNET';
  return (
    <div className={'part ' + (selected ? 'picked' : '')} title={id}>
      <Handle type="target" position={Position.Left} />
      <div className="inline" style={{ color }}>
        <Icon size={15} />
        <strong>{ethernet ? 'Ethernet' : (singular[kind] ?? label(kind))}</strong>
        <span className="clip">
          {ethernet
            ? value.vlan_id
              ? 'VLAN ' + value.vlan_id
              : 'Logical'
            : String(value.asil ?? value.bus_type ?? value.role ?? '')}
        </span>
      </div>
      <div className="clip" title={String(title)}>
        {String(ethernet ? value.name || id : title)}
      </div>
      <small className="clip">{id}</small>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
const nodeTypes = { part: Card };

export type Props = {
  diagram: Diagram;
  view: View;
  storage: string;
  selected?: string;
  highlight?: string[];
  readOnly: boolean;
  enter?: (id: string) => void;
  pick: (id: string, part: string) => void;
  link: (a: Part, b: Part) => void;
  edge: (edge: Link) => void;
  create: (kind: string, position: XYPosition) => void;
};
type Positions = Record<string, XYPosition>;
export function localLayout(key: string): Positions {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') ?? {};
  } catch {
    return {};
  }
}
export function storePosition(key: string, id: string, position: XYPosition) {
  localStorage.setItem(key, JSON.stringify({ ...localLayout(key), [id]: position }));
}
function Scene({
  diagram,
  view,
  storage,
  selected,
  readOnly,
  highlight = [],
  enter,
  pick,
  link,
  edge,
  create,
}: Props) {
  const flow = useReactFlow();
  const [positions, setPositions] = useState<Positions>({});
  const [layout, setLayout] = useState(0);
  const items = useMemo(() => new Map(diagram.nodes.map((item) => [item.id, item])), [diagram]);
  useEffect(() => {
    let live = true;
    const saved = localLayout(storage);
    const input = diagram.nodes.map((n) => ({ id: n.id, width: 222, height: 89 }));
    const place = (coordinates: Positions) => {
      if (!live) return;
      setPositions({ ...coordinates, ...saved });
      requestAnimationFrame(() => {
        if (live) void flow.fitView({ padding: 0.15, maxZoom: 1.1 });
      });
    };
    if (input.every((n) => saved[n.id])) place(saved);
    else
      void computeElkLayout(
        storage,
        'functional',
        input,
        diagram.edges,
        JSON.stringify(diagram.edges.map((e) => e.id)),
      ).then((result) => place(result.positions));
    return () => {
      live = false;
    };
  }, [diagram, flow, layout, storage]);
  const nodes = diagram.nodes.map((part, i) => ({
    id: part.id,
    type: 'part',
    measured: { width: 222, height: 89 },
    data: { part },
    selected: selected === part.owner.id,
    style: { opacity: highlight.length && !highlight.includes(part.id) ? 0.26 : 1 },
    position: positions[part.id] ?? { x: (i % 4) * 272, y: Math.floor(i / 4) * 142 },
  }));
  const edges = diagram.edges.map((e) => {
    const membership = view === 'Network' && e.field === 'nodes';
    const dim = highlight.length && !highlight.includes(e.owner.id);
    return {
      id: e.id,
      source: e.source,
      target: e.target,
      label: membership
        ? undefined
        : e.label === 'AUTOMOTIVE_ETHERNET'
          ? 'Ethernet'
          : e.label?.length > 12
            ? e.label.slice(0, 10) + '…'
            : e.label,
      style: {
        stroke: selected === e.owner.id ? '#51e0c3' : '#6386a6',
        strokeWidth: 1.7,
        opacity: dim ? 0.15 : 1,
        strokeDasharray: membership ? '6 4' : undefined,
      },
      labelStyle: { fill: '#c8d8e9', fontSize: 11, opacity: dim ? 0.2 : 1 },
      labelBgStyle: { fill: '#162433', opacity: dim ? 0.2 : 1 },
      markerEnd: membership ? undefined : { type: MarkerType.ArrowClosed, color: '#6386a6' },
    };
  });
  return (
    <div
      className="canvas"
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDrop={(e) => {
        e.preventDefault();
        const kind = e.dataTransfer.getData('application/arction');
        if (!readOnly && kind)
          create(kind, flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        minZoom={0.05}
        maxZoom={2.5}
        nodesConnectable={!readOnly}
        deleteKeyCode={null}
        nodesDraggable
        onNodeDoubleClick={(_, n) => {
          if (n.data.part.kind === 'functions') enter?.(n.id);
        }}
        onPaneClick={() => pick('', '')}
        onNodeClick={(_, n) => pick(n.data.part.owner.id, n.id)}
        onEdgeClick={(_, e) => {
          const entry = diagram.edges.find((a) => a.id === e.id);
          if (entry) edge(entry);
        }}
        onNodesChange={(changes) =>
          setPositions((prev) => {
            const next = { ...prev };
            for (const c of changes)
              if (c.type === 'position' && c.position) next[c.id] = c.position;
            return next;
          })
        }
        onNodeDragStop={(_, n) => storePosition(storage, n.id, n.position)}
        onConnect={(c) => link(items.get(c.source)!, items.get(c.target)!)}
      >
        <Controls showInteractive={false} />
        <Background color="#34475c" gap={20} size={1.1} />
      </ReactFlow>
      {!nodes.length && (
        <div className="empty">
          {readOnly ? 'No objects in this preview' : 'Add an object from the toolbox'}
        </div>
      )}
      <div className="float inline">
        {readOnly ? 'Read-only preview' : instructions[view]}
        <span />
        <button
          onClick={() => {
            localStorage.removeItem(storage);
            setLayout((n) => n + 1);
          }}
        >
          <LayoutGrid size={14} />
          Auto layout
        </button>
      </div>
    </div>
  );
}
export function Canvas(props: Props) {
  return (
    <ReactFlowProvider>
      <Scene {...props} />
    </ReactFlowProvider>
  );
}
