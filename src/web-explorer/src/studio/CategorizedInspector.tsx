import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, RotateCcw, Search, Sparkles } from 'lucide-react';
import { describeFieldHint, validateFieldInput } from './fieldValidation';
import { isSchema14 } from '../lib/schemaVersion';
import { Fields, fmeaReviewHint, managedFields } from './Fields';
import {
  type Data,
  type Draft,
  type Row,
  type State,
  label,
  resolve,
  schemaFor,
  singular,
} from './model';

export const INSPECTOR_TABS = [
  'General',
  'Network',
  'Software',
  'Power',
  'I/O',
  'Safety',
  'Traceability',
  'Changes',
] as const;

export type InspectorTab = (typeof INSPECTOR_TABS)[number];

const FIELD_TAB_MAP: Record<string, InspectorTab> = {
  // General
  id: 'General',
  name: 'General',
  title: 'General',
  description: 'General',
  ecu_type: 'General',
  os_platform: 'General',
  datatype: 'General',
  bit_length: 'General',
  scale: 'General',
  offset: 'General',
  unit: 'General',
  min: 'General',
  max: 'General',
  initial_value: 'General',
  variants: 'General',
  tags: 'General',
  status: 'General',
  project_name: 'General',
  project_version: 'General',
  author: 'General',
  schema_version: 'General',
  default_variant: 'General',
  design_scope: 'General',
  // Network
  bus_type: 'Network',
  bitrate_kbps: 'Network',
  data_bitrate_kbps: 'Network',
  can_id: 'Network',
  dlc: 'Network',
  send_type: 'Network',
  cycle_time_ms: 'Network',
  min_debounce_ms: 'Network',
  ip_address: 'Network',
  vlan_id: 'Network',
  ethernet_ports: 'Network',
  ethernet_links: 'Network',
  nodes: 'Network',
  modeling_stage: 'Network',
  redundancy_requirement: 'Network',
  standby_link_refs: 'Network',
  frame_binding: 'Network',
  service_binding: 'Network',
  source_bus_ref: 'Network',
  target_bus_ref: 'Network',
  gateway_ecu_ref: 'Network',
  signals: 'Network',
  security_zone: 'Network',
  max_bus_load_warn: 'Network',
  max_bus_load_error: 'Network',
  // Software
  component_ref: 'Software',
  ecu_ref: 'Software',
  partition: 'Software',
  partition_asil: 'Software',
  core: 'Software',
  redundancy_group: 'Software',
  period_ms: 'Software',
  wcet_ms: 'Software',
  inputs: 'Software',
  outputs: 'Software',
  steps: 'Software',
  component_refs: 'Software',
  parent_ref: 'Software',
  // Power
  power_in: 'Power',
  power_in_redundant: 'Power',
  power_modes: 'Power',
  supply_voltage_v: 'Power',
  channels: 'Power',
  host_ecu_ref: 'Power',
  wake_capable: 'Power',
  active_in_standby: 'Power',
  // I/O
  hardware_channels: 'I/O',
  channel: 'I/O',
  channel_type: 'I/O',
  port_ref: 'I/O',
  hardware_io: 'I/O',
  connectors: 'I/O',
  pin: 'I/O',
  // Safety
  asil: 'Safety',
  asil_capability: 'Safety',
  e2e_profile: 'Safety',
  e2e_protection: 'Safety',
  safety_goal_ref: 'Safety',
  e2e_latency_budget_ms: 'Safety',
  ffi_evidence: 'Safety',
  ffi_review_status: 'Safety',
  failure_mode_id: 'Safety',
  severity: 'Safety',
  occurrence: 'Safety',
  detection: 'Safety',
  recommended_action: 'Safety',
  owner: 'Safety',
  // Traceability
  req_refs: 'Traceability',
  architecture_scope: 'Traceability',
  release_policy: 'Traceability',
  drc: 'Traceability',
  analysis: 'Traceability',
  alm: 'Traceability',
  sysml: 'Traceability',
};

