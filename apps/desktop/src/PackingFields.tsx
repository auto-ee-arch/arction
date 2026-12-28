import type { PagesModelBundle, SignalMapping } from "@arction/ui";

type Row = Record<string, string>;

const DATA_ELEMENT_NUMERIC_FIELDS: Array<{ key: "factor" | "offset" | "min" | "max"; label: string }> = [
  { key: "factor", label: "Factor" },
  { key: "offset", label: "Offset" },
  { key: "min", label: "Min" },
  { key: "max", label: "Max" },
];

// Keep partially entered numbers as strings until the user submits the form.
export function packingDraft(items: object[]) {
  if (!items.length) return "";
  return JSON.stringify(items.map(item => Object.fromEntries(
    Object.entries(item).filter(([, value]) => value != null)
      .map(([key, value]) => [key, key === "enum" ? JSON.stringify(value) : String(value)]),
  )));
}

function rowsOf(value: string): Row[] {
  return JSON.parse(value || "[]");
}

export function hasPackingRows(value?: string): boolean {
  return rowsOf(value ?? "").length > 0;
}

function serializeRows(rows: Row[]): string {
  return rows.length ? JSON.stringify(rows) : "";
}

function integer(raw: string, label: string, minimum: number) {
  const number = Number(raw);
  if (!raw?.trim() || !Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`${label} must be an integer ≥ ${minimum}.`);
  }
  return number;
}

export function parseDataElements(value: string) {
  return rowsOf(value).map(row => {
    if (!row.id?.trim() || !row.name?.trim() || !row.type?.trim()) {
      throw new Error("DataElement ID, name and type are required.");
    }
    const result: Record<string, unknown> = {
      id: row.id.trim(), name: row.name.trim(), type: row.type.trim(),
      length_bits: integer(row.length_bits, "Length", 1),
    };
    if (row.unit?.trim()) result.unit = row.unit.trim();
    for (const { key, label } of DATA_ELEMENT_NUMERIC_FIELDS) {
      if (!row[key]?.trim()) continue;
      const number = Number(row[key]);
      if (!Number.isFinite(number)) throw new Error(`${label} must be a finite number.`);
      result[key] = number;
    }
    if (typeof result.min === "number" && typeof result.max === "number" && result.min > result.max) {
      throw new Error("DataElement 'min' must be <= 'max'.");
    }
    if (row.enum?.trim()) {
      try {
        const labels = JSON.parse(row.enum);
        if (!labels || typeof labels !== "object" || Array.isArray(labels) ||
            Object.values(labels).some(x => typeof x !== "string")) throw new Error();
        result.enum = labels;
      } catch {
        throw new Error('Use a JSON object for enum, e.g. {"0":"Off","1":"On"}.');
      }
    }
    return result;
  });
}

export function parseSignalMappings(value: string) {
  return rowsOf(value).map(row => {
    const target = row.element || row.interface;
    if (!target) throw new Error("Choose a DataElement or opaque Signal.");
    return {
      [row.element ? "element" : "interface"]: target,
      start_bit: integer(row.start_bit, "Start bit", 0),
      byte_order: row.byte_order,
    };
  });
}

function rowInput(
  row: Row,
  update: (changes: Row) => void,
  key: string,
  title: string,
  numeric = false,
) {
  return (
    <label className="arction-authoring-field" key={key}>{title}
      <input type={numeric ? "number" : "text"} step={numeric ? "any" : undefined}
        value={row[key] ?? ""} onChange={event => update({[key]: event.target.value})} />
    </label>
  );
}

