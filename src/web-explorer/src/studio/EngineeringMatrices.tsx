import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Check,
  ClipboardPaste,
  Filter,
  Layers,
  RotateCcw,
} from 'lucide-react';
import type { Data, Row, State } from './model';
import { validateFieldInput } from './fieldValidation';
import { type MatrixKind } from './tsvImport';
import { TsvImportModal } from './TsvImportModal';

interface ColumnDef {
  key: string;
  label: string;
  frozen?: boolean;
  readOnly?: boolean;
  type?: 'text' | 'number' | 'integer' | 'enum';
  enumValues?: string[];
  width?: number;
  derive?: (row: Row, project: State) => string;
}

const ASIL_ENUM = ['QM', 'ASIL_A', 'ASIL_B', 'ASIL_C', 'ASIL_D'];
const E2E_ENUM = ['NONE', 'PROFILE_01', 'PROFILE_04', 'PROFILE_05', 'PROFILE_11'];
const DATATYPE_ENUM = ['bool', 'uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32', 'float32', 'float64'];
const SEND_TYPE_ENUM = ['cyclic', 'event', 'cyclic_if_active'];
const BUS_TYPE_ENUM = ['CAN', 'CAN_FD', 'LIN', 'AUTOMOTIVE_ETHERNET'];
const ECU_TYPE_ENUM = ['CENTRAL_COMPUTE', 'ZONAL', 'DOMAIN', 'SMART_SENSOR', 'ACTUATOR'];
const OS_ENUM = ['AUTOSAR_CP', 'AUTOSAR_AP', 'LINUX', 'QNX', 'BAREMETAL'];
const FFI_STATUS_ENUM = ['unreviewed', 'pending', 'approved'];

function getFieldValue(row: Row, key: string): unknown {
  if (!key.includes('.')) return row.data[key];
  const [a, b] = key.split('.') as [string, string];
  const parent = row.data[a];
  return parent && typeof parent === 'object' ? parent[b] : undefined;
}

function setFieldValue(data: Data, key: string, value: unknown): Data {
  const next: Data = JSON.parse(JSON.stringify(data));
  if (!key.includes('.')) {
    if (value === undefined || value === '') delete next[key];
    else next[key] = value;
    return next;
  }
  const [a, b] = key.split('.') as [string, string];
  if (value === undefined || value === '') {
    if (next[a] && typeof next[a] === 'object') delete next[a][b];
    return next;
  }
  if (!next[a] || typeof next[a] !== 'object') next[a] = {};
  next[a][b] = value;
  return next;
}

