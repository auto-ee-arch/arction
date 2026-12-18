/**
 * Clipboard TSV parser, column mapping presets, unit conversion preview,
 * reference disambiguation, and idempotent batch planner (UX02).
 */
import type { Data, Row } from './model';
import { validateFieldInput } from './fieldValidation';
import { uniqueId } from './ids';

export type MatrixKind = 'signals' | 'frames' | 'ecus' | 'software_allocations';
export type ConflictPolicy = 'create' | 'update' | 'skip';

export interface TsvRowError {
  rowNumber: number; // 1-based data row number (excluding header)
  column?: string;
  reason: string;
}

export interface TsvPlannedAction {
  rowNumber: number;
  action: 'create' | 'update' | 'skip';
  id: string;
  kind: MatrixKind;
  file: string;
  data: Data;
  conversions: string[];
}

export interface TsvImportPlan {
  kind: MatrixKind;
  headers: string[];
  columnMap: Record<number, string>;
  actions: TsvPlannedAction[];
  errors: TsvRowError[];
  summary: {
    totalRows: number;
    createCount: number;
    updateCount: number;
    skipCount: number;
    errorCount: number;
  };
}

export const MATRIX_COLUMNS: Record<MatrixKind, string[]> = {
  signals: [
    'id',
    'name',
    'datatype',
    'bit_length',
    'scale',
    'offset',
    'unit',
    'min',
    'max',
    'asil',
    'e2e_profile',
    'description',
    'variants',
  ],
  frames: [
    'id',
    'name',
    'bus_type',
    'can_id',
    'dlc',
    'send_type',
    'cycle_time_ms',
    'min_debounce_ms',
    'description',
    'variants',
  ],
  ecus: [
    'id',
    'name',
    'ecu_type',
    'asil_capability',
    'os_platform',
    'ip_address',
    'power_in.source_ref',
    'power_in_redundant.source_ref',
    'description',
    'variants',
  ],
  software_allocations: [
    'id',
    'component_ref',
    'ecu_ref',
    'partition',
    'partition_asil',
    'core',
    'redundancy_group',
    'ffi_evidence',
    'ffi_review_status',
    'variants',
  ],
};

const HEADER_ALIASES: Record<string, string> = {
  id: 'id',
  '对象id': 'id',
  '信号id': 'id',
  '报文id': 'id',
  name: 'name',
  '名称': 'name',
  '信号名': 'name',
  '报文名': 'name',
  datatype: 'datatype',
  '数据类型': 'datatype',
  bit_length: 'bit_length',
  bits: 'bit_length',
  '位长': 'bit_length',
  scale: 'scale',
  factor: 'scale',
  offset: 'offset',
  unit: 'unit',
  '单位': 'unit',
  min: 'min',
  max: 'max',
  asil: 'asil',
  e2e_profile: 'e2e_profile',
  e2e: 'e2e_profile',
  description: 'description',
  desc: 'description',
  '描述': 'description',
  '说明': 'description',
  variants: 'variants',
  '变体': 'variants',
  bus_type: 'bus_type',
  can_id: 'can_id',
  dlc: 'dlc',
  send_type: 'send_type',
  cycle_time_ms: 'cycle_time_ms',
  cycle_ms: 'cycle_time_ms',
  cycle_s: 'cycle_time_s',
  '周期': 'cycle_time_ms',
  min_debounce_ms: 'min_debounce_ms',
  ecu_type: 'ecu_type',
  asil_capability: 'asil_capability',
  os_platform: 'os_platform',
  ip_address: 'ip_address',
  ip: 'ip_address',
  'power_in.source_ref': 'power_in.source_ref',
  power_in: 'power_in.source_ref',
  'power_in_redundant.source_ref': 'power_in_redundant.source_ref',
  power_in_redundant: 'power_in_redundant.source_ref',
  component_ref: 'component_ref',
  component: 'component_ref',
  '组件': 'component_ref',
  ecu_ref: 'ecu_ref',
  ecu: 'ecu_ref',
  '控制器': 'ecu_ref',
  partition: 'partition',
  '分区': 'partition',
  partition_asil: 'partition_asil',
  core: 'core',
  '核': 'core',
  redundancy_group: 'redundancy_group',
  ffi_evidence: 'ffi_evidence',
  ffi_review_status: 'ffi_review_status',
};

/**
 * Parse TSV text preserving quoted fields, embedded tabs/newlines, Unicode, and empty cells.
 */
export function parseTsv(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === '\t') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((cell) => cell !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell !== '')) {
    rows.push(row);
  }
  return rows;
}

export function inferColumnMap(kind: MatrixKind, headers: readonly string[]): Record<number, string> {
  const allowed = new Set([...MATRIX_COLUMNS[kind], 'cycle_time_s']);
  const map: Record<number, string> = {};
  headers.forEach((h, idx) => {
    const norm = h.trim().toLowerCase().replace(/\s+/g, '_');
    const mapped = HEADER_ALIASES[norm] ?? norm;
    if (allowed.has(mapped)) {
      map[idx] = mapped;
    }
  });
  return map;
}

