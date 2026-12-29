import { useId } from "react";
import type { DiagnosticRole } from "@arction/ui";
import { FieldHeader } from "./authoringFields";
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
  const idPrefix = useId();
  const draft = decodeNodeDiagnosticsDraft(value);

  const update = (patch: Partial<NodeDiagnosticsDraft>) => {
    const next: NodeDiagnosticsDraft = { ...draft, ...patch };
    onChange(next.enabled ? JSON.stringify(next) : "");
  };

  const roleId = `${idPrefix}-diag-role`;
  const doipAddrId = `${idPrefix}-diag-doip-addr`;
  const doipActId = `${idPrefix}-diag-doip-act`;
  const cantpPhysId = `${idPrefix}-diag-cantp-phys`;
  const cantpFuncId = `${idPrefix}-diag-cantp-func`;
  const cantpRespId = `${idPrefix}-diag-cantp-resp`;
  const udsServicesId = `${idPrefix}-diag-uds-services`;
  const udsSessionsId = `${idPrefix}-diag-uds-sessions`;
  const udsSecurityId = `${idPrefix}-diag-uds-security`;
  const reprogImageId = `${idPrefix}-diag-reprog-image`;
  const reprogMaxTimeId = `${idPrefix}-diag-reprog-max-time`;

  return (
    <fieldset className="arction-subitems" disabled={busy}>
      <legend>Vehicle Diagnostics</legend>
      <div className="arction-checkbox-list">
        <label>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => update({ enabled: e.currentTarget.checked })}
          />
          <span>Enable Vehicle Diagnostics</span>
        </label>
      </div>

      {draft.enabled && (
        <div className="arction-authoring-form">
          <div className="arction-authoring-field" data-yaml-key="role">
            <FieldHeader
              label="Diagnostic Role"
              yamlKey="role"
              yamlPath="diagnostics.role"
              required
              htmlFor={roleId}
            />
            <select
              id={roleId}
              value={draft.role}
              onChange={(e) => {
                const nextRole = e.currentTarget.value as DiagnosticRole;
                if (nextRole === "tester") {
                  update({
                    role: nextRole,
                    reprogrammingImageMb: "",
                    reprogrammingMaxTimeMin: "",
                  });
                } else {
                  update({ role: nextRole });
                }
              }}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <div className="arction-authoring-field" data-yaml-key="logical_address">
            <FieldHeader
              label="DoIP Logical Address"
              yamlKey="logical_address"
              yamlPath="diagnostics.doip.logical_address"
              htmlFor={doipAddrId}
            />
            <input
              id={doipAddrId}
              type="text"
              placeholder="e.g. 0x0100"
              value={draft.doipLogicalAddress}
              onChange={(e) => update({ doipLogicalAddress: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field" data-yaml-key="routing_activation">
            <FieldHeader
              label="DoIP Routing Activation"
              yamlKey="routing_activation"
              yamlPath="diagnostics.doip.routing_activation"
              htmlFor={doipActId}
            />
            <input
              id={doipActId}
              type="text"
              placeholder="default, central_security"
              value={draft.doipRoutingActivation}
              onChange={(e) => update({ doipRoutingActivation: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field" data-yaml-key="physical_request_id">
            <FieldHeader
              label="CAN-TP Physical Request ID"
              yamlKey="physical_request_id"
              yamlPath="diagnostics.cantp.physical_request_id"
              htmlFor={cantpPhysId}
            />
            <input
              id={cantpPhysId}
              type="text"
              placeholder="e.g. 0x710"
              value={draft.cantpPhysicalRequestId}
              onChange={(e) => update({ cantpPhysicalRequestId: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field" data-yaml-key="functional_request_id">
            <FieldHeader
              label="CAN-TP Functional Request ID"
              yamlKey="functional_request_id"
              yamlPath="diagnostics.cantp.functional_request_id"
              htmlFor={cantpFuncId}
            />
            <input
              id={cantpFuncId}
              type="text"
              placeholder="e.g. 0x7DF"
              value={draft.cantpFunctionalRequestId}
              onChange={(e) => update({ cantpFunctionalRequestId: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field" data-yaml-key="response_id">
            <FieldHeader
              label="CAN-TP Response ID"
              yamlKey="response_id"
              yamlPath="diagnostics.cantp.response_id"
              htmlFor={cantpRespId}
            />
            <input
              id={cantpRespId}
              type="text"
              placeholder="e.g. 0x718"
              value={draft.cantpResponseId}
              onChange={(e) => update({ cantpResponseId: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field" data-yaml-key="services">
            <FieldHeader
              label="UDS Services"
              yamlKey="services"
              yamlPath="diagnostics.uds.services"
              htmlFor={udsServicesId}
            />
            <input
              id={udsServicesId}
              type="text"
              placeholder="0x10, 0x22, 0x27, 0x3E"
              value={draft.udsServices}
              onChange={(e) => update({ udsServices: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field" data-yaml-key="sessions">
            <FieldHeader
              label="UDS Sessions"
              yamlKey="sessions"
              yamlPath="diagnostics.uds.sessions"
              htmlFor={udsSessionsId}
            />
            <input
              id={udsSessionsId}
              type="text"
              placeholder="default, extended, programming"
              value={draft.udsSessions}
              onChange={(e) => update({ udsSessions: e.currentTarget.value })}
            />
          </div>

          <div className="arction-authoring-field" data-yaml-key="security_levels">
            <FieldHeader
              label="UDS Security Levels"
              yamlKey="security_levels"
              yamlPath="diagnostics.uds.security_levels"
              htmlFor={udsSecurityId}
            />
            <input
              id={udsSecurityId}
              type="text"
              placeholder="level_1, programming"
              value={draft.udsSecurityLevels}
              onChange={(e) => update({ udsSecurityLevels: e.currentTarget.value })}
            />
          </div>

          {draft.role !== "tester" && (
            <>
              <div className="arction-authoring-field" data-yaml-key="image_mb">
                <FieldHeader
                  label="Reprogramming Image Size (MB)"
                  yamlKey="image_mb"
                  yamlPath="diagnostics.reprogramming.image_mb"
                  htmlFor={reprogImageId}
                />
                <input
                  id={reprogImageId}
                  type="number"
                  step="any"
                  min="0"
                  placeholder="e.g. 512"
                  value={draft.reprogrammingImageMb}
                  onChange={(e) =>
                    update({ reprogrammingImageMb: e.currentTarget.value })
                  }
                />
              </div>

              <div className="arction-authoring-field" data-yaml-key="max_time_min">
                <FieldHeader
                  label="Max Reprogramming Time (min)"
                  yamlKey="max_time_min"
                  yamlPath="diagnostics.reprogramming.max_time_min"
                  htmlFor={reprogMaxTimeId}
                />
                <input
                  id={reprogMaxTimeId}
                  type="number"
                  step="any"
                  min="0"
                  placeholder="e.g. 10"
                  value={draft.reprogrammingMaxTimeMin}
                  onChange={(e) =>
                    update({ reprogrammingMaxTimeMin: e.currentTarget.value })
                  }
                />
              </div>
            </>
          )}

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
