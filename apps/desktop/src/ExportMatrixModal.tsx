import type { PagesModelBundle } from "@arction/ui";
import { useEffect, useState, type FormEvent } from "react";
import {
  formatDesktopError,
  type DesktopBackend,
  type MatrixExportFormat,
  type MatrixExportResponse,
} from "./ipc";

export interface ExportMatrixModalProps {
  model: PagesModelBundle;
  backend: DesktopBackend;
  onClose: () => void;
}

const FORMAT_OPTIONS: Array<{ value: MatrixExportFormat; label: string; filename?: string }> = [
  { value: "csv", label: "CSV (.csv)", filename: "communication-matrix.csv" },
  { value: "xlsx", label: "Excel Workbook (.xlsx — multi-sheet)", filename: "communication-matrix.xlsx" },
  { value: "html", label: "Self-Contained HTML (.html)", filename: "communication-matrix.html" },
  { value: "dbc", label: "CAN / CAN-FD Database (.dbc)" },
  { value: "ldf", label: "LIN Description File (.ldf)" },
];

function replaceMatrixExtension(currentPath: string, nextFormat: MatrixExportFormat): string {
  const trimmed = currentPath.trim();
  if (!trimmed) return "";
  if (/\.(csv|xlsx|html)$/i.test(trimmed)) {
    return trimmed.replace(/\.(csv|xlsx|html)$/i, `.${nextFormat}`);
  }
  return trimmed;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ExportMatrixModal({ model, backend, onClose }: ExportMatrixModalProps) {
  const [format, setFormat] = useState<MatrixExportFormat>("csv");
  const [network, setNetwork] = useState<string>("");
  const [outputPath, setOutputPath] = useState<string>("");
  const [exporting, setExporting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MatrixExportResponse | null>(null);

  const perBus = format === "dbc" || format === "ldf";
  const directory = perBus && !network;
  const networks = model.model.networks.filter((net) =>
    !perBus || model.model.frames?.some((frame) =>
      frame.network === net.id && (format === "dbc" ? "can_id" in frame : "frame_id" in frame),
    ),
  );
  const defaultFilename = perBus
    ? (network ? `${network}.${format}` : undefined)
    : FORMAT_OPTIONS.find((opt) => opt.value === format)?.filename;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !exporting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [exporting, onClose]);

  function handleFormatChange(nextFormat: MatrixExportFormat) {
    setFormat(nextFormat);
    if (perBus || nextFormat === "dbc" || nextFormat === "ldf") {
      setNetwork("");
      setOutputPath("");
    } else {
      setOutputPath((prev) => replaceMatrixExtension(prev, nextFormat));
    }
    setError(null);
    setResult(null);
  }

  async function handleBrowse() {
    setError(null);
    try {
      const picked = await backend.pickMatrixExportPath(format, defaultFilename);
      if (picked) {
        setOutputPath(picked);
        setResult(null);
      }
    } catch (err) {
      setError(formatDesktopError(err).message);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setResult(null);

    let targetPath = outputPath.trim();
    if (!targetPath) {
      try {
        const picked = await backend.pickMatrixExportPath(format, defaultFilename);
        if (!picked) {
          return;
        }
        targetPath = picked;
        setOutputPath(picked);
      } catch (err) {
        setError(formatDesktopError(err).message);
        return;
      }
    }

    setExporting(true);
    try {
      const response = await backend.exportMatrix(format, targetPath, network || null);
      setResult(response);
    } catch (err) {
      setError(formatDesktopError(err).message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div
      className="arction-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !exporting) onClose();
      }}
    >
      <div
        className="arction-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Export Communication Matrix"
        data-testid="export-matrix-modal"
      >
        <div className="arction-modal__header">
          <div>
            <h3>Export Communication Matrix</h3>
            <div className="arction-modal__subtitle">
              Derived export-only deliverable (never written into project YAML).
            </div>
          </div>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            disabled={exporting}
            onClick={onClose}
          >
            Close
          </button>
        </div>

        <form className="arction-authoring-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="arction-authoring-field">
            <label className="arction-authoring-field__label" htmlFor="export-matrix-format">
              Format
            </label>
            <select
              id="export-matrix-format"
              value={format}
              disabled={exporting}
              onChange={(e) => handleFormatChange(e.target.value as MatrixExportFormat)}
            >
              {FORMAT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="arction-authoring-field">
            <label className="arction-authoring-field__label" htmlFor="export-matrix-network">
              Network Scope
            </label>
            <select
              id="export-matrix-network"
              value={network}
              disabled={exporting}
              onChange={(e) => {
                if (perBus) setOutputPath("");
                setError(null);
                setNetwork(e.target.value);
                setResult(null);
              }}
            >
              <option value="">{perBus ? "All matching buses" : "All Networks"}</option>
              {networks.map((net) => (
                <option key={net.id} value={net.id}>
                  {net.name} ({net.id})
                </option>
              ))}
            </select>
          </div>

          <div className="arction-authoring-field">
            <label className="arction-authoring-field__label" htmlFor="export-matrix-path">
              {directory ? "Output Directory" : "Save Path"}
            </label>
            <div className="arction-wizard-row-inline">
              <input
                id="export-matrix-path"
                className="arction-wizard-grow"
                type="text"
                placeholder={directory ? "One file per bus" : defaultFilename}
                value={outputPath}
                disabled={exporting}
                onChange={(e) => {
                  setOutputPath(e.target.value);
                  setError(null);
                  setResult(null);
                }}
              />
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                disabled={exporting}
                onClick={() => void handleBrowse()}
              >
                Browse…
              </button>
            </div>
          </div>

          {perBus && !networks.length && (
            <div role="status">No matching buses with frames.</div>
          )}

          {error && (
            <div className="arction-authoring-error" role="alert">
              {error}
            </div>
          )}

          {result && (
            <div className="arction-authoring-success" role="status" data-testid="export-matrix-success">
              Exported {result.format.toUpperCase()} ({formatByteSize(result.bytes_written)}) to{" "}
              <code>{result.output_path}</code>.
            </div>
          )}

          <div className="arction-authoring-form__actions">
            <button
              type="submit"
              className="arction-desktop-btn"
              disabled={exporting || (perBus && !networks.length)}
            >
              {exporting ? "Exporting…" : "Export"}
            </button>
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={exporting}
              onClick={onClose}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