const COLUMNS_BY_KIND: Record<MatrixKind, ColumnDef[]> = {
  signals: [
    { key: 'id', label: 'ID', frozen: true, readOnly: true, width: 170 },
    { key: 'name', label: 'Name', frozen: true, width: 150 },
    { key: 'datatype', label: 'Datatype', type: 'enum', enumValues: DATATYPE_ENUM, width: 96 },
    { key: 'bit_length', label: 'Bits', type: 'integer', width: 64 },
    { key: 'scale', label: 'Scale', type: 'number', width: 72 },
    { key: 'offset', label: 'Offset', type: 'number', width: 72 },
    { key: 'unit', label: 'Unit', width: 76 },
    { key: 'min', label: 'Min', type: 'number', width: 70 },
    { key: 'max', label: 'Max', type: 'number', width: 70 },
    { key: 'asil', label: 'ASIL', type: 'enum', enumValues: ASIL_ENUM, width: 92 },
    { key: 'e2e_profile', label: 'E2E Profile', type: 'enum', enumValues: E2E_ENUM, width: 112 },
    {
      key: '_frames',
      label: 'Frames / Senders',
      readOnly: true,
      width: 170,
      derive: (row, proj) => {
        const frames = proj.rows
          .filter(
            (r) =>
              r.kind === 'frames' &&
              Array.isArray(r.data.signals) &&
              r.data.signals.some((m: Data) => m?.signal_ref === row.id),
          )
          .map((r) => r.id);
        return frames.join(', ') || '—';
      },
    },
  ],
  frames: [
    { key: 'id', label: 'ID', frozen: true, readOnly: true, width: 170 },
    { key: 'name', label: 'Name', frozen: true, width: 150 },
    { key: 'bus_type', label: 'Bus Type', type: 'enum', enumValues: BUS_TYPE_ENUM, width: 110 },
    { key: 'can_id', label: 'CAN ID', width: 88 },
    { key: 'dlc', label: 'DLC', type: 'integer', width: 64 },
    { key: 'send_type', label: 'Send Type', type: 'enum', enumValues: SEND_TYPE_ENUM, width: 110 },
    { key: 'cycle_time_ms', label: 'Cycle (ms)', type: 'number', width: 92 },
    { key: 'min_debounce_ms', label: 'Debounce (ms)', type: 'number', width: 100 },
    {
      key: '_bus_summary',
      label: 'Bus / TX / RX',
      readOnly: true,
      width: 210,
      derive: (row, proj) => {
        const bind = proj.rows.find(
          (r) => r.kind === 'communication_bindings' && r.data.frame_binding?.frame_ref === row.id,
        );
        const fb = bind?.data.frame_binding;
        if (!fb) return 'Unbound';
        return `${fb.bus_ref} (${fb.tx_ecu_ref} → ${(fb.rx_ecu_refs ?? []).length} RX)`;
      },
    },
  ],
  ecus: [
    { key: 'id', label: 'ID', frozen: true, readOnly: true, width: 160 },
    { key: 'name', label: 'Name', frozen: true, width: 140 },
    { key: 'ecu_type', label: 'ECU Type', type: 'enum', enumValues: ECU_TYPE_ENUM, width: 130 },
    { key: 'asil_capability', label: 'ASIL Cap', type: 'enum', enumValues: ASIL_ENUM, width: 96 },
    { key: 'os_platform', label: 'OS Platform', type: 'enum', enumValues: OS_ENUM, width: 116 },
    { key: 'ip_address', label: 'IP Address', width: 116 },
    { key: 'power_in.source_ref', label: 'Primary Power', width: 140 },
    { key: 'power_in_redundant.source_ref', label: 'Redundant Power', width: 150 },
    {
      key: '_redundant',
      label: 'Dual Power',
      readOnly: true,
      width: 84,
      derive: (row) => (row.data.power_in_redundant?.source_ref ? 'Yes' : 'No'),
    },
  ],
  software_allocations: [
    { key: 'id', label: 'Alloc ID', frozen: true, readOnly: true, width: 150 },
    { key: 'component_ref', label: 'Component', frozen: true, readOnly: true, width: 170 },
    {
      key: '_comp_asil',
      label: 'Comp ASIL',
      readOnly: true,
      width: 88,
      derive: (row, proj) =>
        String(
          proj.rows.find((r) => r.kind === 'logical_components' && r.id === row.data.component_ref)
            ?.data.asil ?? 'QM',
        ),
    },
    { key: 'ecu_ref', label: 'ECU', width: 140 },
    {
      key: '_ecu_asil',
      label: 'ECU Cap',
      readOnly: true,
      width: 86,
      derive: (row, proj) =>
        String(
          proj.rows.find((r) => r.kind === 'ecus' && r.id === row.data.ecu_ref)?.data
            .asil_capability ?? 'QM',
        ),
    },
    { key: 'partition', label: 'Partition', width: 120 },
    { key: 'partition_asil', label: 'Part ASIL', type: 'enum', enumValues: ASIL_ENUM, width: 96 },
    { key: 'core', label: 'Core', width: 88 },
    { key: 'redundancy_group', label: 'Redundancy Grp', width: 124 },
    { key: 'ffi_evidence', label: 'FFI Evidence', width: 160 },
    { key: 'ffi_review_status', label: 'FFI Status', type: 'enum', enumValues: FFI_STATUS_ENUM, width: 108 },
  ],
};

