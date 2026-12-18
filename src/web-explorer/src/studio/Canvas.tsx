import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  ConnectionMode,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useUpdateNodeInternals,
  type Connection,
  type Node,
  type NodeProps,
  type XYPosition,
} from '@xyflow/react';
import { Box, Cable, CircuitBoard, Cpu, LayoutGrid, Network, Radio, Zap } from 'lucide-react';
import { computeElkLayout } from '../lib/elkLayout';
import { isSchema14 } from '../lib/schemaVersion';
import { type Diagram, type Part, type Link, instructions } from './diagram';
import { type View, label, singular } from './model';
import { PortConnection, type PortPair, type Wiring } from './PortConnection';
import './portWiring.css';

const glyphs: Record<string, [typeof Box, string]> = {
  ecus: [Cpu, '#69d3c4'],
  networks: [Network, '#85afff'],
  logical_components: [Box, '#b19bff'],
  ecu_pin: [Cable, '#7ec2f8'],
  fuse: [Zap, '#ffc075'],
  signals: [Radio, '#ffa489'],
  frames: [CircuitBoard, '#83bdff'],
};
const cardHeight = (part: Part) => 89 + (part.ports?.length ?? 0) * 27;

// In a single-function scope, place a short pipeline below its owner. An ELK
// layer for the owner would route the fan-out through the component cards.
function pipelineLayout({ nodes, edges }: Diagram): Positions | undefined {
  const functions = nodes.filter((n) => n.kind === 'functions');
  const components = nodes.filter((n) => n.ports);
  if (functions.length !== 1 || !components.length || components.length > 4) return;
  const next = new Map<string, string>();
  const children = new Set<string>();
  for (const edge of edges) {
    if (edge.field !== 'steps') continue;
    if (next.has(edge.source) || children.has(edge.target)) return;
    next.set(edge.source, edge.target);
    children.add(edge.target);
  }
  const order: string[] = [];
  for (const component of components) {
    if (children.has(component.id)) continue;
    let id: string | undefined = component.id;
    while (id) {
      order.push(id);
      id = next.get(id);
    }
  }
  if (order.length !== components.length) return;
  const spacing = 304;
  const positions: Positions = { [functions[0]!.id]: { x: (order.length - 1) * spacing / 2, y: 0 } };
  order.forEach((id, i) => { positions[id] = { x: i * spacing, y: 248 }; });
  return positions;
}

