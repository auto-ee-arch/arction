import { ethernetTopology, parseRedundantPaths, planRoute } from "./routePlanner";
import { useMemo, useState } from "react";
import type { PagesModelBundle } from "@arction/ui";
import { FieldHeader, parseList } from "./authoringFields";

export interface RoutePathBuilderProps {
  model: PagesModelBundle;
  draft: Record<string, string>;
  onTarget: (id: string) => void;
  label?: string;
  yamlKey?: string;
  value: string;
  busy?: boolean;
  required?: boolean;
  onChange: (nextValue: string) => void;
}

interface OrderedHopsEditorProps {
  model: PagesModelBundle;
  hops: string[];
  candidates: Set<string>;
  blocked: boolean;
  onEmit: (nextHops: string[]) => void;
}

function OrderedHopsEditor({
  model,
  hops,
  candidates,
  blocked,
  onEmit,
}: OrderedHopsEditorProps) {
  const [selectedHop, setSelectedHop] = useState("");

  const linksById = useMemo(
    () => new Map(model.model.links.map((l) => [l.id, l])),
    [model.model.links],
  );
  const networksById = useMemo(
    () => new Map(model.model.networks.map((n) => [n.id, n])),
    [model.model.networks],
  );

  const handleAddHop = () => {
    const trimmed = selectedHop.trim();
    if (!candidates.has(trimmed)) return;
    onEmit([...hops, trimmed]);
    setSelectedHop("");
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= hops.length) return;
    const next = [...hops];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    onEmit(next);
  };

  const handleRemove = (index: number) => {
    onEmit(hops.filter((_, i) => i !== index));
  };

  return (
    <>
      {hops.length === 0 ? (
        <div className="arction-muted arction-route-builder__empty">
          No hops selected. Add Links and/or Networks in traversal order below.
        </div>
      ) : (
        <ol
          className="arction-route-builder__list"
          aria-label="Ordered route hops"
        >
          {hops.map((hopId, idx) => {
            const link = linksById.get(hopId);
            const network = networksById.get(hopId);
            const badge = link
              ? "Link"
              : network
                ? "Network"
                : "custom / missing";
            const itemLabel = link
              ? `${link.name} (${link.id})`
              : network
                ? `${network.name} (${network.id})`
                : hopId;
            return (
              <li
                key={`${hopId}-${idx}`}
                className={`arction-route-builder__item${!link && !network ? " arction-route-builder__item--missing" : ""}`}
              >
                <span className="arction-route-builder__num">{idx + 1}.</span>
                <span
                  className="arction-route-builder__label arction-mono"
                  title={itemLabel}
                >
                  {itemLabel}
                </span>
                <span className="arction-route-builder__badge">{badge}</span>
                <div className="arction-route-builder__actions">
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    aria-label={`Move hop ${idx + 1} up`}
                    disabled={blocked || idx === 0}
                    onClick={() => handleMove(idx, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    aria-label={`Move hop ${idx + 1} down`}
                    disabled={blocked || idx === hops.length - 1}
                    onClick={() => handleMove(idx, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    aria-label={`Remove hop ${idx + 1}`}
                    disabled={blocked}
                    onClick={() => handleRemove(idx)}
                  >
                    ×
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className="arction-route-builder__add">
        <select
          aria-label="Add path hop"
          className="arction-desktop-select"
          disabled={blocked || !candidates.size}
          value={candidates.has(selectedHop) ? selectedHop : ""}
          onChange={(e) => setSelectedHop(e.target.value)}
        >
          <option value="">Select Link or Network…</option>
          {model.model.links.length > 0 && (
            <optgroup label="Links">
              {model.model.links
                .filter((l) => candidates.has(l.id))
                .map((link) => {
                  const endpoint = link.to_node
                    ? `${link.from_node} → ${link.to_node}`
                    : link.network
                      ? `${link.from_node} → ${link.network}`
                      : link.from_node;
                  return (
                    <option key={link.id} value={link.id}>
                      {link.name} ({link.id}) [{endpoint}]
                    </option>
                  );
                })}
            </optgroup>
          )}
          {model.model.networks.length > 0 && (
            <optgroup label="Networks">
              {model.model.networks
                .filter((n) => candidates.has(n.id))
                .map((net) => (
                  <option key={net.id} value={net.id}>
                    {net.name} ({net.id})
                  </option>
                ))}
            </optgroup>
          )}
        </select>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          disabled={blocked || !candidates.has(selectedHop)}
          onClick={handleAddHop}
        >
          + Add Hop
        </button>
      </div>
    </>
  );
}

export function RoutePathBuilder({
  model,
  draft,
  onTarget,
  label = "Route Path (ordered Networks / Links)",
  yamlKey = "path",
  value,
  busy = false,
  required = true,
  onChange,
}: RoutePathBuilderProps) {
  const plan = planRoute(model.model, draft, parseRedundantPaths(draft.redundant_paths));
  const blocked = busy || plan.group !== "cross" || plan.duplicate;
  const hops = useMemo(() => parseList(value), [value]);
  const emit = (nextHops: string[]) => onChange(nextHops.join(", "));

  return (
    <div className="arction-route-builder" data-yaml-key={yamlKey}>
      <FieldHeader label={label} yamlKey={yamlKey} required={required} />

      <p>Producer · {plan.producer.label}</p>
      {plan.consumers.map((c, i) => (
        <p key={i}>Consumer · {c.label}</p>
      ))}
      {plan.group === "local" ? (
        <p>Intra-node communication has zero external hops and needs no InterfaceRoute.</p>
      ) : plan.group === "unallocated" ? (
        <p>Allocate producer and consumers before routing.</p>
      ) : (
        <>
          {plan.targets.length > 1 && (
            <label>
              Target consumer Node
              <select
                value={plan.target}
                onChange={(e) => onTarget(e.target.value)}
                disabled={busy}
              >
                {plan.targets.map((t) => (
                  <option key={t} value={t} disabled={plan.covered.has(t)}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          )}
          {plan.paths.length > 1 && (
            <label>
              Equal shortest paths
              <select
                value={plan.paths.findIndex((p) => p.join(", ") === hops.join(", "))}
                disabled={busy}
                onChange={(e) => emit(plan.paths[Number(e.target.value)])}
              >
                <option value="-1" disabled>
                  Custom path
                </option>
                {plan.paths.map((path, i) => (
                  <option key={i} value={i}>
                    {path.join(" → ")}
                  </option>
                ))}
              </select>
            </label>
          )}
          {plan.allConsumers && plan.targets.length > 1 && (
            <p>This bus route covers all remote consumers.</p>
          )}
          {plan.duplicate ? (
            <p role="alert">This consumer is already routed. Edit its existing route.</p>
          ) : plan.vlanBlocked ? (
            <p role="alert">
              No VLAN-compatible path to {plan.target} with the current hops. Check port tags and
              allowed VLANs.
            </p>
          ) : (
            !plan.valid && (
              <p role="alert">
                {plan.paths.length ? "Path must reach" : "No reachable path to"} {plan.target}.
              </p>
            )
          )}
        </>
      )}

      <OrderedHopsEditor
        model={model}
        hops={hops}
        candidates={plan.candidates}
        blocked={blocked}
        onEmit={emit}
      />
    </div>
  );
}

export interface DiagnosticRoutePathBuilderProps {
  model: PagesModelBundle;
  label?: string;
  yamlKey?: string;
  hint?: string;
  value: string;
  busy?: boolean;
  required?: boolean;
  onChange: (nextValue: string) => void;
}

export function DiagnosticRoutePathBuilder({
  model,
  label = "Path (ordered Networks / Links)",
  yamlKey = "path",
  hint,
  value,
  busy = false,
  required = true,
  onChange,
}: DiagnosticRoutePathBuilderProps) {
  const hops = useMemo(() => parseList(value), [value]);
  const candidates = useMemo(
    () =>
      new Set<string>([
        ...model.model.links.map((l) => l.id),
        ...model.model.networks.map((n) => n.id),
      ]),
    [model.model.links, model.model.networks],
  );
  const emit = (nextHops: string[]) => onChange(nextHops.join(", "));

  return (
    <div className="arction-route-builder" data-yaml-key={yamlKey}>
      <FieldHeader label={label} yamlKey={yamlKey} required={required} />
      <OrderedHopsEditor
        model={model}
        hops={hops}
        candidates={candidates}
        blocked={busy}
        onEmit={emit}
      />
      {hint && <small className="arction-muted">{hint}</small>}
    </div>
  );
}

export function RedundantPaths({
  draft,
  model,
  value,
  busy,
  onChange,
}: Pick<RoutePathBuilderProps, "draft" | "model" | "value" | "busy" | "onChange">) {
  const paths: string[][] = JSON.parse(value || "[]");
  const topology = useMemo(() => ethernetTopology(model.model), [model.model]);
  const primary = planRoute(topology, draft);
  const emit = (next: string[][]) => onChange(next.length ? JSON.stringify(next) : "");
  return (
    <section className="arction-route-builder" data-yaml-key="redundant_paths">
      <strong>802.1CB FRER</strong>
      <p>The primary path is member 1. Declare all shared Nodes and Links, including endpoints.</p>
      {paths.map((hops, i) => {
        const plan = planRoute(topology, { ...draft, target: primary.target, path: hops.join(", ") },
          [parseList(draft.path ?? ""), ...paths.filter((_, j) => i !== j)]);
        return (
          <fieldset key={i} className="arction-subitems" disabled={busy}>
            <legend>Redundant Path {i + 2}</legend>
            <OrderedHopsEditor
              model={model}
              hops={hops}
              candidates={plan.candidates}
              blocked={!!busy || !primary.valid || (primary.allConsumers && primary.targets.length > 1)}
              onEmit={(next) => emit(paths.map((path, j) => (i === j ? next : path)))}
            />
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary"
              onClick={() => emit(paths.filter((_, j) => i !== j))}
            >
              Remove Redundant Path
            </button>
            {!plan.valid && <p role="alert">Select an Ethernet path to {primary.target} on the same VLAN.</p>}
          </fieldset>
        );
      })}
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary"
        disabled={busy}
        onClick={() => emit([...paths, []])}
      >
        Add Redundant Path
      </button>
    </section>
  );
}
