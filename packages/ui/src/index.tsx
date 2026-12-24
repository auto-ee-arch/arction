import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AllocationLoadView } from "./AllocationLoadView";
import { BudgetDashboard } from "./BudgetDashboard";
import { CommunicationTopologyView } from "./CommunicationTopologyView";
import { ElementExplorer } from "./ElementExplorer";
import { EntityInspectorDrawer } from "./EntityInspectorDrawer";
import { LogicalInterfacesView } from "./LogicalInterfacesView";
import { PowerTopologyView } from "./PowerTopologyView";
import { buildEntityIndex, filterEntities } from "./search";
import { computeTraceabilityChain } from "./traceability";
import type { NodeLayout, PagesModelBundle } from "./types";
import arctionLogo from "./assets/arction-logo.png";
import "./styles.css";

export * from "./types";
export * from "./format";
export * from "./search";
export * from "./traceability";
export * from "./EdgeTooltip";
export * from "./communicationLayout";
export * from "./logicalLayout";
export * from "./powerLayout";
export * from "./allocationLayout";
export { AllocationLoadView } from "./AllocationLoadView";
export { BudgetDashboard } from "./BudgetDashboard";
export { CommunicationTopologyView } from "./CommunicationTopologyView";
export { ElementExplorer } from "./ElementExplorer";
export { EntityInspectorDrawer } from "./EntityInspectorDrawer";
export { LogicalInterfacesView } from "./LogicalInterfacesView";
export { PowerTopologyView } from "./PowerTopologyView";

export type ArctionShellMode = "readonly" | "desktop";
export type ArctionViewId = "logical" | "communication" | "power" | "allocation";

export interface CanvasConnectRequest {
  view: ArctionViewId;
  sourceId: string;
  targetId: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export interface InspectorAuthoringContext {
  model: PagesModelBundle;
  entityId: string;
  activePowerMode: string;
  onSelectEntity: (entityId: string | null) => void;
}

const VIEW_TABS: Array<{ id: ArctionViewId; label: string }> = [
  { id: "logical", label: "Logical Interfaces" },
  { id: "communication", label: "Communication Topology" },
  { id: "power", label: "Power Topology" },
  { id: "allocation", label: "Allocation & Load" },
];

export interface ArctionShellProps {
  mode: ArctionShellMode;
  projectName?: string;
  model?: PagesModelBundle | null;
  loading?: boolean;
  error?: string | null;
  initialView?: ArctionViewId;
  headerActions?: ReactNode;
  noticeBanner?: ReactNode;
  emptyState?: ReactNode;
  statusBar?: ReactNode;
  bottomPane?: ReactNode;
  selectedEntityId?: string | null;
  onSelectedEntityChange?: (entityId: string | null) => void;
  onActiveViewChange?: (view: ArctionViewId) => void;
  renderViewToolbarActions?: (view: ArctionViewId) => ReactNode;
  renderInspectorAuthoring?: (context: InspectorAuthoringContext) => ReactNode;
  onSaveNodeLayouts?: (
    view: ArctionViewId,
    updates: Record<string, NodeLayout>,
  ) => void;
  onCanvasConnect?: (request: CanvasConnectRequest) => void;
}

export function ArctionShell({
  mode,
  projectName = "Architecture Project",
  model = null,
  loading = false,
  error = null,
  initialView = "communication",
  headerActions,
  noticeBanner,
  emptyState,
  statusBar,
  bottomPane,
  selectedEntityId: controlledSelectedEntityId,
  onSelectedEntityChange,
  onActiveViewChange,
  renderViewToolbarActions,
  renderInspectorAuthoring,
  onSaveNodeLayouts,
  onCanvasConnect,
}: ArctionShellProps) {
  const [activeView, setActiveView] = useState<ArctionViewId>(initialView);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDomain, setSelectedDomain] = useState("");
  const [selectedTeam, setSelectedTeam] = useState("");
  const [uncontrolledSelectedEntityId, setUncontrolledSelectedEntityId] =
    useState<string | null>(null);
  const [selectedPowerMode, setSelectedPowerMode] = useState<string | null>(null);

  const isSelectionControlled = controlledSelectedEntityId !== undefined;
  const selectedEntityId = isSelectionControlled
    ? controlledSelectedEntityId
    : uncontrolledSelectedEntityId;

  const setSelectedEntityId = (nextId: string | null) => {
    if (!isSelectionControlled) {
      setUncontrolledSelectedEntityId(nextId);
    }
    onSelectedEntityChange?.(nextId);
  };

  const entityIndex = useMemo(
    () => (model ? buildEntityIndex(model) : []),
    [model],
  );