function resolveRefWithDisambiguation(
  rawRef: string,
  targetKind: 'ecus' | 'logical_components',
  existingRows: readonly Row[],
): { id?: string; error?: string } {
  const val = rawRef.trim();
  if (!val) return { error: `Missing ${targetKind === 'ecus' ? 'ECU' : 'component'} reference.` };
  const candidates = existingRows.filter((r) => r.kind === targetKind);
  const exactId = candidates.find((r) => r.id === val);
  if (exactId) return { id: exactId.id };

  const byName = candidates.filter(
    (r) => String(r.data.name || '').trim().toLowerCase() === val.toLowerCase(),
  );
  if (byName.length === 1) return { id: byName[0]!.id };
  if (byName.length > 1) {
    return {
      error: `Ambiguous ${targetKind === 'ecus' ? 'ECU' : 'component'} name "${val}" matches ${byName.length} objects (${byName.map((r) => r.id).join(', ')}); use a stable ID.`,
    };
  }
  return { error: `Unknown ${targetKind === 'ecus' ? 'ECU' : 'component'} reference "${val}".` };
}

function setNestedField(target: Data, field: string, value: unknown) {
  if (!field.includes('.')) {
    if (value === undefined) delete target[field];
    else target[field] = value;
    return;
  }
  const [head, tail] = field.split('.') as [string, string];
  if (value === undefined) {
    if (target[head] && typeof target[head] === 'object') {
      delete target[head][tail];
    }
    return;
  }
  if (!target[head] || typeof target[head] !== 'object') {
    target[head] = {};
  }
  target[head][tail] = value;
}

