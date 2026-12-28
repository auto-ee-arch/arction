import { useEffect, useMemo, useRef, useState } from "react";
import type { PagesModelBundle, Pdu, Problem, SignalMapping } from "@arction/ui";
import { ByteOrderField, mappingTargets } from "./PackingFields";
import { ModalDiscardConfirm, useModalCloseGuard } from "./modalGuard";
import { formatDesktopError, type DesktopBackend } from "./ipc";

const PAGE_BYTES = 64;

type Selection = { kind: "mapped"; index: number } | { kind: "available"; id: string } | null;

export interface LayoutSession {
  pdu: Pdu;
  onSave: (mappings: SignalMapping[], sourceRows: (number | null)[]) => Promise<void>;
}

interface LayoutProps extends LayoutSession {
  missing?: boolean;
  onPreview?: DesktopBackend["previewPduLayout"];
  busy?: boolean;
  model: PagesModelBundle;
  onClose: () => void;
}

// A big-endian value starts with its most significant (possibly partial)
// byte. Within each byte the columns still run from bit 0 to bit 7.
function valueBit(offset: number, width: number, order: SignalMapping["byte_order"]) {
  if (order === "little_endian") return offset;
  const first = width % 8 || 8;
  if (offset < first) return width - first + offset;
  const rest = offset - first;
  return width - first - 8 * (1 + Math.floor(rest / 8)) + rest % 8;
}

interface LayoutRow {
  mapping: SignalMapping;
  source: number | null;
}

// A target may occur more than once. Keep the original row through moves
// and use vacant slots for replacements in a same-length YAML list.
function orderForYaml(original: SignalMapping[], items: LayoutRow[]) {
  const bySource = new Map(items.map(row => [row.source, row]));
  const added = items.filter(row => row.source === null);
  const rows = original.map((_, index) => bySource.get(index));
  if (items.length === original.length) return rows.map(row => row ?? added.shift()!);
  return [...rows.filter(row => row !== undefined), ...added];
}