type CardData = { part: Part; pick: Props['pick']; pipeline: boolean };
function Card({ data, selected, isConnectable }: NodeProps<Node<CardData>>) {
  const { id, title, kind, value, ports } = data.part;
  const updateHandles = useUpdateNodeInternals();
  const portIds = ports?.map((port) => port.id).join();
  useEffect(() => {
    if (portIds !== undefined || kind === 'functions') updateHandles(id);
  }, [id, kind, portIds, data.pipeline, updateHandles]);
  const [Icon, color] = glyphs[kind] ?? [Box, '#77c5d5'];
  const ethernet = kind === 'networks' && value.bus_type === 'AUTOMOTIVE_ETHERNET';
  return (
    <div className={'part ' + (selected ? 'picked' : '')} title={id}
      style={{ height: cardHeight(data.part) }}>
      <Handle type="target" position={Position.Left} isConnectable={isConnectable}
        id={ports && 'new-input'} style={ports && { top: 43 }}
        title={ports && 'Connect to a matching or new input'} />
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
      <Handle type="source" position={Position.Right} isConnectable={isConnectable}
        id={ports && 'new-output'} style={ports && { top: 43 }}
        title={ports && 'Connect from a matching or new output'} />
      {data.pipeline && (
        <Handle id="implementation" type={ports ? 'target' : 'source'}
          position={ports ? Position.Top : Position.Bottom}
          isConnectable={false} isConnectableStart={false} isConnectableEnd={false}
          title="Implementation link" />
      )}
      {ports?.map((port, index) => {
        const input = port.kind === 'input';
        const tooltip = port.id + ' · ' + (port.value.interface_ref ?? 'Unbound');
        return (
          <div className={'portRow ' + port.kind} key={port.id}>
            <Handle id={port.id} type={input ? 'target' : 'source'}
              position={input ? Position.Left : Position.Right}
              isConnectable={isConnectable} title={tooltip} style={{ top: 92 + index * 27 }} />
            <button type="button" className="nodrag" title={tooltip} onClick={(event) => {
              event.stopPropagation();
              data.pick(id, port.id);
            }}>
              <b>{input ? 'IN' : 'OUT'}</b>
              <span className="clip">{port.title}</span>
            </button>
          </div>
        );
      })}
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
  wiring?: Wiring;
  pick: (id: string, part: string) => void;
  link: (a: Part, b: Part) => void;
  edge: (edge: Link) => void;
  create: (kind: string, position: XYPosition) => void;
};
type Positions = Record<string, XYPosition>;
export function layoutStorage(root: string | undefined, view: View, variant: string, scope: string) {
  // Keep the original root-level keys so existing desktop layouts survive upgrades.
  return 'layout:' + JSON.stringify([root, view, variant, ...(view === 'Functions' && scope ? [scope] : [])]);
}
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
  wiring,
  pick,
  link,
  edge,
  create,
}: Props) {
  const flow = useReactFlow();
  const [positions, setPositions] = useState<Positions>(() => localLayout(storage));
  const [layout, setLayout] = useState(0);
  const items = useMemo(() => new Map(diagram.nodes.map((item) => [item.id, item])), [diagram]);
  const pipeline = useMemo(
    () => view === 'Functions' ? pipelineLayout(diagram) : undefined, [view, diagram],
  );
  const [pair, setPair] = useState<PortPair>();
  const startedAtInput = useRef(false);
  const editablePorts = (view === 'Functions' || view === 'Interfaces') &&
    !readOnly && wiring && isSchema14(wiring.project.rows[0]?.data.schema_version);
  function onConnect(connection: Connection) {
    if (readOnly) return;
    const source = items.get(connection.source);
    const target = items.get(connection.target);
    if (!source || !target) return;
    const output = source.ports?.find((p) => p.id === connection.sourceHandle) ?? source;
    const input = target.ports?.find((p) => p.id === connection.targetHandle) ?? target;
    if (editablePorts && source.ports && target.ports && wiring) {
      // React Flow normalizes drags that start on a target. Preserve the actual
      // order and directions so the engine can reject reversed connections.
      const reverse = startedAtInput.current;
      const from = reverse ? input : output;
      const to = reverse ? output : input;
      const fromHandle = reverse ? connection.targetHandle : connection.sourceHandle;
      const toHandle = reverse ? connection.sourceHandle : connection.targetHandle;
      wiring.guarded(() => setPair({
        from, to,
        fromDirection: from.kind === 'input' || fromHandle === 'new-input' ? 'in' : 'out',
        toDirection: to.kind === 'output' || toHandle === 'new-output' ? 'out' : 'in',
      }));
      return;
    }
    link(output, input);
  }
  useEffect(() => {
    let live = true;
    const saved = localLayout(storage);
    const input = diagram.nodes.map((n) => ({
      id: n.id, width: 222, height: cardHeight(n),
      ports: n.ports?.map((p) => ({ id: p.id, side: p.kind === 'input' ? 'WEST' as const : 'EAST' as const })),
    }));
    const place = (coordinates: Positions) => {
      if (!live) return;
      setPositions({ ...coordinates, ...localLayout(storage) });
      requestAnimationFrame(() => {
        if (live) void flow.fitView({ padding: pipeline ? 0.08 : 0.15, maxZoom: 1.1 });
      });
    };
    if (pipeline) place(pipeline);
    else if (input.every((n) => saved[n.id])) place(saved);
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
  }, [diagram, flow, layout, storage, pipeline]);
  const nodes = diagram.nodes.map((part, i) => ({
    id: part.id,
    type: 'part',
    measured: { width: 222, height: cardHeight(part) },
    data: { part, pick, pipeline: !!pipeline },
    selected: selected === part.owner.id,
    style: { opacity: highlight.length && !highlight.includes(part.id) ? 0.26 : 1 },
    position: positions[part.id] ?? { x: (i % 4) * 272, y: Math.floor(i / 4) * 142 },
  }));
  const edges = diagram.edges.map((e) => {
    const membership = view === 'Network' && e.field === 'nodes';
    const implementation = pipeline && e.field === 'component_refs';
    const dim = highlight.length && !highlight.includes(e.owner.id);
    return {
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: implementation ? 'implementation' : e.sourcePort,
      targetHandle: implementation ? 'implementation' : e.targetPort,
      ariaLabel: [e.sourcePort ?? e.source, e.label, e.targetPort ?? e.target].join(' · '),
      label: membership
        ? undefined
        : e.label === 'AUTOMOTIVE_ETHERNET'
          ? 'Ethernet'
          : e.label?.length > 12
            ? e.label.slice(0, 10) + '…'
            : e.label,
      style: {
        stroke: selected === e.owner.id ? '#51e0c3' : e.field === 'steps' ? '#7ec2f8' : '#6386a6',
        strokeWidth: 1.7,
        opacity: dim ? 0.15 : 1,
        strokeDasharray: membership || e.field === 'parent_ref' ? '6 4' : undefined,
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
        zoomOnDoubleClick={view !== 'Functions'}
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
        connectionMode={editablePorts ? ConnectionMode.Loose : ConnectionMode.Strict}
        onConnectStart={(_, start) => { startedAtInput.current = start.handleType === 'target'; }}
        onClickConnectStart={(_, start) => { startedAtInput.current = start.handleType === 'target'; }}
        onConnect={onConnect}
      >
        <Controls showInteractive={false} />
        <Background color="#34475c" gap={20} size={1.1} />
      </ReactFlow>
      {pair && wiring && editablePorts && (
        <PortConnection pair={pair} wiring={wiring} selected={selected}
          cancel={() => setPair(undefined)} />
      )}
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
    <ReactFlowProvider key={props.storage}>
      <Scene {...props} />
    </ReactFlowProvider>
  );
}
