import { useMemo, useState } from "react";
import type { PagesModelBundle } from "@arction/ui";
import { parseList } from "./authoringFields";

export interface RoutePathBuilderProps {
  model: PagesModelBundle;
  label?: string;
  yamlKey?: string;
  value: string;
  busy?: boolean;
  required?: boolean;
  onChange: (nextValue: string) => void;
}

export function RoutePathBuilder({
  model,
  label = "Route Path (ordered Networks / Links)",
  yamlKey = "path",
  value,
  busy = false,
  required = true,
  onChange,
}: RoutePathBuilderProps) {
  const hops = useMemo(() => parseList(value), [value]);
  const [selectedHop, setSelectedHop] = useState("");

  const linksById = useMemo(
    () => new Map(model.model.links.map((l) => [l.id, l])),
    [model.model.links],
  );
  const networksById = useMemo(
    () => new Map(model.model.networks.map((n) => [n.id, n])),
    [model.model.networks],
  );

  const emit = (nextHops: string[]) => {
    onChange(nextHops.join(", "));
  };

  const handleAddHop = () => {
    const trimmed = selectedHop.trim();
    if (!trimmed) return;
    emit([...hops, trimmed]);
    setSelectedHop("");
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= hops.length) return;
    const next = [...hops];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    emit(next);
  };

  const handleRemove = (index: number) => {
    emit(hops.filter((_, i) => i !== index));
  };

  return (
    <div className="arction-route-builder" data-yaml-key={yamlKey}>
      <span
        className="arction-authoring-field__head"
        title={yamlKey ? `YAML field: ${yamlKey}` : undefined}
      >
        <span
          className={`arction-authoring-field__label${required ? " arction-authoring-field__label--required" : ""}`}
        >
          {label}
        </span>
        {yamlKey && (
          <>
            {" "}
            <code className="arction-authoring-field__yaml-key">{yamlKey}</code>
          </>
        )}
      </span>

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
            const label = link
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
                  title={label}
                >
                  {label}
                </span>
                <span className="arction-route-builder__badge">{badge}</span>
                <div className="arction-route-builder__actions">
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    aria-label={`Move hop ${idx + 1} up`}
                    disabled={busy || idx === 0}
                    onClick={() => handleMove(idx, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    aria-label={`Move hop ${idx + 1} down`}
                    disabled={busy || idx === hops.length - 1}
                    onClick={() => handleMove(idx, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    aria-label={`Remove hop ${idx + 1}`}
                    disabled={busy}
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
          disabled={busy}
          value={selectedHop}
          onChange={(e) => setSelectedHop(e.target.value)}
        >
          <option value="">Select Link or Network…</option>
          {model.model.links.length > 0 && (
            <optgroup label="Links">
              {model.model.links.map((link) => {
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
              {model.model.networks.map((net) => (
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
          disabled={busy || !selectedHop}
          onClick={handleAddHop}
        >
          + Add Hop
        </button>
      </div>
    </div>
  );
}
