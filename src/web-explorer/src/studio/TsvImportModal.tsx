import { useMemo, useState } from 'react';
import { AlertCircle, Check, ClipboardPaste, X } from 'lucide-react';
import type { Data, Row } from './model';
import {
  type ConflictPolicy,
  MATRIX_COLUMNS,
  type MatrixKind,
  inferColumnMap,
  parseTsv,
  planTsvImport,
} from './tsvImport';

export interface TsvImportModalProps {
  initialKind: MatrixKind;
  existingRows: readonly Row[];
  schemaVersion?: string;
  onCommitBatch: (rows: Data[]) => Promise<void>;
  onClose: () => void;
}

export function TsvImportModal({
  initialKind,
  existingRows,
  schemaVersion = '1.2',
  onCommitBatch,
  onClose,
}: TsvImportModalProps) {
  const [kind, setKind] = useState<MatrixKind>(initialKind);
  const [rawText, setRawText] = useState('');
  const [policy, setPolicy] = useState<ConflictPolicy>('update');
  const [customMap, setCustomMap] = useState<Record<number, string> | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const parsedHeaders = useMemo(() => parseTsv(rawText)[0] ?? [], [rawText]);
  const activeMap = useMemo(
    () => customMap ?? inferColumnMap(kind, parsedHeaders),
    [customMap, kind, parsedHeaders],
  );

  const plan = useMemo(
    () =>
      rawText.trim()
        ? planTsvImport(rawText, kind, existingRows, {
            policy,
            columnMap: activeMap,
            schemaVersion,
          })
        : null,
    [rawText, kind, existingRows, policy, activeMap, schemaVersion],
  );

  const commitRows = useMemo(() => {
    if (!plan) return [];
    return plan.actions
      .filter((a) => a.action !== 'skip')
      .map((a) =>
        a.action === 'create'
          ? { create: true, kind: a.kind, file: a.file, data: a.data }
          : { id: a.id, kind: a.kind, file: a.file, data: a.data },
      );
  }, [plan]);

  const canCommit = Boolean(plan && plan.errors.length === 0 && commitRows.length > 0 && !submitting);

  return (
    <div className="shade" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Import TSV Clipboard Data"
        className="modal tsvModal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="inline">
          <h2>
            <ClipboardPaste size={16} /> Import TSV Paste
          </h2>
          <span />
          <button type="button" aria-label="Close TSV import" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="tsvControls inline">
          <label>
            Target kind
            <select
              aria-label="Import target entity kind"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as MatrixKind);
                setCustomMap(null);
              }}
            >
              <option value="signals">Signals</option>
              <option value="frames">Frames</option>
              <option value="ecus">ECUs</option>
              <option value="software_allocations">Software Deployments</option>
            </select>
          </label>
          <label>
            Conflict policy
            <select
              aria-label="Conflict resolution policy"
              value={policy}
              onChange={(e) => setPolicy(e.target.value as ConflictPolicy)}
            >
              <option value="update">Update existing (idempotent)</option>
              <option value="skip">Skip existing</option>
              <option value="create">Create new only (error on conflict)</option>
            </select>
          </label>
        </div>

        <textarea
          aria-label="TSV clipboard input"
          className="tsvTextarea"
          rows={6}
          placeholder={`Paste tab-separated rows from Excel/Sheets (first row = headers, e.g. ${MATRIX_COLUMNS[kind].slice(0, 5).join('\\t')})…`}
          value={rawText}
          onChange={(e) => {
            setRawText(e.target.value);
            setCustomMap(null);
          }}
        />

        {parsedHeaders.length > 0 && (
          <div className="tsvColumnMapping">
            <strong>Column Mapping</strong>
            <div className="tsvMapGrid">
              {parsedHeaders.map((header, idx) => (
                <label key={`${idx}-${header}`}>
                  <span>{header || `Col ${idx + 1}`}</span>
                  <select
                    aria-label={`Map column ${header || idx + 1}`}
                    value={activeMap[idx] ?? ''}
                    onChange={(e) =>
                      setCustomMap({
                        ...activeMap,
                        [idx]: e.target.value,
                      })
                    }
                  >
                    <option value="">(ignore)</option>
                    {[...MATRIX_COLUMNS[kind], ...(kind === 'frames' ? ['cycle_time_s'] : [])].map(
                      (col) => (
                        <option key={col} value={col}>
                          {col}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              ))}
            </div>
          </div>
        )}

        {plan && (
          <div className="tsvPreview">
            <div className="tsvSummaryBar inline">
              <span>Rows: {plan.summary.totalRows}</span>
              <span className="plus">+{plan.summary.createCount} create</span>
              <span>~{plan.summary.updateCount} update</span>
              <span>={plan.summary.skipCount} skip</span>
              {plan.summary.errorCount > 0 && (
                <span className="warning">
                  <AlertCircle size={13} /> {plan.summary.errorCount} error(s) — commit blocked
                </span>
              )}
            </div>

            {plan.errors.length > 0 && (
              <ul className="tsvErrors" role="alert" aria-label="TSV validation errors">
                {plan.errors.slice(0, 20).map((err, i) => (
                  <li key={i}>
                    <strong>Row {err.rowNumber}</strong>
                    {err.column ? ` [${err.column}]` : ''}: {err.reason}
                  </li>
                ))}
              </ul>
            )}

            {plan.actions.length > 0 && (
              <div className="tsvActionList">
                {plan.actions.slice(0, 25).map((act) => (
                  <div key={`${act.rowNumber}-${act.id}`} className="tsvActionRow">
                    <span className={`badge-${act.action}`}>{act.action.toUpperCase()}</span>
                    <code>{act.id}</code>
                    <span>{String(act.data.name || act.data.component_ref || '')}</span>
                    {act.conversions.length > 0 && (
                      <small className="tsvConversion">({act.conversions.join(', ')})</small>
                    )}
                  </div>
                ))}
                {plan.actions.length > 25 && (
                  <small>…and {plan.actions.length - 25} more row(s)</small>
                )}
              </div>
            )}
          </div>
        )}

        <footer className="inline">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <span />
          <button
            type="button"
            className="primary"
            disabled={!canCommit}
            onClick={async () => {
              if (!canCommit) return;
              setSubmitting(true);
              try {
                await onCommitBatch(commitRows);
                onClose();
              } finally {
                setSubmitting(false);
              }
            }}
          >
            <Check size={14} /> Commit {commitRows.length} change(s)
          </button>
        </footer>
      </div>
    </div>
  );
}
