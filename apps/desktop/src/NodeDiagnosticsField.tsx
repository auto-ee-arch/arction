import type { DiagnosticRole } from "@arction/ui";
import {
  decodeNodeDiagnosticsDraft,
  type DiagnosticsLiveHints,
  type NodeDiagnosticsDraft,
} from "./diagnosticsHints";

interface Props {
  value: string;
  busy?: boolean;
  hints: DiagnosticsLiveHints;
  onChange: (raw: string) => void;
}

const ROLES: DiagnosticRole[] = ["tester", "gateway", "edge", "node"];

export function NodeDiagnosticsField({ value, busy, hints, onChange }: Props) {
  const draft = decodeNodeDiagnosticsDraft(value);

  const update = (patch: Partial<NodeDiagnosticsDraft>) => {
    const next: NodeDiagnosticsDraft = { ...draft, ...patch };
    onChange(next.enabled ? JSON.stringify(next) : "");
  };

  return (
    <fieldset className="arction-subitems" disabled={busy}>
      <legend>Vehicle Diagnostics</legend>
      <label className="arction-authoring-checkbox">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => update({ enabled: e.currentTarget.checked })}
        />
        <span>Enable Vehicle Diagnostics</span>
      </label>

      {draft.enabled && (
        <div className="arction-diagnostics-fields">
          <div className="arction-authoring-field">
            <label htmlFor="diag-role">Diagnostic Role</label>
            <select
              id="diag-role"
              value={draft.role}
              onChange={(e) => update({ role: e.currentTarget.value as DiagnosticRole })}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-doip-addr">DoIP Logical Address</label>
            <input
              id="diag-doip-addr"
              type="text"
              placeholder="e.g. 0x0100"
              value={draft.doipLogicalAddress}
              onChange={(e) => update({ doipLogicalAddress: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-doip-act">DoIP Routing Activation</label>
            <input
              id="diag-doip-act"
              type="text"
              placeholder="default, central_security"
              value={draft.doipRoutingActivation}
              onChange={(e) => update({ doipRoutingActivation: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-cantp-phys">CAN-TP Physical Request ID</label>
            <input
              id="diag-cantp-phys"
              type="text"
              placeholder="e.g. 0x710"
              value={draft.cantpPhysicalRequestId}
              onChange={(e) => update({ cantpPhysicalRequestId: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-cantp-func">CAN-TP Functional Request ID</label>
            <input
              id="diag-cantp-func"
              type="text"
              placeholder="e.g. 0x7DF"
              value={draft.cantpFunctionalRequestId}
              onChange={(e) => update({ cantpFunctionalRequestId: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-cantp-resp">CAN-TP Response ID</label>
            <input
              id="diag-cantp-resp"
              type="text"
              placeholder="e.g. 0x718"
              value={draft.cantpResponseId}
              onChange={(e) => update({ cantpResponseId: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-uds-services">UDS Services</label>
            <input
              id="diag-uds-services"
              type="text"
              placeholder="0x10, 0x22, 0x27, 0x3E"
              value={draft.udsServices}
              onChange={(e) => update({ udsServices: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-uds-sessions">UDS Sessions</label>
            <input
              id="diag-uds-sessions"
              type="text"
              placeholder="default, extended, programming"
              value={draft.udsSessions}
              onChange={(e) => update({ udsSessions: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field">
            <label htmlFor="diag-uds-security">UDS Security Levels</label>
            <input
              id="diag-uds-security"
              type="text"
              placeholder="level_1, programming"
              value={draft.udsSecurityLevels}
              onChange={(e) => update({ udsSecurityLevels: e.currentTarget.value })}
            />
          </div>

          {(hints.errors.length > 0 || hints.warnings.length > 0) && (
            <div
              className="arction-authoring-error"
              role="status"
              data-testid="diagnostics-live-hints"
            >
              {hints.errors.map((err, i) => (
                <div key={`err:${i}`}>{err}</div>
              ))}
              {hints.warnings.map((warn, i) => (
                <div key={`warn:${i}`}>{warn}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}
