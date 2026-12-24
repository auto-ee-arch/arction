import { useEffect, useState, type FormEvent } from "react";
import type { EntityKind, PagesModelBundle } from "@arction/ui";
import { changeValue, Fields, fieldsFor, parseValues, type Values } from "./authoringFields";

const relations = {
  interface: { prefix: "if", kind: "Interface", label: "Interface" },
  link: { prefix: "link", kind: "Link", label: "Link" },
  power_channel: { prefix: "ch", kind: "PowerChannel", label: "PowerChannel" },
  function_allocation: { prefix: "alloc", kind: "FunctionAllocation", label: "Allocation" },
} as const;

export type RelationDraftKind = keyof typeof relations;
export interface RelationDraftSeed {
  kind: RelationDraftKind;
  sourceId?: string;
  targetId?: string;
  sourcePort?: string;
  targetPort?: string;
}

export interface RelationComposerModalProps {
  model: PagesModelBundle;
  seed: RelationDraftSeed;
  busy?: boolean;
  onCreate: (kind: EntityKind, data: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}

function initialValues({ model: m }: PagesModelBundle, seed: RelationDraftSeed): Values {
  const { kind, sourceId, targetId } = seed;
  const suffix = [sourceId, targetId].filter(Boolean).map(id =>
    id!.toLowerCase().replace(/^(fn-|node-|net-|rail-|ch-|part-)/, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")).join("-");
  const id = `${relations[kind].prefix}-${suffix || "new"}`;
  const domain = m.domains[0]?.id ?? "";
  const fn = m.functions.find(item => item.id === sourceId) ?? m.functions[0];
  const target = m.nodes.find(n => n.id === targetId);
  switch (kind) {
    case "link":
      return {
        id, domain, from_node: sourceId ?? m.nodes[0]?.id ?? "",
        from_port: seed.sourcePort ?? "", to_node: target?.id ?? "", to_port: seed.targetPort ?? "",
        network: m.networks.find(n => n.id === targetId)?.id ?? "",
      };
    case "interface":
      return { id, domain: fn?.domain ?? domain, kind: "service", producer: fn?.id ?? "",
        consumers: targetId ?? m.functions[1]?.id ?? "" };
    case "power_channel":
      return { id, domain, source: sourceId ?? m.power_rails[0]?.id ?? m.nodes[0]?.id ?? "",
        targets: targetId ?? m.nodes[0]?.id ?? "" };
    case "function_allocation": {
      const host = m.nodes.find(n => n.partitions.some(p => p.id === targetId));
      return { id, domain: fn?.domain ?? domain, function: fn?.id ?? "",
        node: host?.id ?? target?.id ?? m.nodes[0]?.id ?? "", partition: host ? targetId! : "" };
    }
  }
}

export function RelationComposerModal({ model, seed, busy = false, onCreate, onClose }: RelationComposerModalProps) {
  const [values, setValues] = useState(() => initialValues(model, seed));
  const [error, setError] = useState<string | null>(null);
  const relation = relations[seed.kind];
  const fields = fieldsFor(relation.kind, model, values, "", true);
  const title = `Create ${relation.label}`;

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (!busy && event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [busy, onClose]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    try {
      const id = values.id.trim();
      if (!id) throw new Error("'id' is required.");
      await onCreate(seed.kind, { id, ...parseValues(fields, values) });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="arction-modal-backdrop" role="presentation"
      onClick={e => { if (!busy && e.target === e.currentTarget) onClose(); }}>
      <div className="arction-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="arction-modal__header">
          <h3>{title}</h3>
          <button type="button" className="arction-inspector__close" aria-label="Close modal"
            disabled={busy} onClick={onClose}>×</button>
        </div>
        <form className="arction-authoring-form" onSubmit={submit} noValidate>
          <Fields fields={[{ key: "id", label: "id", path: ["id"], type: "text", required: true }, ...fields]}
            busy={busy} values={values} onChange={(key, value) => {
              setValues(changeValue(values, key, value, model));
              setError(null);
            }} />
          {error && <div className="arction-authoring-error" role="alert">{error}</div>}
          <div className="arction-authoring-form__actions">
            <button type="submit" className="arction-desktop-btn" disabled={busy}>Create</button>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={busy} onClick={onClose}>Cancel</button>
          </div>
        </form>
      </div>
    </div>
  );
}
