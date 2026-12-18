import { ArrowLeftRight, Cable } from 'lucide-react';
import type { Row } from './model';
import { caption } from './authoring';
import { ethernet, type domains, type Filters, type NetworkProjection } from './networkViews';
import './networkBar.css';

export const displayDefaults = { showIds: false, showSpeed: true, showPorts: true };
export function NetworkBar({
  physical,
  filters,
  setFilters,
  display,
  setDisplay,
  projection,
  selected,
  map,
  jump,
  connect,
  manageNodes,
  pick,
}: {
  physical: boolean;
  filters: Filters;
  setFilters: (next: Filters) => void;
  display: typeof displayDefaults;
  setDisplay: (next: typeof displayDefaults) => void;
  projection: NetworkProjection;
  selected: string;
  map: ReturnType<typeof domains>;
  jump: (domain?: Row, link?: string) => void;
  connect?: () => void;
  manageNodes?: () => void;
  pick: (id: string) => void;
}) {
  const { active, related, matching } = projection;
  const domain =
    active ??
    related.find((r) => r.id === selected) ??
    (related.length === 1 ? related[0] : undefined);
  const scope = domain && map.get(domain.id);
  const links = projection.cables.filter((r) => scope?.physical.has(r.id));
  return (
    <div className="network-bar">
      <div className="inline">
        <select
          aria-label="Protocol"
          value={filters.protocol}
          onChange={(e) => setFilters({ network: '', protocol: e.target.value })}
        >
          <option value="">All protocols</option>
          <option value={ethernet}>Ethernet</option>
          <option value="CAN">CAN</option>
          <option value="CAN_FD">CAN FD</option>
          <option value="LIN">LIN</option>
        </select>
        <select
          aria-label="Network filter"
          value={active?.id ?? ''}
          onChange={(e) => setFilters({ ...filters, network: e.target.value })}
        >
          <option value="">All networks</option>
          {matching.map((row) => (
            <option key={row.id} value={row.id}>
              {caption(row)}
              {row.data.vlan_id ? ' · VLAN ' + row.data.vlan_id : ''}
            </option>
          ))}
        </select>
        {connect && (
          <button onClick={connect}>
            <Cable size={14} />
            Connect Ethernet
          </button>
        )}
        {manageNodes && (
          <button type="button" onClick={manageNodes}>
            Manage Bus Nodes
          </button>
        )}
        <button onClick={() => jump(domain)}>
          <ArrowLeftRight size={14} />
          {physical ? 'Show logical' : 'Show physical'}
        </button>
      </div>
      {physical && (
        <div className="inline display-options">
          {(['showPorts', 'showSpeed', 'showIds'] as const).map((key, i) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={display[key]}
                onChange={(e) => setDisplay({ ...display, [key]: e.target.checked })}
              />
              {['Port names', 'Speed', 'IDs'][i]}
            </label>
          ))}
        </div>
      )}
      {domain && scope ? (
        <div className="network-info">
          <button onClick={() => pick(domain.id)}>{caption(domain)}</button>
          {domain.data.vlan_id && 'VLAN ' + domain.data.vlan_id + ' · '}
          {scope.members.length} members
          {domain.data.bus_type === ethernet &&
            (scope.mapped ? (
              <>
                {' '}
                · {links.length} physical {links.length === 1 ? 'link' : 'links'}
                {!!links.length && (
                  <select
                    aria-label="Locate physical link"
                    value={links.some((link) => link.id === selected) ? selected : ''}
                    onChange={(event) => {
                      const id = event.target.value;
                      if (!id) return pick(domain.id);
                      if (physical) pick(id);
                      else jump(domain, id);
                    }}
                  >
                    <option value="">Locate cable…</option>
                    {links.map((link) => (
                      <option key={link.id} value={link.id}>
                        {caption(link)}
                        {display.showIds ? ' · ' + link.id : ''}
                      </option>
                    ))}
                  </select>
                )}
              </>
            ) : scope.physicalStage
              ? ' · No mapped physical path'
              : ' · Physical reachability not assessed')}
        </div>
      ) : (
        related.length > 1 && (
          <div className="network-info">
            Related networks{' '}
            {related.map((row) => (
              <button key={row.id} onClick={() => setFilters({ protocol: '', network: row.id })}>
                {caption(row)}
              </button>
            ))}
          </div>
        )
      )}
    </div>
  );
}
