import { useEffect, useRef, useState } from "react";
import type { PagesModelBundle, Pdu, Problem, SignalMapping } from "@arction/ui";
import { mappingTargets } from "./PackingFields";
import { ModalDiscardConfirm, useModalCloseGuard } from "./modalGuard";
import { formatDesktopError, type DesktopBackend } from "./ipc";

const PAGE_BYTES = 64;

interface LayoutProps {
  onPreview?: DesktopBackend["previewPduLayout"];
  onSave: (mappings: SignalMapping[]) => Promise<void>;
  busy?: boolean;
  model: PagesModelBundle;
  pdu: Pdu;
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

// Core patches equal-length lists by position. Fill vacated rows with new
// targets so that an untouched sibling keeps its comments. For length
// changes, core matches surviving IDs and appends the remaining new rows.
function orderForYaml(original: SignalMapping[], items: SignalMapping[]) {
  const remaining = [...items];
  const rows = original.map(old => {
    const index = remaining.findIndex(m => old.element === m.element && old.interface === m.interface);
    return index < 0 ? undefined : remaining.splice(index, 1)[0];
  });
  if (items.length === original.length) return rows.map(row => row ?? remaining.shift()!);
  return [...rows.filter(row => row !== undefined), ...remaining];
}

export function BitLayoutModal({ model, pdu, onPreview, onSave, busy, onClose }: LayoutProps) {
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
  const [mappings, setMappings] = useState(pdu.mappings);
  const [original] = useState(pdu);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const changedOnDisk = original !== pdu && JSON.stringify(original) !== JSON.stringify(pdu);
  const isDirty = JSON.stringify(mappings) !== JSON.stringify(original.mappings);
  const guard = useModalCloseGuard({ isDirty, busy: saving || !!busy, onClose });

  async function save() {
    setSaving(true);
    setSaveError("");
    try {
      await onSave(mappings);
      onClose();
    } catch (error) {
      setSaveError(formatDesktopError(error).message);
      setSaving(false);
    }
  }

  const [problems, setProblems] = useState<Problem[]>([]);
  const [previewError, setPreviewError] = useState("");
  useEffect(() => {
    if (!onPreview) return;
    let cancelled = false;
    setPreviewError("");
    setProblems([]);
    onPreview(pdu.id, mappings).then(
      result => { if (!cancelled) setProblems(result); },
      error => { if (!cancelled) setPreviewError(formatDesktopError(error).message); },
    );
    return () => { cancelled = true; };
  }, [pdu, mappings, onPreview]);

  const [selected, setSelected] = useState<number | string>(0);
  const active = typeof selected === "number" ? mappings[selected] : undefined;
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
    const target = available.find(t => t.id === selected);
    if (!target) return;
    const previous = original.mappings.find(m => matches(m, target));
    const mapping: SignalMapping = previous
      ? { ...previous, start_bit: offset }
      : { [target.key]: target.id, start_bit: offset, byte_order: "little_endian" };
    const next = orderForYaml(original.mappings, [...mappings, mapping]);
    setSelected(next.indexOf(mapping));
    setMappings(next);
  }

  function remove() {
    if (!active) return;
    setMappings(orderForYaml(original.mappings, mappings.filter((_, i) => i !== selected)));
    setSelected(active.element ?? active.interface ?? 0);
  }

  function update(change: Partial<SignalMapping>) {
    setMappings(mappings.map((m, i) => i === selected ? { ...m, ...change } : m));
  }

  const ranges = mappings.map((mapping, index) => {
    const id = mapping.element ?? mapping.interface;
    const target = targets.find(t => matches(mapping, t));
    return { id, target, mapping, index, start: mapping.start_bit, end: mapping.start_bit + (target?.width ?? 0) };
  });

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
        aria-pressed={occupants.some(r => r.index === selected)}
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
          {ranges.map(({ id, target, start, index }) => (
            <button type="button" className="bit-target" key={index}
              aria-pressed={selected === index} onClick={() => {
                setSelected(index);
                if (start < bytes * 8) goToByte(Math.floor(start / 8));
              }}>
              <strong>{target?.name ?? "Invalid mapping"}</strong>
              <span>{id} · {target ? `${target.width} bits · ` : ""}@{start}</span>
            </button>
          ))}
          {active && (
            <>
              <label className="arction-authoring-field">Byte order
                <select value={active.byte_order} onChange={event =>
                  update({ byte_order: event.target.value as SignalMapping["byte_order"] })}>
                  <option value="little_endian">Little endian</option>
                  <option value="big_endian">Big endian</option>
                </select>
              </label>
              <button type="button" className="arction-desktop-btn arction-desktop-btn--danger"
                onClick={remove}>
                Remove mapping
              </button>
            </>
          )}
          {available.length > 0 && <strong>Available</strong>}
          {available.map(t => (
            <button type="button" className="bit-target" key={t.id}
              aria-invalid={problems.some(p => p.entity_id === t.id)} aria-pressed={selected === t.id}
              onClick={() => setSelected(t.id)}>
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
          <div className="bit-problems" aria-live="polite">
            {previewError}
            {problems.map((problem, i) => (
              <div key={i}><strong>{problem.code}</strong> · {problem.message}</div>
            ))}
          </div>
        </section>
      </div>
      {changedOnDisk && !saving && (
        <p role="alert">PDU changed on disk. Reopen Bit Layout to load the latest version.</p>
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
