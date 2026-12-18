import { useEffect, useMemo, useState, useRef, type CSSProperties } from 'react';
import {
  Background,
  ConnectionMode,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useUpdateNodeInternals,
  useViewport,
  ViewportPortal,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { AlertCircle, Cpu, LayoutGrid, Lock, Network, RotateCcw, Unlock } from 'lucide-react';
import { localLayout, storePosition, type Props } from './Canvas';
import type { Link, Part } from './diagram';
import { type Device, physicalLayout, portSide, portY, tapX } from './physicalLayout';
import {
  insert,
  lockPoints,
  readRoutes,
  rounded,
  type Routes,
  type Wire,
  type Point,
} from './physicalRouting';
import './physical.css';

type Options = Props & {
  showPorts: boolean;
  showSpeed: boolean;
  showIds: boolean;
  highlight: string[];
  errors: string[];
};
type CardData = Pick<Options, 'showPorts' | 'showSpeed' | 'showIds'> & {
  device: Device;
  left: boolean[];
  dim: boolean;
  error: boolean;
};

const color = (protocol?: string) => {
  switch (protocol) {
    case 'LIN':
      return '#efbc74';
    case 'CAN':
      return '#ba9bff';
    case 'CAN_FD':
      return '#83b9ff';
    default:
      return '#5edacc';
  }
};
const protocolName = (s?: string) => String(s ?? 'Bus').replaceAll('_', ' ');
const list = (v: unknown) => (Array.isArray(v) ? v.join(', ') : '');
const portHandle = (i: number) => 'ethernet-' + i;
function cardPart(n: Device, handle: string | null) {
  const port = n.ports.find((_, i) => portHandle(i) === handle);
  return port ? { ...n.part, kind: 'ethernet_port', value: port } : n.part;
}

function DeviceCard({ data, selected }: NodeProps<Node<CardData>>) {
  const { device: n, left, showPorts, showSpeed, showIds, error, dim } = data;
  const { id, title, value: v } = n.part;
  const bus = n.part.kind === 'networks';
  const refresh = useUpdateNodeInternals();
  const sides = left.join();
  useEffect(() => refresh(id), [refresh, id, n.height, n.width, sides]);
  const style = {
    '--accent': color(v.bus_type),
    width: n.width,
    height: n.height,
  } as CSSProperties;
  const fullName = String(title);
  const compact = fullName.replace(
    /^(Zone|Domain) controller (\d+) (CAN(?: FD)?|LIN) (\d+)( peripheral)?$/,
    '$1 $2 · $3 $4',
  );
  const speed = [v.bitrate_kbps, v.data_bitrate_kbps].filter(Boolean).join(' / ');
  const classes = [
    'part',
    'physical-card',
    bus && 'bus',
    selected && 'picked',
    error && 'error',
    dim && 'dim',
  ];
  return (
    <div title={id} style={style} className={classes.filter(Boolean).join(' ')}>
      <Handle type="target" position={Position.Left} style={{ top: bus ? '50%' : 25 }} />
      {!bus && (
        <Handle type="source" position={Position.Right} style={{ top: 25 }} title="Connect ECU" />
      )}
      <div className="physical-heading">
        {bus ? <Network size={13} /> : <Cpu size={13} />}
        <b className="clip">{protocolName(bus ? v.bus_type : (v.ecu_type ?? 'ECU'))}</b>
        {bus && showSpeed && speed && <span className="clip">{speed} kb/s</span>}
        {error && <AlertCircle size={15} aria-label="Design error" />}
      </div>
      <strong className="clip" title={fullName}>
        {compact}
      </strong>
      {showIds && <small className="clip">{id}</small>}
      {n.switches.map((sw, i) => (
        <div
          key={i}
          className="physical-switch"
          title={'Embedded switch · ' + list(sw.ports) + ' · VLAN ' + (list(sw.vlan_ids) || 'all')}
        >
          <Network size={12} />
          <span className="clip">Switch · {String(sw.name ?? '')}</span>
          <b>{Array.isArray(sw.ports) ? sw.ports.length : 0} ports</b>
        </div>
      ))}
      {n.ports.map((p, i) => {
        const name = String(p.name || 'Port ' + (i + 1));
        const vlans = list(p.vlan_ids);
        const sw = n.switches.find((s) => Array.isArray(s.ports) && s.ports.includes(p.name));
        const hint = [
          name,
          p.phy,
          sw?.name,
          'VLAN ' + (vlans || 'all'),
          p.connector_id,
          list(p.pins),
        ]
          .filter(Boolean)
          .join(' · ');
        const y = portY(n, i);
        return (
          <div key={i}>
            <Handle
              id={portHandle(i)}
              className="ethernet-socket"
              title={hint}
              type="target"
              position={left[i] ? Position.Left : Position.Right}
              style={{ top: y }}
            />
            {showPorts && (
              <div
                className={'physical-port' + (left[i] ? '' : ' right')}
                style={{ top: y - 12 }}
                title={hint}
              >
                <span className="clip">{name}</span>
                {showSpeed && <small>{String(p.phy ?? '')}</small>}
                {vlans && <small className="clip">V{vlans}</small>}
              </div>
            )}
          </div>
        );
      })}
      {n.controllers.map((c, i) => (
        <div
          key={c.id}
          className="physical-controller"
          style={{
            left: tapX(n, i),
            color: color(c.protocol),
            width: n.width / n.controllers.length,
          }}
          title={String(c.sourcePort || protocolName(c.protocol))}
        >
          {showPorts && (
            <span className="clip">{String(c.sourcePort || protocolName(c.protocol))}</span>
          )}
          <i />
        </div>
      ))}
    </div>
  );
}

const nodeTypes = { device: DeviceCard };
const blank: Wire = { points: [], locked: false };

function Scene({
  diagram,
  storage,
  selected,
  pick,
  edge,
  link,
  create,
  readOnly,
  showPorts,
  showSpeed,
  showIds,
  errors,
  highlight,
}: Options) {
  const flow = useReactFlow();
  const { zoom } = useViewport();
  const waypointRadius = Math.max(6, Math.min(36, 6 / Math.max(zoom, 0.1)));
  const canvas = useRef<HTMLDivElement>(null);
  const key = 'physical-routes:' + storage;
  const [routes, setRoutes] = useState<Routes>(() => readRoutes(key));
  const [active, setActive] = useState('');
  const [drag, setDrag] = useState<Record<string, Point>>({});
  const [reset, setReset] = useState(0);
  const positions = useMemo(() => localLayout(storage), [diagram, storage, reset]);
  const { nodes, byId, trunks, cables } = useMemo(
    () => physicalLayout(diagram, { ...positions, ...drag }, routes, showPorts, showIds, showSpeed),
    [diagram, positions, drag, routes, showPorts, showIds, showSpeed],
  );
  const subject = cables.find(
    (c) => c.link.owner.id === selected && (c.link.id === active || c.link.id === selected),
  );
  const routeId = subject?.link.id ?? active;
  const wire = routes[routeId] ?? blank;
  const highlighted = new Set(highlight);
  const dimmed = (id: string) => highlighted.size > 0 && !highlighted.has(id);
  const fitKey = JSON.stringify([
    nodes.map((n) => [n.part.id, n.width, n.height]),
    diagram.edges.map((e) => e.id),
    reset,
  ]);
  useEffect(() => {
    if (active && !subject) setActive('');
  }, [active, subject]);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      // Newly added devices may not yet be measured by React Flow. Fit the
      // complete computed layout instead of only the previously mounted nodes.
      if (!canvas.current || !nodes.length) return;
      const { clientWidth, clientHeight } = canvas.current;
      let left = Math.min(...nodes.map((n) => n.x), ...trunks.map((t) => t.start.x));
      let right = Math.max(...nodes.map((n) => n.x + n.width), ...trunks.map((t) => t.end.x));
      let top = Math.min(...nodes.map((n) => n.y), ...trunks.map((t) => t.start.y));
      let bottom = Math.max(...nodes.map((n) => n.y + n.height), ...trunks.map((t) => t.start.y));
      for (const cable of cables) {
        for (const point of cable.points) {
          left = Math.min(left, point.x);
          right = Math.max(right, point.x);
          top = Math.min(top, point.y);
          bottom = Math.max(bottom, point.y);
        }
      }
      const zoom = Math.max(
        0.05,
        Math.min(1.15, (clientWidth - 80) / (right - left), (clientHeight - 110) / (bottom - top)),
      );
      void flow.setViewport({
        x: (clientWidth - (left + right) * zoom) / 2,
        y: (clientHeight - 36 - (top + bottom) * zoom) / 2,
        zoom,
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [flow, fitKey]);

  function update(id: string, value: Wire, save = true) {
    const next = { ...routes, [id]: value };
    if (!value.points.length && !value.locked) delete next[id];
    setRoutes(next);
    if (save) localStorage.setItem(key, JSON.stringify(next));
  }
  function focus(e: Link) {
    setActive(e.id);
    edge(e);
  }
  function choose(part: Part) {
    setActive('');
    pick(part.owner.id, part.id);
  }
  const pointer = (e: { clientX: number; clientY: number }) =>
    flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
  const sceneNodes: Node<CardData>[] = nodes.map((n) => {
    const id = n.part.id;
    const left = n.ports.map((p) => {
      const cable = diagram.edges.find(
        (e) =>
          e.protocol === 'AUTOMOTIVE_ETHERNET' &&
          ((id === e.source && p.name === e.sourcePort) ||
            (id === e.target && p.name === e.targetPort)),
      );
      const peer = cable && byId.get(cable.source === id ? cable.target : cable.source);
      return portSide(n, peer) < 0;
    });
    return {
      id,
      type: 'device',
      position: { x: n.x, y: n.y },
      width: n.width,
      height: n.height,
      selected: selected === id,
      zIndex: 2,
      data: {
        device: n,
        left,
        dim: dimmed(id),
        error: errors.includes(id),
        showPorts,
        showIds,
        showSpeed,
      },
    };
  });

  return (
    <div
      ref={canvas}
      className="canvas physical"
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDrop={(e) => {
        e.preventDefault();
        const kind = e.dataTransfer.getData('application/arction');
        if (kind && !readOnly) create(kind, pointer(e));
      }}
    >
      <ReactFlow
        nodes={sceneNodes}
        nodeTypes={nodeTypes}
        minZoom={0.05}
        maxZoom={3}
        connectionMode={ConnectionMode.Loose}
        deleteKeyCode={null}
        nodesConnectable={!readOnly}
        zoomOnDoubleClick={false}
        onNodeClick={(_, n) => choose(n.data.device.part)}
        onPaneClick={() => {
          setActive('');
          pick('', '');
        }}
        onNodesChange={(changes) => {
          for (const c of changes)
            if (c.type === 'position' && c.position)
              setDrag((prev) => ({ ...prev, [c.id]: c.position! }));
        }}
        onNodeDragStop={(_, n) => storePosition(storage, n.id, n.position)}
        onConnect={(c) => {
          const a = cardPart(byId.get(c.source)!, c.sourceHandle);
          const b = cardPart(byId.get(c.target)!, c.targetHandle);
          if (a.kind === 'networks') link(b, a);
          else link(a, b);
        }}
      >
        <ViewportPortal>
          <svg width="1" height="1" className="physical-cables">
            {trunks.map(({ part, start, end, stem }) => (
              <g
                key={part.id}
                className={'nopan trunk' + (dimmed(part.id) ? ' dim' : '')}
                onClick={() => choose(part)}
                stroke={errors.includes(part.id) ? '#ff8981' : color(part.value.bus_type)}
              >
                <title>{String(part.title)}</title>
                <line
                  x1={start.x}
                  y1={start.y}
                  x2={end.x}
                  y2={end.y}
                  strokeWidth={selected === part.id ? 6 : 4}
                />
                {stem.length > 0 && <path d={rounded(stem)} strokeWidth={4} />}
                {[start, end].map((p) => (
                  <line key={p.x} x1={p.x} x2={p.x} y1={p.y - 6} y2={p.y + 6} strokeWidth={3} />
                ))}
              </g>
            ))}
            {cables.map(({ link: e, points, label, tap, waypoints }) => {
              const d = rounded(points);
              const activeWire = subject?.link.id === e.id;
              const tint = errors.includes(e.owner.id) ? '#ff8981' : color(e.protocol);
              const end = points.at(-1)!;
              const dim = dimmed(e.owner.id) && dimmed(e.id);
              return (
                <g key={e.id} className={'nopan cable' + (dim ? ' dim' : '')}>
                  <path d={d} stroke="#0b141f" strokeWidth={7} />
                  <path
                    d={d}
                    stroke={tint}
                    strokeWidth={activeWire || (!dim && highlight.length) ? 3.8 : 2.2}
                  />
                  {tap && <circle cx={end.x} cy={end.y} r={5} fill={tint} />}
                  {label && (
                    <g>
                      <rect {...label} rx={5} fill="#142833" stroke="#2b4854" />
                      <text
                        x={label.x + label.width / 2}
                        y={label.y + 14}
                        textAnchor="middle"
                        fill={tint}
                      >
                        {e.label}
                      </text>
                    </g>
                  )}
                  <path
                    d={d}
                    className="wire-hit"
                    stroke="transparent"
                    strokeWidth={14}
                    role="button"
                    tabIndex={0}
                    aria-label={'Select wire ' + e.source + ' to ' + e.target}
                    onClick={() => focus(e)}
                    onKeyDown={(evt) => {
                      if (evt.key === 'Enter' || evt.key === ' ') focus(e);
                    }}
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      focus(e);
                      const previous = routes[e.id] ?? blank;
                      if (!previous.locked)
                        update(e.id, {
                          locked: false,
                          points: insert(points, waypoints, pointer(event)),
                        });
                    }}
                  >
                    <title>
                      {[e.sourcePort ?? e.source, e.label, e.targetPort ?? e.target].join(' · ')}
                    </title>
                  </path>
                </g>
              );
            })}
            {subject &&
              subject.waypoints.map((point, index) => {
                function move(event: React.PointerEvent<SVGCircleElement>, save: boolean) {
                  if (wire.locked || !event.currentTarget.hasPointerCapture(event.pointerId))
                    return;
                  const p = pointer(event);
                  update(
                    routeId,
                    { ...wire, points: wire.points.map((v, i) => (i === index ? p : v)) },
                    save,
                  );
                }
                return (
                  <circle
                    key={index}
                    cx={point.x}
                    cy={point.y}
                    r={waypointRadius}
                    style={{ strokeWidth: Math.max(2, Math.min(12, 2 / Math.max(zoom, 0.1))) }}
                    className={'waypoint nopan' + (wire.locked ? ' locked' : '')}
                    onPointerDown={(evt) => evt.currentTarget.setPointerCapture(evt.pointerId)}
                    onPointerMove={(evt) => move(evt, false)}
                    onPointerUp={(evt) => move(evt, true)}
                    onDoubleClick={(evt) => {
                      evt.stopPropagation();
                      if (!wire.locked)
                        update(routeId, {
                          ...wire,
                          points: wire.points.filter((_, i) => i !== index),
                        });
                    }}
                  >
                    <title>
                      {wire.locked ? 'Locked' : 'Drag to move · Double-click to remove'}
                    </title>
                  </circle>
                );
              })}
          </svg>
        </ViewportPortal>
        <Background gap={24} size={1} color="#354659" />
        <Controls showInteractive={false} />
      </ReactFlow>
      {!nodes.length && (
        <div className="empty">
          {readOnly ? 'No devices in this preview' : 'Add an ECU or bus to start'}
        </div>
      )}
      <div className="float inline">
        {subject ? (
          <>
            {!wire.locked && (
              <span>
                {wire.points.length
                  ? 'Drag a point or double-click to remove'
                  : 'Double-click wire to add a waypoint'}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                const points =
                  wire.points.length || wire.locked ? wire.points : lockPoints(subject.points);
                update(routeId, { locked: !wire.locked, points });
              }}
            >
              {wire.locked ? <Unlock size={13} /> : <Lock size={13} />}
              {wire.locked ? 'Unlock route' : 'Lock route'}
            </button>
            <button
              type="button"
              disabled={wire.locked || !wire.points.length}
              onClick={() => update(routeId, blank)}
            >
              <RotateCcw size={13} />
              Reset route
            </button>
          </>
        ) : (
          <span>
            {readOnly
              ? 'Read-only preview'
              : 'Drag sockets to connect · Double-click a wire to add a waypoint'}
          </span>
        )}
        <button
          type="button"
          title="Arrange devices and reset unlocked routes"
          onClick={() => {
            const keep = Object.fromEntries(
              Object.entries(routes).filter(([, value]) => value.locked),
            );
            localStorage.removeItem(storage);
            localStorage.setItem(key, JSON.stringify(keep));
            setRoutes(keep);
            setDrag({});
            setReset((x) => x + 1);
          }}
        >
          <LayoutGrid size={14} />
          Auto layout
        </button>
      </div>
    </div>
  );
}

export function PhysicalCanvas(props: Options) {
  return (
    <ReactFlowProvider key={props.storage}>
      <Scene {...props} />
    </ReactFlowProvider>
  );
}