export function tabForField(fieldName: string): InspectorTab {
  return FIELD_TAB_MAP[fieldName] ?? 'General';
}

interface InvalidDraft {
  raw: string;
  error: string;
  normalizedPreview?: string;
}

export interface CategorizedInspectorProps {
  project: State;
  rows: readonly Row[];
  readOnly: boolean;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  focusField?: string;
  onAutoCommit: (row: Row, expectedVersion: number) => Promise<void>;
  onBatchCommit: (rows: Row[], expectedVersion: number) => Promise<void>;
  onRevertEntity?: (id: string) => void;
  onPopout?: () => void;
  onSelectEntity?: (id: string) => void;
}

const MIXED_SENTINEL = Symbol('MIXED');

// Multi-selection normally uses project.batch. These changes require a domain
// command that also updates related objects and their review history.
function editingHint(kind: string, multiple: boolean): string | undefined {
  if (kind === 'fmea_ratings') return fmeaReviewHint;
  if (!multiple) return;
  if (kind === 'requirements')
    return 'Select one requirement at a time to track downstream reviews.';
  if (kind === 'operational_scenarios' || kind === 'hazards')
    return 'Select one HARA source at a time to invalidate affected approvals and record the change.';
}

function sharedFieldValue(rows: readonly Row[], field: string): unknown {
  if (!rows.length) return undefined;
  const first = rows[0]!.data[field];
  const firstJson = JSON.stringify(first);
  for (let i = 1; i < rows.length; i += 1) {
    if (JSON.stringify(rows[i]!.data[field]) !== firstJson) {
      return MIXED_SENTINEL;
    }
  }
  return first;
}