export function DataElementFields({ value, busy, onChange, single }: {
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
  single?: boolean;
}) {
  const rows = rowsOf(value);
  function add() {
    onChange(serializeRows([...rows, { type: "uint", length_bits: "8" }]));
  }
  return (
    <fieldset className="arction-subitems arction-packing" disabled={busy}>
      <legend>{single ? "DataElement" : "DataElements"}</legend>
      {rows.map((row, i) => {
        function update(changes: Row) {
          onChange(serializeRows(rows.map((item, index) => index === i ? { ...item, ...changes } : item)));
        }
        return (
          <div key={i} className="arction-packing-row">
            {rowInput(row, update, "id", "DataElement ID")}
            {rowInput(row, update, "name", "DataElement name")}
            {rowInput(row, update, "type", "Type")}
            {rowInput(row, update, "length_bits", "Length (bits)", true)}
            {rowInput(row, update, "unit", "Unit")}
            {DATA_ELEMENT_NUMERIC_FIELDS.map(({ key, label }) => rowInput(row, update, key, label, true))}
            {rowInput(row, update, "enum", "Enum (JSON object)")}
            <button type="button" className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
              onClick={() => onChange(serializeRows(rows.filter((_, index) => i !== index)))}>
              Remove DataElement
            </button>
          </div>
        );
      })}
      {single && !rows.length && <span>Save to delete this DataElement.</span>}
      {!single && (
        <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" onClick={add}>
          Add DataElement
        </button>
      )}
    </fieldset>
  );
}

export function mappingTargets(model: PagesModelBundle, payloadBits = 0) {
  return model.model.interfaces.filter(s => s.kind === "signal").flatMap(s =>
    s.data_elements?.length
      ? s.data_elements.map(e => ({
          id: e.id, key: "element", name: e.name, label: `${s.name} / ${e.name}`, width: e.length_bits,
        }))
      : [{
          id: s.id, key: "interface", name: s.name, label: `${s.name} (whole Signal)`,
          width: s.payload_bytes == null ? payloadBits : s.payload_bytes * 8,
        }],
  );
}

export function ByteOrderField({ value, onChange }: {
  value: string;
  onChange: (order: SignalMapping["byte_order"]) => void;
}) {
  return (
    <label className="arction-authoring-field">Byte order
      <select value={value} onChange={event => onChange(event.target.value as SignalMapping["byte_order"])}>
        <option value="little_endian">Little endian</option>
        <option value="big_endian">Big endian</option>
      </select>
    </label>
  );
}

export function SignalMappingFields({ value, model, busy, onChange }: {
  value: string;
  model: PagesModelBundle;
  busy: boolean;
  onChange: (value: string) => void;
}) {
  const rows = rowsOf(value);
  const targets = mappingTargets(model);
  function add() {
    onChange(serializeRows([...rows, { start_bit: "0", byte_order: "little_endian" }]));
  }
  return (
    <fieldset className="arction-subitems arction-packing" disabled={busy}>
      <legend>SignalMappings</legend>
      {rows.map((row, i) => {
        function update(changes: Row) {
          onChange(serializeRows(rows.map((item, index) => index === i ? { ...item, ...changes } : item)));
        }
        const target = row.element || row.interface || "";
        return (
          <div key={i} className="arction-packing-row">
            <label className="arction-authoring-field">Mapping target
              <select value={target} onChange={event => {
                const item = targets.find(t => t.id === event.target.value);
                update({ element: "", interface: "", ...(item && { [item.key]: item.id }) });
              }}>
                <option value="">Choose a Signal or DataElement</option>
                {target && !targets.some(t => t.id === target) && <option value={target}>{target} (missing)</option>}
                {targets.map(t => <option key={t.id} value={t.id}>{t.label} · {t.id}</option>)}
              </select>
            </label>
            {rowInput(row, update, "start_bit", "Start bit", true)}
            <ByteOrderField value={row.byte_order} onChange={byte_order => update({ byte_order })} />
            <button type="button" className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
              onClick={() => onChange(serializeRows(rows.filter((_, index) => i !== index)))}>
              Remove SignalMapping
            </button>
          </div>
        );
      })}
      <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" onClick={add}>
        Add SignalMapping
      </button>
    </fieldset>
  );
}