export function planTsvImport(
  rawTsv: string,
  kind: MatrixKind,
  existingRows: readonly Row[],
  options: {
    policy?: ConflictPolicy;
    columnMap?: Record<number, string>;
    targetFile?: string;
    schemaVersion?: string;
  } = {},
): TsvImportPlan {
  const policy = options.policy ?? 'update';
  const schemaVersion = options.schemaVersion ?? '1.2';
  const parsed = parseTsv(rawTsv);
  if (parsed.length < 2) {
    return {
      kind,
      headers: parsed[0] ?? [],
      columnMap: {},
      actions: [],
      errors: [{ rowNumber: 0, reason: 'Paste a header row plus at least one data row.' }],
      summary: { totalRows: 0, createCount: 0, updateCount: 0, skipCount: 0, errorCount: 1 },
    };
  }

  const headers = parsed[0]!;
  const columnMap = options.columnMap ?? inferColumnMap(kind, headers);
  const existingById = new Map(existingRows.filter((r) => r.kind === kind).map((r) => [r.id, r]));
  const reservedIds = new Set(existingRows.map((r) => r.id));
  const defaultFile =
    options.targetFile ??
    existingRows.find((r) => r.kind === kind)?.file ??
    (kind === 'signals'
      ? 'interfaces/signals.yaml'
      : kind === 'frames'
        ? 'interfaces/frames.yaml'
        : kind === 'ecus'
          ? 'topology/ecus.yaml'
          : 'deployment/software_allocations.yaml');

  const seenBatchIds = new Map<string, number>();
  const actions: TsvPlannedAction[] = [];
  const errors: TsvRowError[] = [];

  for (let rIdx = 1; rIdx < parsed.length; rIdx += 1) {
    const cells = parsed[rIdx]!;
    const rowNumber = rIdx;
    const rawObj: Data = {};
    const conversions: string[] = [];
    let rowHasError = false;

    for (const [colIdxStr, fieldName] of Object.entries(columnMap)) {
      const colIdx = Number(colIdxStr);
      if (!fieldName) continue;
      const cell = cells[colIdx] ?? '';
      if (cell.trim() === '') continue;

      if (fieldName === 'cycle_time_s') {
        const secs = Number(cell.trim());
        if (!Number.isFinite(secs) || secs <= 0) {
          errors.push({ rowNumber, column: 'cycle_time_s', reason: `Invalid seconds value "${cell}".` });
          rowHasError = true;
        } else {
          const ms = Math.round(secs * 1000 * 1000) / 1000;
          rawObj.cycle_time_ms = ms;
          conversions.push(`${cell.trim()} s → ${ms} ms`);
        }
        continue;
      }

      if (fieldName === 'variants') {
        const list = cell
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        rawObj.variants = list;
        continue;
      }

      if (fieldName === 'ecu_ref') {
        const res = resolveRefWithDisambiguation(cell, 'ecus', existingRows);
        if (res.error) {
          errors.push({ rowNumber, column: 'ecu_ref', reason: res.error });
          rowHasError = true;
        } else {
          rawObj.ecu_ref = res.id;
        }
        continue;
      }

      if (fieldName === 'component_ref') {
        const res = resolveRefWithDisambiguation(cell, 'logical_components', existingRows);
        if (res.error) {
          errors.push({ rowNumber, column: 'component_ref', reason: res.error });
          rowHasError = true;
        } else {
          rawObj.component_ref = res.id;
        }
        continue;
      }

      if (fieldName === 'power_in.source_ref' || fieldName === 'power_in_redundant.source_ref') {
        const fuseExists = existingRows.some(
          (r) =>
            r.kind === 'power_domains' &&
            Array.isArray(r.data.channels) &&
            r.data.channels.some((c: Data) => c?.id === cell.trim()),
        );
        if (!fuseExists) {
          errors.push({
            rowNumber,
            column: fieldName,
            reason: `Unknown power channel reference "${cell.trim()}".`,
          });
          rowHasError = true;
          continue;
        }
        setNestedField(rawObj, fieldName, cell.trim());
        continue;
      }

      const numericSchema: Data | null =
        fieldName === 'bit_length' || fieldName === 'dlc'
          ? { type: 'integer', minimum: 1 }
          : fieldName === 'scale' ||
              fieldName === 'offset' ||
              fieldName === 'min' ||
              fieldName === 'max' ||
              fieldName === 'cycle_time_ms' ||
              fieldName === 'min_debounce_ms'
            ? { type: 'number' }
            : fieldName === 'can_id'
              ? { type: 'integer' }
              : null;

      if (numericSchema) {
        const check = validateFieldInput(fieldName, cell, numericSchema, { schemaVersion });
        if (!check.valid) {
          errors.push({ rowNumber, column: fieldName, reason: check.error ?? 'Invalid number.' });
          rowHasError = true;
        } else {
          setNestedField(rawObj, fieldName, check.parsedValue);
        }
      } else {
        setNestedField(rawObj, fieldName, cell);
      }
    }

    // Determine stable ID
    let entityId = typeof rawObj.id === 'string' ? rawObj.id.trim() : '';
    if (!entityId) {
      const seed = String(rawObj.name || rawObj.component_ref || `row_${rowNumber}`);
      entityId = uniqueId(kind, seed, reservedIds);
      rawObj.id = entityId;
      reservedIds.add(entityId);
    }

    if (seenBatchIds.has(entityId)) {
      errors.push({
        rowNumber,
        column: 'id',
        reason: `Duplicate ID "${entityId}" (already appeared on row ${seenBatchIds.get(entityId)}).`,
      });
      rowHasError = true;
    } else {
      seenBatchIds.set(entityId, rowNumber);
    }

    if (rowHasError) continue;

    const existing = existingById.get(entityId);
    if (existing) {
      if (policy === 'skip') {
        actions.push({
          rowNumber,
          action: 'skip',
          id: entityId,
          kind,
          file: existing.file,
          data: existing.data,
          conversions,
        });
      } else if (policy === 'create') {
        errors.push({
          rowNumber,
          column: 'id',
          reason: `ID "${entityId}" already exists (switch conflict policy to Update or Skip).`,
        });
      } else {
        const merged: Data = JSON.parse(JSON.stringify(existing.data));
        for (const [k, v] of Object.entries(rawObj)) {
          if (k === 'power_in' || k === 'power_in_redundant') {
            merged[k] = { ...(merged[k] ?? {}), ...v };
          } else {
            merged[k] = v;
          }
        }
        actions.push({
          rowNumber,
          action: 'update',
          id: entityId,
          kind,
          file: existing.file,
          data: merged,
          conversions,
        });
      }
    } else {
      // Apply safe schema defaults for newly created objects
      const created: Data =
        kind === 'signals'
          ? { datatype: 'uint16', bit_length: 16, asil: 'QM', e2e_profile: 'NONE', ...rawObj }
          : kind === 'frames'
            ? { bus_type: 'CAN_FD', can_id: 0x100, dlc: 8, send_type: 'cyclic', cycle_time_ms: 20, signals: [], ...rawObj }
            : kind === 'ecus'
              ? { ecu_type: 'DOMAIN', asil_capability: 'QM', os_platform: 'AUTOSAR_CP', ...rawObj }
              : { ...rawObj };
      actions.push({
        rowNumber,
        action: 'create',
        id: entityId,
        kind,
        file: defaultFile,
        data: created,
        conversions,
      });
    }
  }

  return {
    kind,
    headers,
    columnMap,
    actions,
    errors,
    summary: {
      totalRows: parsed.length - 1,
      createCount: actions.filter((a) => a.action === 'create').length,
      updateCount: actions.filter((a) => a.action === 'update').length,
      skipCount: actions.filter((a) => a.action === 'skip').length,
      errorCount: errors.length,
    },
  };
}
