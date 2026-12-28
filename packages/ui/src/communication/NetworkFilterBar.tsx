import type { ReactNode } from "react";
import type { CheckStatus, NetworkTopology } from "../types";

export interface NetworkFilterItem {
  id: string;
  name: string;
  topology: NetworkTopology;
  ethernet: boolean;
  status: CheckStatus;
}

export interface NetworkFilterBarProps {
  children?: ReactNode;
  networks: NetworkFilterItem[];
  selectedNetworkIds: string[];
  onClearSelection: () => void;
  onToggleNetwork: (networkId: string) => void;
}

export function NetworkFilterBar({
  children,
  networks,
  selectedNetworkIds,
  onClearSelection,
  onToggleNetwork,
}: NetworkFilterBarProps) {
  if (networks.length === 0) {
    return <div className="arction-subbar">{children}</div>;
  }

  return (
    <div
      className="arction-subbar arction-network-filter-bar"
      role="region"
      aria-label="Network Filter"
      data-testid="network-filter-bar"
    >
      <span className="arction-inline-label">Networks</span>
      <button
        type="button"
        className={`arction-filter-chip${
          selectedNetworkIds.length === 0 ? " arction-filter-chip--active" : ""
        }`}
        aria-pressed={selectedNetworkIds.length === 0}
        onClick={onClearSelection}
      >
        All ({networks.length})
      </button>
      {children}
      {networks.map((net) => {
        const isSelected = selectedNetworkIds.includes(net.id);
        const topoTag = net.ethernet ? "Ethernet" :
          net.topology === "bus"
            ? "Bus"
            : net.topology === "switched"
              ? "Switched"
              : "P2P";
        return (
          <button
            key={net.id}
            type="button"
            className={`arction-filter-chip arction-filter-chip--${net.topology}${
              isSelected ? " arction-filter-chip--active" : ""
            }`}
            aria-pressed={isSelected}
            data-network-filter-id={net.id}
            onClick={() => onToggleNetwork(net.id)}
          >
            <span className={`arction-status-dot arction-status-dot--${net.status}`} />
            <span>{net.name}</span>
            <span className="arction-filter-chip__tag">{topoTag}</span>
          </button>
        );
      })}
    </div>
  );
}