  const effectiveSelectedEntityId = useMemo(() => {
    if (!selectedEntityId || !model) {
      return null;
    }
    return entityIndex.some((entry) => entry.id === selectedEntityId)
      ? selectedEntityId
      : null;
  }, [selectedEntityId, model, entityIndex]);

  useEffect(() => {
    if (selectedEntityId !== effectiveSelectedEntityId) {
      if (!isSelectionControlled) {
        setUncontrolledSelectedEntityId(effectiveSelectedEntityId);
      }
      onSelectedEntityChange?.(effectiveSelectedEntityId);
    }
  }, [
    selectedEntityId,
    effectiveSelectedEntityId,
    isSelectionControlled,
    onSelectedEntityChange,
  ]);

  useEffect(() => {
    onActiveViewChange?.(activeView);
  }, [activeView, onActiveViewChange]);

  const effectiveSelectedDomain = useMemo(() => {
    if (!selectedDomain || !model) {
      return "";
    }
    return model.model.domains.some((dom) => dom.id === selectedDomain)
      ? selectedDomain
      : "";
  }, [selectedDomain, model]);

  const effectiveSelectedTeam = useMemo(() => {
    if (!selectedTeam || !model) {
      return "";
    }
    return model.model.teams.some((team) => team.id === selectedTeam)
      ? selectedTeam
      : "";
  }, [selectedTeam, model]);

  const filterCriteria = useMemo(
    () => ({
      query: searchQuery,
      domainId: effectiveSelectedDomain,
      teamId: effectiveSelectedTeam,
    }),
    [searchQuery, effectiveSelectedDomain, effectiveSelectedTeam],
  );

  const filteredEntities = useMemo(
    () => filterEntities(entityIndex, filterCriteria),
    [entityIndex, filterCriteria],
  );

  const traceChain = useMemo(
    () => (model ? computeTraceabilityChain(model, effectiveSelectedEntityId) : null),
    [model, effectiveSelectedEntityId],
  );

  const powerModes = useMemo(() => {
    if (!model) return [];
    return model.budgets.power.power_modes.length > 0
      ? model.budgets.power.power_modes
      : model.power_modes;
  }, [model]);

  const activePowerMode = useMemo(() => {
    if (selectedPowerMode && powerModes.includes(selectedPowerMode)) {
      return selectedPowerMode;
    }
    return powerModes.includes("normal") ? "normal" : (powerModes[0] ?? "normal");
  }, [selectedPowerMode, powerModes]);

  const displayName = model?.project.name ?? projectName;
  const modeLabel = mode === "readonly" ? "Read-Only Viewer" : "Desktop IDE";
  const topbarBrand = (
    <div className="arction-topbar__brand">
      <img
        src={arctionLogo}
        alt="Arction logo"
        className="arction-brand-logo"
        width={26}
        height={26}
      />
      <h1>{displayName}</h1>
      <p className="arction-mode-pill">Mode: {modeLabel}</p>
    </div>
  );

  if (!model) {
    return (
      <main className="arction-shell" data-arction-mode={mode}>
        <header className="arction-topbar">
          {topbarBrand}
          {headerActions && <div className="arction-topbar__actions">{headerActions}</div>}
        </header>
        {noticeBanner}
        <div className="arction-empty-state">
          {loading ? (
            <p>Loading architecture model…</p>
          ) : emptyState ? (
            emptyState
          ) : error ? (
            <p role="alert">{error}</p>
          ) : (
            <p>No Architecture Project loaded.</p>
          )}
        </div>
        {statusBar}
      </main>
    );
  }

  const hasActiveFilter =
    searchQuery.trim().length > 0 ||
    effectiveSelectedDomain.length > 0 ||
    effectiveSelectedTeam.length > 0;