export function CategorizedInspector({
  project,
  rows,
  readOnly: previewOnly,
  activeTab,
  onTabChange,
  focusField,
  onAutoCommit,
  onBatchCommit,
  onRevertEntity,
  onPopout,
  onSelectEntity,
}: CategorizedInspectorProps) {
  const [fieldQuery, setFieldQuery] = useState('');
  const [localDrafts, setLocalDrafts] = useState<Record<string, string>>({});
  const [invalidDrafts, setInvalidDrafts] = useState<Record<string, InvalidDraft>>({});
  const [openNested, setOpenNested] = useState<Record<string, boolean>>({});
  const commitSeq = useRef(0);

  const primary = rows[0];
  const isMulti = rows.length > 1;
  const sameKind = isMulti && rows.every((r) => r.kind === primary?.kind);
  const schemaVersion = String(project.rows[0]?.data.schema_version ?? '1.2');
  const restriction = primary && (!isMulti || sameKind) && isSchema14(schemaVersion)
    ? editingHint(primary.kind, isMulti) : undefined;
  const readOnly = previewOnly || !!restriction;
  // Keep incomplete drafts repairable before the first review can be located by ID.
  const repairRating = !previewOnly && !isMulti && !!restriction &&
    primary?.kind === 'fmea_ratings' && primary.id.startsWith('@draft:');
  const selectionKey = rows.map((r) => r.id).join('|');

  // Clear stale per-field local drafts whenever selection changes so fast switching never cross-writes (UX05-AC2)
  useEffect(() => {
    setLocalDrafts({});
    setInvalidDrafts({});
  }, [selectionKey]);

  const schemaBundle = useMemo(() => {
    if (!primary || (isMulti && !sameKind)) return null;
    try {
      const { root, schema } = schemaFor(project, primary.kind);
      const resolved = resolve(root, schema, primary.data);
      return { root, schema: resolved };
    } catch {
      return null;
    }
  }, [project, primary, isMulti, sameKind]);

  const allProperties = useMemo(() => {
    if (!schemaBundle?.schema?.properties) return [];
    const hidden = managedFields(primary?.kind ?? '');
    return Object.entries<Data>(schemaBundle.schema.properties)
      .filter(([k]) => k !== 'design_scope' && !hidden.includes(k));
  }, [schemaBundle, primary]);

  const tabCounts = useMemo(() => {
    const counts: Record<InspectorTab, number> = {
      General: 0,
      Network: 0,
      Software: 0,
      Power: 0,
      'I/O': 0,
      Safety: 0,
      Traceability: 0,
      Changes: 0,
    };
    for (const [fieldName] of allProperties) {
      counts[tabForField(fieldName)] += 1;
    }
    if (primary) {
      const dirtyCount = project.dirty.includes(primary.file) ? 1 : 0;
      counts.Changes = dirtyCount;
    }
    return counts;
  }, [allProperties, primary, project.dirty]);

  // Related objects for contextual ECU inspection (Software allocations, Networks, I/O)
  const relatedSoftware = useMemo(() => {
    if (!primary || primary.kind !== 'ecus') return [];
    return project.rows.filter(
      (r) => r.kind === 'software_allocations' && r.data.ecu_ref === primary.id,
    );
  }, [primary, project.rows]);

  const relatedNetworks = useMemo(() => {
    if (!primary || primary.kind !== 'ecus') return [];
    return project.rows.filter(
      (r) => r.kind === 'networks' && Array.isArray(r.data.nodes) && r.data.nodes.includes(primary.id),
    );
  }, [primary, project.rows]);

  const relatedIo = useMemo(() => {
    if (!primary || primary.kind !== 'ecus') return [];
    return project.rows.filter((r) => r.kind === 'io_allocations' && r.data.ecu_ref === primary.id);
  }, [primary, project.rows]);

  // Switch automatically to the tab containing focusField when navigating from a diagnostic (VAL03-AC2),
  // or fall back to General if the selected object has no fields on the previously active tab.
  useEffect(() => {
    if (focusField) {
      const rootField = focusField.split('.')[0]!;
      const hasField = allProperties.some(([k]) => k === rootField);
      const targetTab: InspectorTab = hasField ? tabForField(rootField) : 'General';
      if (targetTab !== activeTab) {
        onTabChange(targetTab);
      }
      if (hasField) {
        const timer = window.setTimeout(() => {
          const container = document.querySelector(`.categorizedInspector [data-field="${rootField}"]`);
          const control = container?.querySelector<HTMLElement>('input, select, textarea');
          if (control) {
            control.focus();
            control.scrollIntoView?.({ block: 'nearest' });
          }
        }, 30);
        return () => window.clearTimeout(timer);
      }
      return;
    }
    if (!primary || activeTab === 'General' || activeTab === 'Changes') return;
    const hasRelated =
      (activeTab === 'Software' && relatedSoftware.length > 0) ||
      (activeTab === 'Network' && relatedNetworks.length > 0) ||
      (activeTab === 'I/O' && relatedIo.length > 0);
    if (tabCounts[activeTab] === 0 && !hasRelated) {
      onTabChange('General');
    }
  }, [focusField, selectionKey]);

  if (!primary) {
    return (
      <div className="hint" role="status">
        Select an object to inspect and edit its properties.
      </div>
    );
  }

  const normalizedQuery = fieldQuery.trim().toLowerCase();
  const visibleProperties = allProperties.filter(([fieldName, fieldSchema]) => {
    if (normalizedQuery) {
      const hay = `${fieldName} ${label(fieldName)} ${fieldSchema?.description ?? ''}`.toLowerCase();
      return hay.includes(normalizedQuery);
    }
    return tabForField(fieldName) === activeTab;
  });

  function fieldLocked(fieldName: string) {
    if (readOnly) return !(repairRating && fieldName === 'failure_mode_id');
    return !primary!.id.startsWith('@draft:') &&
      (fieldName === 'id' || fieldName === 'failure_mode_id' || fieldName === 'schema_version');
  }

  async function commitSingleScalar(fieldName: string, fieldSchema: Data, rawText: string) {
    if (!primary || fieldLocked(fieldName)) return;
    const resolved = resolve(schemaBundle!.root, fieldSchema, primary.data[fieldName]);
    const required = Boolean(schemaBundle?.schema?.required?.includes(fieldName));
    const check = validateFieldInput(fieldName, rawText, resolved, {
      required,
      schemaVersion,
    });
    if (!check.valid) {
      setInvalidDrafts((prev) => ({
        ...prev,
        [fieldName]: {
          raw: rawText,
          error: check.error ?? 'Invalid value.',
          normalizedPreview: check.normalizedPreview,
        },
      }));
      return;
    }

    // Valid value: clear local invalid draft and commit atomically bound to stable ID & revision
    setInvalidDrafts((prev) => {
      const next = { ...prev };
      delete next[fieldName];
      return next;
    });
    setLocalDrafts((prev) => {
      const next = { ...prev };
      delete next[fieldName];
      return next;
    });

    const seq = ++commitSeq.current;
    const expectedVersion = project.version;

    if (isMulti && sameKind) {
      // UX03-AC2: Write ONLY the explicitly modified field across selected rows!
      const updatedRows: Row[] = rows.map((r) => {
        const nextData = { ...r.data };
        if (check.parsedValue === undefined) {
          delete nextData[fieldName];
        } else {
          nextData[fieldName] = check.parsedValue;
        }
        return { ...r, data: nextData };
      });
      if (seq !== commitSeq.current) return;
      await onBatchCommit(updatedRows, expectedVersion);
      return;
    }

    const currentVal = primary.data[fieldName];
    if (JSON.stringify(currentVal) === JSON.stringify(check.parsedValue)) {
      return;
    }
    const nextData = { ...primary.data };
    if (check.parsedValue === undefined) {
      delete nextData[fieldName];
    } else {
      nextData[fieldName] = check.parsedValue;
    }
    if (seq !== commitSeq.current) return;
    await onAutoCommit({ ...primary, data: nextData }, expectedVersion);
  }

  async function commitComplexDraft(nextDraft: Draft) {
    if (readOnly || isMulti || !primary) return;
    const expectedVersion = project.version;
    await onAutoCommit(
      { id: primary.id, kind: primary.kind, file: primary.file, data: nextDraft.data },
      expectedVersion,
    );
  }

  function renderScalarControl(fieldName: string, fieldSchema: Data) {
    const resolved = resolve(schemaBundle!.root, fieldSchema, primary!.data[fieldName]);
    const required = Boolean(schemaBundle?.schema?.required?.includes(fieldName));
    const locked = fieldLocked(fieldName);

    const sharedVal = isMulti ? sharedFieldValue(rows, fieldName) : primary!.data[fieldName];
    const isMixed = sharedVal === MIXED_SENTINEL;
    const invalid = invalidDrafts[fieldName];
    const hasLocal = Object.hasOwn(localDrafts, fieldName);

    const displayString = hasLocal
      ? localDrafts[fieldName]!
      : isMixed
        ? ''
        : fieldName === 'can_id' && typeof sharedVal === 'number'
          ? '0x' + sharedVal.toString(16).toUpperCase()
          : sharedVal == null
            ? ''
            : String(sharedVal);

    const hint = describeFieldHint(resolved, fieldName, schemaVersion);
    const opts = resolved.enum ?? (resolved.type === 'boolean' ? [true, false] : null);
    const fieldId = `insp-${primary!.id}-${fieldName}`;

    // Nested objects/arrays fall back to schema-driven Fields editor on single-object selection
    if (resolved.type === 'object' || resolved.type === 'array') {
      if (isMulti) {
        return (
          <div className="field" key={fieldName} data-field={fieldName}>
            <label>{label(fieldName)}</label>
            <small className="inspectorMixedNote">
              {isMixed ? 'Mixed complex values (select single object to edit)' : 'Shared complex value'}
            </small>
          </div>
        );
      }
      const singleSchema: Data = {
        ...schemaBundle!.schema,
        // The remaining top-level properties belong to other controls. They
        // must never appear as removable unknown fields in this projection.
        additionalProperties: true,
        properties: { [fieldName]: fieldSchema },
        required: required ? [fieldName] : [],
      };
      const isOpen = openNested[fieldName] ?? focusField?.startsWith(fieldName);
      return (
        <details
          key={fieldName}
          className="nested"
          data-field={fieldName}
          open={isOpen || undefined}
          onToggle={(e) => {
            const target = e.currentTarget;
            setOpenNested((prev) => ({ ...prev, [fieldName]: target.open }));
          }}
        >
          <summary>{label(fieldName)}</summary>
          <fieldset disabled={readOnly} style={{ display: 'contents' }}>
            <Fields
              project={{
                ...project,
                schemas: {
                  ...project.schemas,
                  [project.layers[primary!.kind] ?? 'project']:
                    primary!.kind === 'project'
                      ? singleSchema
                      : {
                          ...schemaBundle!.root,
                          properties: { [primary!.kind]: { items: singleSchema } },
                        },
                },
              }}
              draft={primary!}
              change={(next) => void commitComplexDraft(next)}
            />
          </fieldset>
        </details>
      );
    }

    return (
      <div
        className={'field' + (invalid ? ' fieldInvalid' : '')}
        key={fieldName}
        data-field={fieldName}
        data-mixed={isMixed ? 'true' : undefined}
      >
        <label htmlFor={fieldId} title={hint.description ?? fieldName}>
          {label(fieldName)}
          {required && <i> *</i>}
          {hint.unit && <span className="fieldUnit"> ({hint.unit})</span>}
        </label>
        {opts ? (
          <select
            id={fieldId}
            aria-label={label(fieldName)}
            disabled={locked}
            value={isMixed && !hasLocal ? '__MIXED__' : displayString}
            onChange={(e) => {
              if (locked) return;
              const raw = e.target.value;
              if (raw === '__MIXED__') return;
              const matched = opts.find((o: unknown) => String(o) === raw);
              if (resolved.type === 'boolean') {
                const boolVal = raw === 'true';
                if (isMulti && sameKind) {
                  void onBatchCommit(
                    rows.map((r) => ({ ...r, data: { ...r.data, [fieldName]: boolVal } })),
                    project.version,
                  );
                } else {
                  void onAutoCommit(
                    { ...primary!, data: { ...primary!.data, [fieldName]: boolVal } },
                    project.version,
                  );
                }
                return;
              }
              void commitSingleScalar(fieldName, fieldSchema, matched == null ? '' : String(matched));
            }}
          >
            {isMixed && <option value="__MIXED__">Mixed</option>}
            <option value="">Default{hint.defaultValue ? ` · ${hint.defaultValue}` : ''}</option>
            {opts.map((op: unknown) => (
              <option key={String(op)} value={String(op)}>
                {String(op)}
              </option>
            ))}
          </select>
        ) : fieldName === 'description' || fieldName === 'recommended_action' || fieldName === 'ffi_evidence' ? (
          <textarea
            id={fieldId}
            aria-label={label(fieldName)}
            readOnly={locked}
            placeholder={isMixed ? 'Mixed' : hint.example ?? 'Optional'}
            value={displayString}
            onChange={(e) => setLocalDrafts((prev) => ({ ...prev, [fieldName]: e.target.value }))}
            onBlur={(e) => void commitSingleScalar(fieldName, fieldSchema, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setLocalDrafts((prev) => {
                  const next = { ...prev };
                  delete next[fieldName];
                  return next;
                });
                setInvalidDrafts((prev) => {
                  const next = { ...prev };
                  delete next[fieldName];
                  return next;
                });
              }
            }}
          />
        ) : (
          <input
            id={fieldId}
            aria-label={label(fieldName)}
            type="text"
            readOnly={locked}
            aria-invalid={invalid ? 'true' : undefined}
            placeholder={
              isMixed
                ? 'Mixed'
                : hint.example
                  ? `e.g. ${hint.example}`
                  : hint.defaultValue ?? (required ? 'Required' : 'Optional')
            }
            value={displayString}
            onChange={(e) => {
              const nextRaw = e.target.value;
              setLocalDrafts((prev) => ({ ...prev, [fieldName]: nextRaw }));
              // Live pre-submit validation feedback for fractional bitrate & channel naming (UX07)
              const live = validateFieldInput(fieldName, nextRaw, resolved, {
                required,
                schemaVersion,
              });
              if (!live.valid) {
                setInvalidDrafts((prev) => ({
                  ...prev,
                  [fieldName]: {
                    raw: nextRaw,
                    error: live.error ?? 'Invalid value.',
                    normalizedPreview: live.normalizedPreview,
                  },
                }));
              } else {
                setInvalidDrafts((prev) => {
                  if (!prev[fieldName]) return prev;
                  const copy = { ...prev };
                  delete copy[fieldName];
                  return copy;
                });
              }
            }}
            onBlur={(e) => void commitSingleScalar(fieldName, fieldSchema, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void commitSingleScalar(fieldName, fieldSchema, e.currentTarget.value);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setLocalDrafts((prev) => {
                  const next = { ...prev };
                  delete next[fieldName];
                  return next;
                });
                setInvalidDrafts((prev) => {
                  const next = { ...prev };
                  delete next[fieldName];
                  return next;
                });
              }
            }}
          />
        )}
        {invalid && (
          <div className="fieldError" role="alert">
            <span>{invalid.error}</span>
            {invalid.normalizedPreview && (
              <button
                type="button"
                className="normalizeBtn"
                onClick={() => {
                  const fixed = invalid.normalizedPreview!;
                  setLocalDrafts((prev) => ({ ...prev, [fieldName]: fixed }));
                  void commitSingleScalar(fieldName, fieldSchema, fixed);
                }}
              >
                <Sparkles size={12} /> Use {invalid.normalizedPreview}
              </button>
            )}
          </div>
        )}
        {!invalid && (hint.precision || hint.defaultValue || hint.inheritedSource) && (
          <small className="fieldHintMeta">
            {[
              hint.precision,
              hint.defaultValue ? `default: ${hint.defaultValue}` : '',
              hint.inheritedSource,
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
        )}
      </div>
    );
  }

  const isDirtyFile = project.dirty.includes(primary.file);
  const valStatus = project.validation_status ?? 'fresh';

  return (
    <div className="categorizedInspector" data-selection-count={rows.length}>
      <div className="summary inspectorHeaderSummary">
        <div className="inline">
          <b>
            {isMulti
              ? `${rows.length} objects selected`
              : singular[primary.kind] ?? label(primary.kind)}
          </b>
          <span />
          {onPopout && (
            <button
              type="button"
              className="iconBtn"
              aria-label="Pop out inspector window"
              title="Pop out inspector window"
              onClick={onPopout}
            >
              <ExternalLink size={13} />
            </button>
          )}
        </div>
        <small className="clip">{isMulti ? rows.map((r) => r.id).slice(0, 4).join(', ') : `${primary.id} · ${primary.file}`}</small>
        {isMulti && !sameKind && (
          <p className="warning">
            Mixed entity types selected. Select objects of the same type for multi-object editing.
          </p>
        )}
      </div>

      <div className="inspectorSearch inline">
        <Search size={13} aria-hidden="true" />
        <input
          aria-label="Search fields"
          placeholder="Search fields across tabs…"
          value={fieldQuery}
          onChange={(e) => setFieldQuery(e.target.value)}
        />
      </div>

      <div className="inspectorTabs" role="tablist" aria-label="Property categories">
        {INSPECTOR_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            className={activeTab === tab ? 'active' : ''}
            onClick={() => {
              setFieldQuery('');
              onTabChange(tab);
            }}
          >
            {tab}
            {tabCounts[tab] > 0 && <span className="tabCount">{tabCounts[tab]}</span>}
          </button>
        ))}
      </div>

      <div className="inspectorBody">
        {restriction && <p className="inspectorMixedNote" role="note">{restriction}</p>}
        {activeTab === 'Changes' && !normalizedQuery ? (
          <div className="inspectorSection">
            <p>
              <strong>File:</strong> <code>{primary.file}</code>
            </p>
            <p>
              <strong>Status:</strong>{' '}
              {isDirtyFile ? 'Modified in memory (unsaved)' : 'Clean (matches disk)'}
            </p>
            <p>
              <strong>Revision:</strong> v{project.version} (analyzed v
              {project.analyzed_revision ?? project.version})
            </p>
            {!readOnly && !isMulti && isDirtyFile && onRevertEntity && (
              <button
                type="button"
                className="revertBtn"
                onClick={() => onRevertEntity(primary.id)}
              >
                <RotateCcw size={13} /> Revert object to saved file
              </button>
            )}
          </div>
        ) : (
          <>
            {visibleProperties.map(([fieldName, fieldSchema]) =>
              renderScalarControl(fieldName, fieldSchema),
            )}
            {!visibleProperties.length && (
              <p className="inspectorEmpty">
                {normalizedQuery
                  ? `No fields matching "${fieldQuery}".`
                  : `No direct ${activeTab} fields on this ${singular[primary.kind] ?? primary.kind}.`}
              </p>
            )}
            {!isMulti && activeTab === 'Software' && relatedSoftware.length > 0 && (
              <div className="inspectorRelated">
                <h4>Deployed Software ({relatedSoftware.length})</h4>
                <ul>
                  {relatedSoftware.map((alloc) => (
                    <li key={alloc.id}>
                      <button type="button" onClick={() => onSelectEntity?.(alloc.id)}>
                        {alloc.data.component_ref} · {alloc.data.partition || '(no partition)'}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {!isMulti && activeTab === 'Network' && relatedNetworks.length > 0 && (
              <div className="inspectorRelated">
                <h4>Connected Networks ({relatedNetworks.length})</h4>
                <ul>
                  {relatedNetworks.map((net) => (
                    <li key={net.id}>
                      <button type="button" onClick={() => onSelectEntity?.(net.id)}>
                        {net.data.name || net.id} ({net.data.bus_type})
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {!isMulti && activeTab === 'I/O' && relatedIo.length > 0 && (
              <div className="inspectorRelated">
                <h4>Hardware I/O Allocations ({relatedIo.length})</h4>
                <ul>
                  {relatedIo.map((io) => (
                    <li key={io.id}>
                      <button type="button" onClick={() => onSelectEntity?.(io.id)}>
                        {io.data.channel} ← {io.data.port_ref}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>

      <footer className="inspectorStickyFooter inline" aria-label="Inspector status footer">
        <span className="revBadge" data-status={valStatus}>
          {repairRating ? 'Failure mode ID only' : readOnly
            ? 'READ-ONLY'
            : valStatus === 'pending'
              ? `Validating v${project.version}…`
              : valStatus === 'cancelled'
                ? 'Validation cancelled'
                : `Auto-applied · v${project.version}`}
        </span>
        <span />
        {!readOnly && !isMulti && isDirtyFile && onRevertEntity && (
          <button
            type="button"
            className="footerRevertBtn"
            aria-label="Revert object"
            title="Revert this object to saved disk state"
            onClick={() => onRevertEntity(primary.id)}
          >
            <RotateCcw size={12} /> Revert
          </button>
        )}
      </footer>
    </div>
  );
}