export interface EngineeringMatricesProps {
  project: State;
  readOnly: boolean;
  onSelect: (id: string) => void;
  onCommitBatch: (rows: Data[]) => Promise<void>;
}

interface CellError {
  rowId: string;
  rowIndex: number;
  column: string;
  message: string;
}

export function EngineeringMatrices({
  project,
  readOnly,
  onSelect,
  onCommitBatch,
}: EngineeringMatricesProps) {
  const [kind, setKind] = useState<MatrixKind>('signals');
  const [search, setSearch] = useState('');
  const [facet, setFacet] = useState('ALL');
  const [sortCol, setSortCol] = useState<string>('id');
  const [sortAsc, setSortAsc] = useState(true);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  // Staged edits: rowId -> { fieldKey -> rawStringValue }
  const [staged, setStaged] = useState<Record<string, Record<string, string>>>({});
  const [fillColumn, setFillColumn] = useState<string>('');
  const [fillValue, setFillValue] = useState<string>('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [tsvOpen, setTsvOpen] = useState(false);
  const [committing, setCommitting] = useState(false);

  const columns = COLUMNS_BY_KIND[kind];
  const editableCols = useMemo(() => columns.filter((c) => !c.readOnly), [columns]);
  const activeFillCol = fillColumn && editableCols.some((c) => c.key === fillColumn)
    ? fillColumn
    : (editableCols[0]?.key ?? '');

  const baseRows = useMemo(
    () => project.rows.filter((r) => r.kind === kind),
    [project.rows, kind],
  );

  // Merge staged edits to compute live row views and mixed-ASIL / FFI status
  const effectiveRow = (row: Row): Row => {
    const edits = staged[row.id];
    if (!edits) return row;
    let nextData = row.data;
    for (const [k, raw] of Object.entries(edits)) {
      const col = columns.find((c) => c.key === k);
      if (col?.type === 'number' || col?.type === 'integer') {
        const n = Number(raw);
        nextData = setFieldValue(nextData, k, raw.trim() === '' ? undefined : Number.isFinite(n) ? n : raw);
      } else {
        nextData = setFieldValue(nextData, k, raw);
      }
    }
    return { ...row, data: nextData };
  };

  // Validate all staged cells: a single invalid cell locates exact row & column and blocks commit (UX01-AC2)
  const cellErrors = useMemo(() => {
    const errs: CellError[] = [];
    const schemaVersion = String(project.rows[0]?.data.schema_version ?? '1.2');
    const ecuIds = new Set(project.rows.filter((r) => r.kind === 'ecus').map((r) => r.id));

    baseRows.forEach((row, idx) => {
      const edits = staged[row.id];
      if (!edits) return;
      for (const [colKey, raw] of Object.entries(edits)) {
        const col = columns.find((c) => c.key === colKey);
        if (!col) continue;
        if (colKey === 'ecu_ref' && raw.trim() && !ecuIds.has(raw.trim())) {
          errs.push({
            rowId: row.id,
            rowIndex: idx + 1,
            column: colKey,
            message: `Unknown ECU reference "${raw.trim()}".`,
          });
          continue;
        }
        const schema: Data =
          col.type === 'integer'
            ? { type: 'integer', minimum: 1 }
            : col.type === 'number'
              ? { type: 'number', minimum: 0 }
              : col.type === 'enum' && col.enumValues
                ? { type: 'string', enum: col.enumValues }
                : { type: 'string' };
        const res = validateFieldInput(colKey, raw, schema, {
          required: colKey === 'name' || colKey === 'ecu_ref',
          schemaVersion,
        });
        if (!res.valid) {
          errs.push({
            rowId: row.id,
            rowIndex: idx + 1,
            column: colKey,
            message: res.error ?? 'Invalid value.',
          });
        }
      }
    });
    return errs;
  }, [baseRows, staged, columns, project.rows]);

  const errorByCell = useMemo(() => {
    const map = new Map<string, CellError>();
    for (const err of cellErrors) {
      map.set(`${err.rowId}::${err.column}`, err);
    }
    return map;
  }, [cellErrors]);

  // ARC04: Compute live mixed-ASIL isolation conflicts & FFI pending reviews across deployments
  const deploymentAnalysis = useMemo(() => {
    if (kind !== 'software_allocations') return { conflicts: new Set<string>(), ffiPending: new Set<string>() };
    const compAsils = new Map(
      project.rows
        .filter((r) => r.kind === 'logical_components')
        .map((r) => [r.id, String(r.data.asil ?? 'QM')]),
    );
    const byEcu = new Map<string, Row[]>();
    for (const r of baseRows.map(effectiveRow)) {
      const eid = String(r.data.ecu_ref ?? '');
      const list = byEcu.get(eid) ?? [];
      list.push(r);
      byEcu.set(eid, list);
    }
    const conflicts = new Set<string>();
    const ffiPending = new Set<string>();
    for (const [, allocs] of byEcu) {
      const asils = new Set(allocs.map((a) => compAsils.get(a.data.component_ref) ?? 'QM'));
      if (asils.size <= 1) continue;
      const partAsils = new Map<string, Set<string>>();
      for (const a of allocs) {
        const p = String(a.data.partition ?? '').trim();
        const asil = compAsils.get(a.data.component_ref) ?? 'QM';
        if (!p) {
          conflicts.add(a.id);
        } else {
          const s = partAsils.get(p) ?? new Set();
          s.add(asil);
          partAsils.set(p, s);
        }
      }
      for (const a of allocs) {
        const p = String(a.data.partition ?? '').trim();
        if (p && (partAsils.get(p)?.size ?? 0) > 1) {
          conflicts.add(a.id);
        } else if (p && !conflicts.has(a.id)) {
          if (a.data.ffi_review_status !== 'approved' || !String(a.data.ffi_evidence ?? '').trim()) {
            ffiPending.add(a.id);
          }
        }
      }
    }
    return { conflicts, ffiPending };
  }, [kind, baseRows, staged, project.rows]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = baseRows.filter((row) => {
      if (facet !== 'ALL') {
        if (kind === 'signals' && String(row.data.asil ?? 'QM') !== facet) return false;
        if (kind === 'frames' && String(row.data.bus_type ?? '') !== facet) return false;
        if (kind === 'ecus' && String(row.data.ecu_type ?? '') !== facet) return false;
        if (kind === 'software_allocations') {
          if (facet === 'CONFLICT' && !deploymentAnalysis.conflicts.has(row.id)) return false;
          if (facet === 'FFI_PENDING' && !deploymentAnalysis.ffiPending.has(row.id)) return false;
          if (facet !== 'CONFLICT' && facet !== 'FFI_PENDING' && String(row.data.ecu_ref ?? '') !== facet) {
            return false;
          }
        }
      }
      if (!q) return true;
      const hay = [
        row.id,
        row.data.name,
        row.data.component_ref,
        row.data.ecu_ref,
        row.data.partition,
        row.data.description,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
    return [...list].sort((a, b) => {
      const av = String(getFieldValue(a, sortCol) ?? '');
      const bv = String(getFieldValue(b, sortCol) ?? '');
      const cmp = av.localeCompare(bv, 'en', { numeric: true });
      return sortAsc ? cmp : -cmp;
    });
  }, [baseRows, search, facet, kind, sortCol, sortAsc, deploymentAnalysis]);

  const stagedRowIds = Object.keys(staged);
  const stagedBatchPayload = useMemo(() => {
    const schemaVersion = String(project.rows[0]?.data.schema_version ?? '1.2');
    return stagedRowIds.flatMap((id) => {
      const base = baseRows.find((r) => r.id === id);
      if (!base) return [];
      const edits = staged[id]!;
      let nextData = base.data;
      for (const [k, raw] of Object.entries(edits)) {
        const col = columns.find((c) => c.key === k);
        const schema: Data =
          col?.type === 'integer'
            ? { type: 'integer', minimum: 1 }
            : col?.type === 'number'
              ? { type: 'number', minimum: 0 }
              : { type: 'string' };
        const res = validateFieldInput(k, raw, schema, { schemaVersion });
        nextData = setFieldValue(nextData, k, res.valid ? res.parsedValue : raw);
      }
      return [{ id: base.id, kind: base.kind, file: base.file, data: nextData }];
    });
  }, [stagedRowIds, baseRows, staged, columns, project.rows]);

  function stageEdit(rowId: string, colKey: string, value: string) {
    setStaged((prev) => ({
      ...prev,
      [rowId]: { ...(prev[rowId] ?? {}), [colKey]: value },
    }));
  }

  function applyBatchFill() {
    if (!activeFillCol || selectedIds.size === 0) return;
    setStaged((prev) => {
      const next = { ...prev };
      for (const id of selectedIds) {
        next[id] = { ...(next[id] ?? {}), [activeFillCol]: fillValue };
      }
      return next;
    });
  }

  function switchKind(nextKind: MatrixKind) {
    setKind(nextKind);
    setSearch('');
    setFacet('ALL');
    setSelectedIds(new Set());
    setStaged({});
    setFillColumn('');
    setFillValue('');
  }

  const facetOptions = useMemo(() => {
    if (kind === 'signals') return ASIL_ENUM;
    if (kind === 'frames') return BUS_TYPE_ENUM;
    if (kind === 'ecus') return ECU_TYPE_ENUM;
    const ecus = [...new Set(baseRows.map((r) => String(r.data.ecu_ref ?? '')).filter(Boolean))].sort();
    return ['CONFLICT', 'FFI_PENDING', ...ecus];
  }, [kind, baseRows]);

  const allFilteredSelected =
    filteredRows.length > 0 && filteredRows.every((r) => selectedIds.has(r.id));

  return (
    <section className="matricesView" aria-label="Engineering Matrices">
      <div className="matricesHeader inline">
        <div className="matrixKindTabs inline" role="tablist" aria-label="Matrix entity types">
          {(
            [
              ['signals', 'Signals'],
              ['frames', 'Frames'],
              ['ecus', 'ECUs'],
              ['software_allocations', 'Deployments'],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={kind === k}
              className={kind === k ? 'active' : ''}
              onClick={() => switchKind(k)}
            >
              <Layers size={13} /> {lbl} ({project.rows.filter((r) => r.kind === k).length})
            </button>
          ))}
        </div>
        <span />
        {!readOnly && (
          <button
            type="button"
            className="addField"
            onClick={() => setTsvOpen(true)}
            aria-label="Import TSV paste"
          >
            <ClipboardPaste size={13} /> Import TSV
          </button>
        )}
      </div>

      <div className="matricesToolbar inline">
        <div className="inline">
          <Filter size={13} aria-hidden="true" />
          <input
            aria-label="Filter matrix rows"
            placeholder={`Filter ${kind}…`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            aria-label="Facet filter"
            value={facet}
            onChange={(e) => setFacet(e.target.value)}
          >
            <option value="ALL">All ({baseRows.length})</option>
            {facetOptions.map((opt) => (
              <option key={opt} value={opt}>
                {opt === 'CONFLICT'
                  ? `Mixed-ASIL conflicts (${deploymentAnalysis.conflicts.size})`
                  : opt === 'FFI_PENDING'
                    ? `FFI review pending (${deploymentAnalysis.ffiPending.size})`
                    : opt}
              </option>
            ))}
          </select>
        </div>

        {!readOnly && (
          <div className="batchFillBar inline" aria-label="Batch fill controls">
            <span>Selected: {selectedIds.size}</span>
            <select
              aria-label="Batch fill column"
              value={activeFillCol}
              onChange={(e) => setFillColumn(e.target.value)}
            >
              {editableCols.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
            <input
              aria-label="Batch fill value"
              placeholder="New value…"
              value={fillValue}
              onChange={(e) => setFillValue(e.target.value)}
            />
            <button
              type="button"
              disabled={selectedIds.size === 0}
              onClick={applyBatchFill}
            >
              Set Selected
            </button>
          </div>
        )}

        <span />

        {stagedRowIds.length > 0 && (
          <div className="stagedActions inline">
            <span>{stagedRowIds.length} row(s) staged</span>
            <button
              type="button"
              onClick={() => setStaged({})}
              aria-label="Discard staged matrix edits"
            >
              <RotateCcw size={13} /> Discard
            </button>
            <button
              type="button"
              className="primary"
              disabled={cellErrors.length > 0 || committing || readOnly}
              onClick={() => setPreviewOpen(true)}
            >
              <Check size={13} /> Preview & Commit ({stagedRowIds.length})
            </button>
          </div>
        )}
      </div>

      {kind === 'software_allocations' &&
        (deploymentAnalysis.conflicts.size > 0 || deploymentAnalysis.ffiPending.size > 0) && (
          <div className="matrixNotice inline" role="status">
            <AlertTriangle size={14} />
            <span>
              {deploymentAnalysis.conflicts.size > 0 &&
                `${deploymentAnalysis.conflicts.size} mixed-ASIL partition conflict(s) (DRC-SAF-003). `}
              {deploymentAnalysis.ffiPending.size > 0 &&
                `${deploymentAnalysis.ffiPending.size} mixed-ASIL allocation(s) pending FFI evidence review.`}
            </span>
          </div>
        )}

      {cellErrors.length > 0 && (
        <div className="matrixErrorBanner" role="alert" aria-label="Matrix validation errors">
          <strong>
            {cellErrors.length} invalid cell(s) — batch commit blocked until resolved:
          </strong>{' '}
          {cellErrors
            .slice(0, 5)
            .map((e) => `Row ${e.rowIndex} (${e.rowId}) · ${e.column}: ${e.message}`)
            .join(' | ')}
        </div>
      )}

      <div className="matrixTableWrap">
        <table className="matrixTable" aria-label={`${kind} engineering matrix`}>
          <thead>
            <tr>
              <th className="stickyCol checkCol">
                <input
                  type="checkbox"
                  aria-label="Select all filtered rows"
                  checked={allFilteredSelected}
                  onChange={(e) => {
                    if (e.target.checked) {
                      setSelectedIds(new Set(filteredRows.map((r) => r.id)));
                    } else {
                      setSelectedIds(new Set());
                    }
                  }}
                />
              </th>
              {columns.map((col, cIdx) => (
                <th
                  key={col.key}
                  className={col.frozen ? `stickyCol sticky-${cIdx}` : ''}
                  style={{ minWidth: col.width ?? 100 }}
                >
                  <button
                    type="button"
                    className="sortHeader"
                    onClick={() => {
                      if (sortCol === col.key) setSortAsc(!sortAsc);
                      else {
                        setSortCol(col.key);
                        setSortAsc(true);
                      }
                    }}
                  >
                    {col.label}
                    {sortCol === col.key &&
                      (sortAsc ? <ArrowUpNarrowWide size={12} /> : <ArrowDownWideNarrow size={12} />)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((row) => {
              const eff = effectiveRow(row);
              const isSelected = selectedIds.has(row.id);
              const isStaged = Boolean(staged[row.id]);
              const hasConflict = deploymentAnalysis.conflicts.has(row.id);
              const isFfiPending = deploymentAnalysis.ffiPending.has(row.id);

              return (
                <tr
                  key={row.id}
                  className={
                    (isStaged ? 'stagedRow ' : '') +
                    (hasConflict ? 'conflictRow ' : '') +
                    (isFfiPending ? 'ffiPendingRow ' : '')
                  }
                >
                  <td className="stickyCol checkCol">
                    <input
                      type="checkbox"
                      aria-label={`Select ${row.id}`}
                      checked={isSelected}
                      onChange={(e) => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(row.id);
                          else next.delete(row.id);
                          return next;
                        });
                      }}
                    />
                  </td>
                  {columns.map((col, cIdx) => {
                    const cellErr = errorByCell.get(`${row.id}::${col.key}`);
                    const rawVal =
                      staged[row.id]?.[col.key] ??
                      (col.derive
                        ? col.derive(eff, project)
                        : (() => {
                            const v = getFieldValue(row, col.key);
                            if (col.key === 'can_id' && typeof v === 'number') {
                              return '0x' + v.toString(16).toUpperCase();
                            }
                            return v == null ? '' : String(v);
                          })());

                    return (
                      <td
                        key={col.key}
                        className={
                          (col.frozen ? `stickyCol sticky-${cIdx} ` : '') +
                          (cellErr ? 'cellInvalid' : '')
                        }
                        data-cell-error={cellErr ? 'true' : undefined}
                        title={cellErr?.message}
                      >
                        {col.readOnly || readOnly ? (
                          col.key === 'id' ? (
                            <button
                              type="button"
                              className="matrixIdLink"
                              onClick={() => onSelect(row.id)}
                            >
                              {rawVal}
                            </button>
                          ) : (
                            <span>{rawVal}</span>
                          )
                        ) : col.type === 'enum' && col.enumValues ? (
                          <select
                            aria-label={`${row.id} ${col.label}`}
                            value={rawVal}
                            onChange={(e) => stageEdit(row.id, col.key, e.target.value)}
                          >
                            <option value="">—</option>
                            {col.enumValues.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            aria-label={`${row.id} ${col.label}`}
                            value={rawVal}
                            onChange={(e) => stageEdit(row.id, col.key, e.target.value)}
                          />
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {!filteredRows.length && (
              <tr>
                <td colSpan={columns.length + 1} className="matrixEmpty">
                  No matching {kind} rows.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {previewOpen && (
        <div className="shade" onClick={() => setPreviewOpen(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Preview Matrix Batch Commit"
            className="modal"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Preview batch commit · {stagedBatchPayload.length} object(s)</h2>
            <p>
              This update executes atomically via <code>project.batch</code> as a single undoable
              step (<code>Ctrl+Z</code> reverts all {stagedBatchPayload.length} objects at once).
            </p>
            <div className="recoveryPreviewList">
              {stagedRowIds.map((id) => (
                <div key={id} className="recoveryItem">
                  <code>{id}</code>:{' '}
                  {Object.entries(staged[id]!)
                    .map(([k, v]) => `${k} → ${v || '(cleared)'}`)
                    .join(', ')}
                </div>
              ))}
            </div>
            <footer className="inline">
              <button type="button" onClick={() => setPreviewOpen(false)}>
                Cancel
              </button>
              <span />
              <button
                type="button"
                className="primary"
                disabled={committing || cellErrors.length > 0}
                onClick={async () => {
                  setCommitting(true);
                  try {
                    await onCommitBatch(stagedBatchPayload);
                    setStaged({});
                    setPreviewOpen(false);
                  } finally {
                    setCommitting(false);
                  }
                }}
              >
                <Check size={14} /> Commit batch
              </button>
            </footer>
          </div>
        </div>
      )}

      {tsvOpen && (
        <TsvImportModal
          initialKind={kind}
          existingRows={project.rows}
          schemaVersion={String(project.rows[0]?.data.schema_version ?? '1.2')}
          onCommitBatch={onCommitBatch}
          onClose={() => setTsvOpen(false)}
        />
      )}
    </section>
  );
}