  return (
    <main className="arction-shell" data-arction-mode={mode}>
      <header className="arction-topbar">
        {topbarBrand}

        <div className="arction-toolbar" role="region" aria-label="Search and Filters">
          {headerActions && <div className="arction-topbar__actions">{headerActions}</div>}
          <input
            type="search"
            aria-label="Search architecture"
            placeholder="Search nodes, networks, functions…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />

          <select
            aria-label="Domain Filter"
            value={effectiveSelectedDomain}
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
            value={effectiveSelectedTeam}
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

      {noticeBanner}

      <div className="arction-workspace">
        <ElementExplorer
          entities={filteredEntities}
          totalCount={entityIndex.length}
          hasActiveFilter={hasActiveFilter}
          selectedEntityId={effectiveSelectedEntityId}
          onSelectEntity={setSelectedEntityId}
        />

        <section className="arction-canvas-area" aria-label="Architecture Diagram">
          <div className="arction-view-bar">
            <div className="arction-view-tabs" role="tablist" aria-label="Architecture Views">
              {VIEW_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeView === tab.id}
                  className={`arction-view-tab-btn${
                    activeView === tab.id ? " arction-view-tab-btn--active" : ""
                  }`}
                  onClick={() => setActiveView(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="arction-view-bar__right">
              {mode === "desktop" && renderViewToolbarActions?.(activeView)}
              <span className="arction-muted arction-view-stats">
                {activeView === "logical" && (
                  <>
                    {model.model.functions.length} LogicalFunctions ·{" "}
                    {model.model.interfaces.length} Interfaces
                  </>
                )}
                {activeView === "communication" && (
                  <>
                    {model.model.nodes.length} Nodes · {model.model.networks.length} Networks ·{" "}
                    {model.model.links.length} Links
                  </>
                )}
                {activeView === "power" && (
                  <>
                    {model.model.power_rails.length} PowerRails ·{" "}
                    {model.model.power_channels.length} PowerChannels
                  </>
                )}
                {activeView === "allocation" && (
                  <>
                    {model.model.nodes.length} Nodes ·{" "}
                    {model.model.function_allocations.length} Allocations
                  </>
                )}
              </span>
            </div>
          </div>

          {activeView === "communication" && (
            <CommunicationTopologyView
              model={model}
              filter={filterCriteria}
              selectedEntityId={effectiveSelectedEntityId}
              traceChain={traceChain}
              readonly={mode === "readonly"}
              onSelectEntity={setSelectedEntityId}
              onSaveNodeLayouts={
                mode === "desktop" && onSaveNodeLayouts
                  ? (updates) => onSaveNodeLayouts("communication", updates)
                  : undefined
              }
              onCanvasConnect={
                mode === "desktop" && onCanvasConnect
                  ? (req) => onCanvasConnect({ ...req, view: "communication" })
                  : undefined
              }
            />
          )}
          {activeView === "logical" && (
            <LogicalInterfacesView
              model={model}
              filter={filterCriteria}
              selectedEntityId={effectiveSelectedEntityId}
              traceChain={traceChain}
              readonly={mode === "readonly"}
              onSelectEntity={setSelectedEntityId}
              onSaveNodeLayouts={
                mode === "desktop" && onSaveNodeLayouts
                  ? (updates) => onSaveNodeLayouts("logical", updates)
                  : undefined
              }
              onCanvasConnect={
                mode === "desktop" && onCanvasConnect
                  ? (req) => onCanvasConnect({ ...req, view: "logical" })
                  : undefined
              }
            />
          )}
          {activeView === "power" && (
            <PowerTopologyView
              model={model}
              filter={filterCriteria}
              activePowerMode={activePowerMode}
              onPowerModeChange={setSelectedPowerMode}
              selectedEntityId={effectiveSelectedEntityId}
              traceChain={traceChain}
              readonly={mode === "readonly"}
              onSelectEntity={setSelectedEntityId}
              onSaveNodeLayouts={
                mode === "desktop" && onSaveNodeLayouts
                  ? (updates) => onSaveNodeLayouts("power", updates)
                  : undefined
              }
              onCanvasConnect={
                mode === "desktop" && onCanvasConnect
                  ? (req) => onCanvasConnect({ ...req, view: "power" })
                  : undefined
              }
            />
          )}
          {activeView === "allocation" && (
            <AllocationLoadView
              model={model}
              filter={filterCriteria}
              selectedEntityId={effectiveSelectedEntityId}
              traceChain={traceChain}
              readonly={mode === "readonly"}
              onSelectEntity={setSelectedEntityId}
              onSaveNodeLayouts={
                mode === "desktop" && onSaveNodeLayouts
                  ? (updates) => onSaveNodeLayouts("allocation", updates)
                  : undefined
              }
              onCanvasConnect={
                mode === "desktop" && onCanvasConnect
                  ? (req) => onCanvasConnect({ ...req, view: "allocation" })
                  : undefined
              }
            />
          )}

          {effectiveSelectedEntityId && (
            <EntityInspectorDrawer
              model={model}
              entityId={effectiveSelectedEntityId}
              activePowerMode={activePowerMode}
              traceChain={traceChain}
              onSelectEntity={setSelectedEntityId}
              onClose={() => setSelectedEntityId(null)}
              authoringContent={
                mode === "desktop" && renderInspectorAuthoring
                  ? renderInspectorAuthoring({
                      model,
                      entityId: effectiveSelectedEntityId,
                      activePowerMode,
                      onSelectEntity: setSelectedEntityId,
                    })
                  : undefined
              }
            />
          )}
        </section>

        <BudgetDashboard
          model={model}
          powerMode={activePowerMode}
          onPowerModeChange={setSelectedPowerMode}
        />
      </div>

      {mode === "desktop" && bottomPane}

      {statusBar}
    </main>
  );
}
