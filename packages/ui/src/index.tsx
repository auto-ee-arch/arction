import { useMemo, useState } from "react";
import { BudgetDashboard } from "./BudgetDashboard";
import { CommunicationTopologyView } from "./CommunicationTopologyView";
import { statusBadgeClass } from "./format";
import { buildEntityIndex, filterEntities } from "./search";
import type { PagesModelBundle } from "./types";
import "./styles.css";

export * from "./types";
export * from "./format";
export * from "./search";
export * from "./communicationLayout";
export { BudgetDashboard } from "./BudgetDashboard";
export { CommunicationTopologyView } from "./CommunicationTopologyView";

export type ArctionShellMode = "readonly" | "desktop";

export interface ArctionShellProps {
  mode: ArctionShellMode;
  projectName?: string;
  model?: PagesModelBundle | null;
  loading?: boolean;
  error?: string | null;
}

export function ArctionShell({
  mode,
  projectName = "Architecture Project",
  model = null,
  loading = false,
  error = null,
}: ArctionShellProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDomain, setSelectedDomain] = useState("");
  const [selectedTeam, setSelectedTeam] = useState("");
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);

  const entityIndex = useMemo(
    () => (model ? buildEntityIndex(model) : []),
    [model],
  );

  const filterCriteria = useMemo(
    () => ({
      query: searchQuery,
      domainId: selectedDomain,
      teamId: selectedTeam,
    }),
    [searchQuery, selectedDomain, selectedTeam],
  );

  const filteredEntities = useMemo(
    () => filterEntities(entityIndex, filterCriteria),
    [entityIndex, filterCriteria],
  );

  const displayName = model?.project.name ?? projectName;
  const modeLabel = mode === "readonly" ? "Read-Only Viewer" : "Desktop IDE";

  if (!model) {
    return (
      <main className="arction-shell" data-arction-mode={mode}>
        <header className="arction-topbar">
          <div className="arction-topbar__brand">
            <h1>{displayName}</h1>
            <p className="arction-mode-pill">Mode: {modeLabel}</p>
          </div>
        </header>
        <div className="arction-empty-state">
          {loading ? (
            <p>Loading architecture model…</p>
          ) : error ? (
            <p role="alert">{error}</p>
          ) : (
            <p>No Architecture Project loaded.</p>
          )}
        </div>
      </main>
    );
  }

  const hasActiveFilter =
    searchQuery.trim().length > 0 ||
    selectedDomain.length > 0 ||
    selectedTeam.length > 0;

  return (
    <main className="arction-shell" data-arction-mode={mode}>
      <header className="arction-topbar">
        <div className="arction-topbar__brand">
          <h1>{displayName}</h1>
          <p className="arction-mode-pill">Mode: {modeLabel}</p>
        </div>

        <div className="arction-toolbar" role="region" aria-label="Search and Filters">
          <input
            type="search"
            aria-label="Search architecture"
            placeholder="Search nodes, networks, functions…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />

          <select
            aria-label="Domain Filter"
            value={selectedDomain}
            onChange={(e) => setSelectedDomain(e.target.value)}
          >
            <option value="">All Domains</option>
            {model.model.domains.map((dom) => (
              <option key={dom.id} value={dom.id}>
                {dom.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Team Filter"
            value={selectedTeam}
            onChange={(e) => setSelectedTeam(e.target.value)}
          >
            <option value="">All Teams</option>
            {model.model.teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>

          {hasActiveFilter && (
            <button
              type="button"
              className="arction-clear-btn"
              onClick={() => {
                setSearchQuery("");
                setSelectedDomain("");
                setSelectedTeam("");
              }}
            >
              Reset Filters
            </button>
          )}
        </div>
      </header>

      <div className="arction-workspace">
        <aside className="arction-sidebar" aria-label="Architecture Explorer">
          <h2>
            Elements ({filteredEntities.length} / {entityIndex.length})
          </h2>
          <ul className="arction-results-list" data-testid="search-results">
            {filteredEntities.map((item) => (
              <li
                key={`${item.kind}-${item.id}`}
                className={`arction-result-item${
                  selectedEntityId === item.id ? " arction-result-item--selected" : ""
                }`}
                data-entity-id={item.id}
              >
                <button
                  type="button"
                  className="arction-result-item__btn"
                  aria-pressed={selectedEntityId === item.id}
                  onClick={() =>
                    setSelectedEntityId((prev) => (prev === item.id ? null : item.id))
                  }
                >
                  <div className="arction-result-item__head">
                    <span className="arction-result-item__name">{item.name}</span>
                    {item.status && (
                      <span className={statusBadgeClass(item.status)}>
                        {item.status}
                      </span>
                    )}
                  </div>
                  <div className="arction-result-item__meta">
                    <span className="arction-mono">{item.id}</span>
                    <span>{item.kind}</span>
                    {item.domain && <span>{item.domain}</span>}
                    {item.owner && <span>{item.owner}</span>}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        <section className="arction-canvas-area" aria-label="Architecture Diagram">
          <div className="arction-view-bar">
            <span className="arction-view-tab">Communication Topology</span>
            <span className="arction-muted">
              {model.model.nodes.length} Nodes · {model.model.networks.length} Networks ·{" "}
              {model.model.links.length} Links
            </span>
          </div>
          <CommunicationTopologyView
            model={model}
            filter={filterCriteria}
            selectedEntityId={selectedEntityId}
            readonly={mode === "readonly"}
            onSelectEntity={setSelectedEntityId}
          />
        </section>

        <BudgetDashboard model={model} />
      </div>
    </main>
  );
}