export function BitLayoutModal({ model, pdu, missing, onPreview, onSave, busy, onClose }: LayoutProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const bytes = (pdu.length_kind === "fixed" ? pdu.length_bytes : pdu.max_length_bytes) ?? 0;
  const [firstByte, setFirstByte] = useState(0);
  const grid = useRef<HTMLDivElement>(null);
  const endByte = Math.min(firstByte + PAGE_BYTES, bytes);
  function goToByte(byte: number) {
    const start = Math.floor(byte / PAGE_BYTES) * PAGE_BYTES;
    setFirstByte(start);
    requestAnimationFrame(() => {
      const row = grid.current?.children[byte - start + 1];
      row?.scrollIntoView?.({ block: "center" });
    });
  }

  const secocStart = bytes * 8 - (pdu.secoc?.reserved_bits ?? 0);
  const payload = Math.max(0, secocStart - (pdu.e2e?.reserved_bits ?? 0));
  const targets = mappingTargets(model, payload);
  const [rows, setRows] = useState<LayoutRow[]>(() => pdu.mappings.map((mapping, source) => ({ mapping, source })));
  const mappings = useMemo(() => rows.map(row => row.mapping), [rows]);
  const [original] = useState(pdu);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const changedOnDisk = missing || (original !== pdu && JSON.stringify(original) !== JSON.stringify(pdu));
  const isDirty = JSON.stringify(mappings) !== JSON.stringify(original.mappings);
  const guard = useModalCloseGuard({ isDirty, busy: saving || !!busy, onClose });

  async function save() {
    setSaving(true);
    setSaveError("");
    try {
      await onSave(mappings, rows.map(row => row.source));
      onClose();
    } catch (error) {
      setSaveError(formatDesktopError(error).message);
      setSaving(false);
    }
  }

  const [problems, setProblems] = useState<Problem[]>([]);
  const [previewError, setPreviewError] = useState("");
  useEffect(() => {
    if (!onPreview || missing) return;
    let cancelled = false;
    setPreviewError("");
    setProblems([]);
    onPreview(pdu.id, mappings).then(
      result => { if (!cancelled) setProblems(result); },
      error => { if (!cancelled) setPreviewError(formatDesktopError(error).message); },
    );
    return () => { cancelled = true; };
  }, [pdu, mappings, onPreview, missing]);

  const [selected, setSelected] = useState<Selection>(
    mappings.length ? { kind: "mapped", index: 0 } : null,
  );
  const activeIndex = selected?.kind === "mapped" ? selected.index : undefined;
  const active = activeIndex == null ? undefined : mappings[activeIndex];
  const assigned = new Set(model.model.pdus?.filter(p => p.id !== pdu.id)
    .flatMap(p => p.mappings.filter(m => m.interface == null).map(m => m.element)));
  function matches(mapping: SignalMapping, target: typeof targets[number]) {
    return target.key === "element"
      ? mapping.interface == null && mapping.element === target.id
      : mapping.element == null && mapping.interface === target.id;
  }
  const available = targets.filter(t => (t.key === "interface" || !assigned.has(t.id)) &&
    !mappings.some(m => matches(m, t)));

  function place(offset: number) {
    if (active) return update({ start_bit: offset });
    if (selected?.kind !== "available") return;
    const target = available.find(t => t.id === selected.id);
    if (!target) return;
    const source = original.mappings.findIndex(m => matches(m, target));
    const previous = original.mappings[source];
    const mapping: SignalMapping = previous
      ? { ...previous, start_bit: offset }
      : { [target.key]: target.id, start_bit: offset, byte_order: "little_endian" };
    const row = { mapping, source: source < 0 ? null : source };
    const next = orderForYaml(original.mappings, [...rows, row]);
    setSelected({ kind: "mapped", index: next.indexOf(row) });
    setRows(next);
  }

  function remove() {
    if (!active) return;
    const next = orderForYaml(original.mappings, rows.filter((_, i) => i !== activeIndex));
    setRows(next);
    const target = targets.find(t => matches(active, t));
    const remaining = target ? next.findIndex(row => matches(row.mapping, target)) : -1;
    if (remaining >= 0) {
      setSelected({ kind: "mapped", index: remaining });
    } else if (target && (target.key === "interface" || !assigned.has(target.id))) {
      setSelected({ kind: "available", id: target.id });
    } else {
      setSelected(null);
    }
  }

  function update(change: Partial<SignalMapping>) {
    setRows(rows.map((row, i) => i === activeIndex
      ? { ...row, mapping: { ...row.mapping, ...change } } : row));
  }

  const ranges = mappings.map((mapping, index) => {
    const id = mapping.element ?? mapping.interface;
    const target = targets.find(t => matches(mapping, t));
    return { id, target, mapping, index, start: mapping.start_bit, end: mapping.start_bit + (target?.width ?? 0) };
  });

  const beyondGrid = ranges.filter(range => range.start >= bytes * 8);

  function cell(byte: number, bit: number) {
    const offset = byte * 8 + bit;
    const region = offset >= secocStart ? "SecOC" : offset >= payload ? "E2E" : null;
    const occupants = ranges.filter(r => r.start <= offset && r.end > offset);
    const range = occupants[0];
    const warnings = [
      occupants.length > 1 && "Overlap",
      region && range && "Collision",
      occupants.some(r => r.end > bytes * 8) && "Overflow",
    ].filter(Boolean);
    const description = [region, ...occupants.map(r => r.id), ...warnings].filter(Boolean).join(" · ");
    const label = `Byte ${byte}, bit ${bit} · ${description || "Free"}`;
    return (
      <button key={bit} type="button" aria-label={label} title={label}
        onClick={() => place(offset)}
        aria-pressed={occupants.some(r => r.index === activeIndex)}
        aria-invalid={warnings.length > 0}
        data-region={region ?? (range ? "payload" : "free")}>
        {warnings.length ? "!" : region ?? (range ? valueBit(offset - range.start, range.end - range.start, range.mapping.byte_order) : "·")}
      </button>
    );
  }

  return (
    <dialog ref={dialog} className="arction-modal bit-layout" aria-label="Bit Layout"
      onCancel={event => { event.preventDefault(); guard.requestClose(); }}>
      <div className="arction-modal__header">
        <h3>Bit Layout · {pdu.name}</h3>
        <div className="bit-summary">
          <span>{bytes} bytes · {payload} payload bits</span>
          {!!pdu.e2e?.reserved_bits && (
            <button type="button" data-region="E2E" onClick={() => goToByte(Math.floor(payload / 8))}>
              E2E · {pdu.e2e.reserved_bits} bits
            </button>
          )}
          {!!pdu.secoc?.reserved_bits && (
            <button type="button" data-region="SecOC" onClick={() => goToByte(Math.max(0, Math.floor(secocStart / 8)))}>
              SecOC · {pdu.secoc.reserved_bits} bits
            </button>
          )}
        </div>
      </div>
      <ModalDiscardConfirm open={guard.confirmDiscardOpen} onDiscard={guard.confirmDiscard}
        onKeepEditing={guard.cancelDiscard} />
      <div className="bit-layout-body" inert={guard.confirmDiscardOpen || saving || busy}>
        <aside>
          <strong>Mapped</strong>
          {ranges.map(({ id, target, start, end, index }) => (
            <button type="button" className="bit-target" key={index}
              aria-invalid={!target || !target.width || end > payload}
              aria-pressed={activeIndex === index} onClick={() => {
                setSelected({ kind: "mapped", index });
                if (start < bytes * 8) goToByte(Math.floor(start / 8));
              }}>
              <strong>{target?.name ?? "Invalid mapping"}</strong>
              <span>{id} · {target ? `${target.width} bits · ` : ""}@{start}</span>
            </button>
          ))}
          {active && (
            <>
              <ByteOrderField value={active.byte_order} onChange={byte_order => update({ byte_order })} />
              <button type="button" className="arction-desktop-btn arction-desktop-btn--danger"
                onClick={remove}>
                Remove mapping
              </button>
            </>
          )}
          {available.length > 0 && <strong>Available</strong>}
          {available.map(t => (
            <button type="button" className="bit-target" key={t.id}
              aria-invalid={problems.some(p => p.entity_id === t.id)} aria-pressed={selected?.kind === "available" && selected.id === t.id}
              onClick={() => setSelected({ kind: "available", id: t.id })}>
              <strong>{t.name}</strong>
              <span>{t.id} · {t.width} bits · {t.key === "element" ? "Unmapped" : "Whole Signal"}</span>
            </button>
          ))}
        </aside>
        <section>
          <p>Choose a mapping, then click its first bit. Cells show value bit numbers.</p>
          {bytes > PAGE_BYTES && (
            <form className="bit-nav" onSubmit={event => {
              event.preventDefault();
              goToByte(Number(new FormData(event.currentTarget).get("byte")));
            }}>
              <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
                disabled={!firstByte} onClick={() => goToByte(firstByte - PAGE_BYTES)}>Previous</button>
              <span>{firstByte}–{endByte - 1}</span>
              <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
                disabled={endByte >= bytes} onClick={() => goToByte(endByte)}>Next</button>
              <label>Go to byte <input name="byte" type="number" min={0} max={bytes - 1} required /></label>
              <button type="submit" className="arction-desktop-btn arction-desktop-btn--sm">Go</button>
            </form>
          )}
          <div className="bit-grid" ref={grid}>
            <div><span>Byte</span>{Array.from({ length: 8 }, (_, bit) => <span key={bit}>{bit}</span>)}</div>
            {Array.from({ length: endByte - firstByte }, (_, index) => (
              <div key={firstByte + index}>
                <span>{firstByte + index}</span>
                {Array.from({ length: 8 }, (_, bit) => cell(firstByte + index, bit))}
              </div>
            ))}
          </div>
          {beyondGrid.length > 0 && (
            <div className="bit-overflow" role="alert">
              Beyond grid · {beyondGrid.map(r => `${r.id} @${r.start}`).join(", ")}
            </div>
          )}
          <div className="bit-problems" aria-live="polite">
            {previewError}
            {problems.map((problem, i) => (
              <div key={i}><strong>{problem.code}</strong> · {problem.message}</div>
            ))}
          </div>
        </section>
      </div>
      {changedOnDisk && !saving && (
        <p role="alert">{missing
          ? "PDU removed or renamed on disk. Your draft is still open, but cannot be saved."
          : "PDU changed on disk. Reopen Bit Layout to load the latest version."}</p>
      )}
      {saveError && <p className="arction-authoring-error" role="alert">{saveError}</p>}
      <div className="arction-authoring-form__actions">
        <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary"
          disabled={busy || saving} onClick={guard.requestClose}>Cancel</button>
        <button type="button" className="arction-desktop-btn" onClick={save}
          disabled={!isDirty || busy || saving || changedOnDisk || guard.confirmDiscardOpen}>
          Save Layout
        </button>
      </div>
    </dialog>
  );
}
