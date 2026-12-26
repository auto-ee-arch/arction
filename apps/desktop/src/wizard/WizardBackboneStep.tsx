import type { Dispatch, SetStateAction } from "react";
import type { NodeKind } from "@arction/ui";
import {
  BUS_NETWORK_TECHNOLOGY_OPTIONS,
  NODE_KIND_OPTIONS,
} from "../communicationCatalog";
import {
  isNonComputeNodeKind,
  type InitWizardState,
  type WizardNetworkDraft,
  type WizardNodeDraft,
  type WizardPowerRailDraft,
} from "../initWizardState";

export interface WizardBackboneStepProps {
  state: InitWizardState;
  setState: Dispatch<SetStateAction<InitWizardState>>;
}

function DomainSelect({
  ariaLabel,
  value,
  domains,
  onChange,
}: {
  ariaLabel: string;
  value: string;
  domains: InitWizardState["domains"];
  onChange: (domain: string) => void;
}) {
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">(none)</option>
      {domains.map((d, dIdx) => (
        <option key={`${d.id}-${dIdx}`} value={d.id}>
          {d.name || d.id} ({d.id})
        </option>
      ))}
    </select>
  );
}

export function WizardBackboneStep({
  state,
  setState,
}: WizardBackboneStepProps) {
  const patchNode = (idx: number, patch: Partial<WizardNodeDraft>) =>
    setState((prev) => ({
      ...prev,
      backboneCustomized: true,
      nodes: prev.nodes.map((n, i) => (i === idx ? { ...n, ...patch } : n)),
    }));

  const handleNodeKindChange = (idx: number, nextKind: NodeKind) => {
    setState((prev) => ({
      ...prev,
      backboneCustomized: true,
      nodes: prev.nodes.map((n, i) => {
        if (i !== idx) return n;
        if (isNonComputeNodeKind(nextKind)) {
          return {
            ...n,
            kind: nextKind,
            cpu_cores: "",
            ram_mb: "",
            flash_mb: "",
          };
        }
        const hadNoCompute =
          !n.cpu_cores.trim() && !n.ram_mb.trim() && !n.flash_mb.trim();
        return {
          ...n,
          kind: nextKind,
          ...(hadNoCompute
            ? { cpu_cores: "2", ram_mb: "512", flash_mb: "2048" }
            : {}),
        };
      }),
    }));
  };

  const patchNetwork = (idx: number, patch: Partial<WizardNetworkDraft>) =>
    setState((prev) => ({
      ...prev,
      backboneCustomized: true,
      networks: prev.networks.map((n, i) => (i === idx ? { ...n, ...patch } : n)),
    }));

  const patchPowerRail = (idx: number, patch: Partial<WizardPowerRailDraft>) =>
    setState((prev) => ({
      ...prev,
      backboneCustomized: true,
      powerRails: prev.powerRails.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
    }));

  return (
    <div className="arction-wizard-section">
      <p className="arction-muted">
        {state.template === "blank"
          ? "Optional — skip this step to start with an empty physical layer, or add initial top-level Nodes, Bus Networks, or PowerRails below. Relations and LogicalFunctions are authored on the interactive canvas."
          : "Review or customize the starter physical backbone (top-level Nodes, Bus Networks, and PowerRails). Starter Links, PowerChannels, and LogicalFunctions are wired automatically when creating a Minimal project."}
      </p>

      <div className="arction-wizard-subheading">
        <h4>Nodes</h4>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--sm"
          onClick={() =>
            setState((prev) => ({
              ...prev,
              backboneCustomized: true,
              nodes: [
                ...prev.nodes,
                {
                  id: `node-${prev.nodes.length + 1}`,
                  name: `Node ${prev.nodes.length + 1}`,
                  kind: "ecu",
                  domain: prev.domains[0]?.id ?? "",
                  voltage_v: "12",
                  cpu_cores: "2",
                  ram_mb: "512",
                  flash_mb: "2048",
                  power_scale: 0.4,
                },
              ],
            }))
          }
        >
          + Add Node
        </button>
      </div>
      {state.nodes.length > 0 && (
        <div className="arction-wizard-item-row arction-wizard-item-row--backbone arction-wizard-col-headers">
          <span>ID</span>
          <span>Name</span>
          <span>Kind</span>
          <span>Domain</span>
          <span>Voltage (V)</span>
          <span aria-hidden="true" />
        </div>
      )}
      {state.nodes.map((node, idx) => (
        <div
          key={idx}
          className="arction-wizard-item-row arction-wizard-item-row--backbone"
        >
          <input
            aria-label={`Node ${idx + 1} ID`}
            placeholder="node-ccu"
            value={node.id}
            onChange={(e) => patchNode(idx, { id: e.target.value })}
          />
          <input
            aria-label={`Node ${idx + 1} Name`}
            placeholder="Central Compute Unit"
            value={node.name}
            onChange={(e) => patchNode(idx, { name: e.target.value })}
          />
          <select
            aria-label={`Node ${idx + 1} Kind`}
            value={node.kind}
            onChange={(e) =>
              handleNodeKindChange(idx, e.target.value as NodeKind)
            }
          >
            {NODE_KIND_OPTIONS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <DomainSelect
            ariaLabel={`Node ${idx + 1} Domain`}
            value={node.domain}
            domains={state.domains}
            onChange={(domain) => patchNode(idx, { domain })}
          />
          <div className="arction-wizard-unit-field">
            <input
              type="number"
              aria-label={`Node ${idx + 1} Voltage (V)`}
              placeholder="12"
              value={node.voltage_v}
              onChange={(e) => patchNode(idx, { voltage_v: e.target.value })}
            />
            <span className="arction-wizard-unit-tag" aria-hidden="true">
              V
            </span>
          </div>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            onClick={() =>
              setState((prev) => ({
                ...prev,
                backboneCustomized: true,
                nodes: prev.nodes.filter((_, i) => i !== idx),
              }))
            }
          >
            Remove
          </button>
        </div>
      ))}

      <div className="arction-wizard-subheading">
        <h4>Networks (Bus)</h4>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--sm"
          onClick={() =>
            setState((prev) => ({
              ...prev,
              backboneCustomized: true,
              networks: [
                ...prev.networks,
                {
                  id: `net-bus-${prev.networks.length + 1}`,
                  name: `Bus Network ${prev.networks.length + 1}`,
                  technology: "can_fd",
                  max_bandwidth_mbps: "5",
                  domain: prev.domains[0]?.id ?? "",
                },
              ],
            }))
          }
        >
          + Add Bus Network
        </button>
      </div>
      <p className="arction-muted">
        Only shared bus networks (CAN-FD, CAN, LIN, FlexRay) need a Network; Ethernet connects directly between Node/Switch ports via Links.
      </p>
      {state.networks.length > 0 && (
        <div className="arction-wizard-item-row arction-wizard-item-row--backbone arction-wizard-col-headers">
          <span>ID</span>
          <span>Name</span>
          <span>Technology</span>
          <span>Domain</span>
          <span>Max Bandwidth (Mbps)</span>
          <span aria-hidden="true" />
        </div>
      )}
      {state.networks.map((net, idx) => (
        <div
          key={idx}
          className="arction-wizard-item-row arction-wizard-item-row--backbone"
        >
          <input
            aria-label={`Network ${idx + 1} ID`}
            placeholder="net-canfd-front"
            value={net.id}
            onChange={(e) => patchNetwork(idx, { id: e.target.value })}
          />
          <input
            aria-label={`Network ${idx + 1} Name`}
            placeholder="Front CAN-FD Bus"
            value={net.name}
            onChange={(e) => patchNetwork(idx, { name: e.target.value })}
          />
          <select
            aria-label={`Network ${idx + 1} Technology`}
            value={net.technology}
            onChange={(e) => patchNetwork(idx, { technology: e.target.value })}
          >
            {BUS_NETWORK_TECHNOLOGY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <DomainSelect
            ariaLabel={`Network ${idx + 1} Domain`}
            value={net.domain}
            domains={state.domains}
            onChange={(domain) => patchNetwork(idx, { domain })}
          />
          <div className="arction-wizard-unit-field">
            <input
              type="number"
              aria-label={`Network ${idx + 1} Max Bandwidth (Mbps)`}
              placeholder="5"
              value={net.max_bandwidth_mbps}
              onChange={(e) => patchNetwork(idx, { max_bandwidth_mbps: e.target.value })}
            />
            <span className="arction-wizard-unit-tag" aria-hidden="true">
              Mbps
            </span>
          </div>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            onClick={() =>
              setState((prev) => ({
                ...prev,
                backboneCustomized: true,
                networks: prev.networks.filter((_, i) => i !== idx),
              }))
            }
          >
            Remove
          </button>
        </div>
      ))}

      <div className="arction-wizard-subheading">
        <h4>PowerRails</h4>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--sm"
          onClick={() =>
            setState((prev) => ({
              ...prev,
              backboneCustomized: true,
              powerRails: [
                ...prev.powerRails,
                {
                  id: `rail-${prev.powerRails.length + 1}`,
                  name: `PowerRail ${prev.powerRails.length + 1}`,
                  voltage_v: "12",
                  max_current_a: "100",
                  max_power_w: "",
                  domain: prev.domains[0]?.id ?? "",
                },
              ],
            }))
          }
        >
          + Add PowerRail
        </button>
      </div>
      {state.powerRails.length > 0 && (
        <div className="arction-wizard-item-row arction-wizard-item-row--backbone arction-wizard-col-headers">
          <span>ID</span>
          <span>Name</span>
          <span>Domain</span>
          <span>Voltage (V)</span>
          <span>Max Current (A)</span>
          <span aria-hidden="true" />
        </div>
      )}
      {state.powerRails.map((rail, idx) => (
        <div
          key={idx}
          className="arction-wizard-item-row arction-wizard-item-row--backbone"
        >
          <input
            aria-label={`PowerRail ${idx + 1} ID`}
            placeholder="rail-12v"
            value={rail.id}
            onChange={(e) => patchPowerRail(idx, { id: e.target.value })}
          />
          <input
            aria-label={`PowerRail ${idx + 1} Name`}
            placeholder="12V Primary Rail"
            value={rail.name}
            onChange={(e) => patchPowerRail(idx, { name: e.target.value })}
          />
          <DomainSelect
            ariaLabel={`PowerRail ${idx + 1} Domain`}
            value={rail.domain}
            domains={state.domains}
            onChange={(domain) => patchPowerRail(idx, { domain })}
          />
          <div className="arction-wizard-unit-field">
            <input
              type="number"
              aria-label={`PowerRail ${idx + 1} Voltage (V)`}
              placeholder="12"
              value={rail.voltage_v}
              onChange={(e) => patchPowerRail(idx, { voltage_v: e.target.value })}
            />
            <span className="arction-wizard-unit-tag" aria-hidden="true">
              V
            </span>
          </div>
          <div className="arction-wizard-unit-field">
            <input
              type="number"
              aria-label={`PowerRail ${idx + 1} Max Current (A)`}
              placeholder="100"
              value={rail.max_current_a}
              onChange={(e) => patchPowerRail(idx, { max_current_a: e.target.value })}
            />
            <span className="arction-wizard-unit-tag" aria-hidden="true">
              A
            </span>
          </div>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            onClick={() =>
              setState((prev) => ({
                ...prev,
                backboneCustomized: true,
                powerRails: prev.powerRails.filter((_, i) => i !== idx),
              }))
            }
          >
            Remove
          </button>
        </div>
      ))}
    </div>
  );
}
