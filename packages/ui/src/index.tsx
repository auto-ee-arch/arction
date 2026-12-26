import type { CanvasConnection } from "./flowInteraction";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AllocationLoadView } from "./AllocationLoadView";
import { BudgetDashboard } from "./BudgetDashboard";
import { CommunicationTopologyView } from "./CommunicationTopologyView";
import { ElementExplorer } from "./ElementExplorer";
import { EntityInspectorDrawer } from "./EntityInspectorDrawer";
import { LogicalInterfacesView } from "./LogicalInterfacesView";
import { PowerTopologyView } from "./PowerTopologyView";
import { resolveActivePowerMode } from "./format";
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

export type { CanvasConnection };
export interface CanvasConnectRequest extends CanvasConnection {
  view: ArctionViewId;
}

export interface InspectorAuthoringContext {
  model: PagesModelBundle;
  entityId: string;
  activePowerMode: string;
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
  activeView?: ArctionViewId;
  onActiveViewChange?: (view: ArctionViewId) => void;
  activePowerMode?: string;
  onActivePowerModeChange?: (mode: string) => void;
  headerActions?: ReactNode;
  noticeBanner?: ReactNode;
  emptyState?: ReactNode;
  statusBar?: ReactNode;
  bottomPane?: ReactNode;
  selectedEntityId?: string | null;
  onSelectedEntityChange?: (entityId: string | null) => void;
  revealDiagnosticsRequest?: number;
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
  activeView: controlledActiveView,
  onActiveViewChange,
  activePowerMode: controlledActivePowerMode,
  onActivePowerModeChange,
  headerActions,
  noticeBanner,
  emptyState,
  statusBar,
  bottomPane,
  selectedEntityId: controlledSelectedEntityId,
  onSelectedEntityChange,
  revealDiagnosticsRequest = 0,
  renderViewToolbarActions,
  renderInspectorAuthoring,
  onSaveNodeLayouts,
  onCanvasConnect,
}: ArctionShellProps) {
  const [uncontrolledActiveView, setUncontrolledActiveView] =
    useState<ArctionViewId>(initialView);
  const isViewControlled = controlledActiveView !== undefined;
  const activeView = isViewControlled ? controlledActiveView : uncontrolledActiveView;
  const setActiveView = (nextView: ArctionViewId) => {
    if (!isViewControlled) {
      setUncontrolledActiveView(nextView);
    }
    onActiveViewChange?.(nextView);
  };
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [dockOpen, setDockOpen] = useState(true);
  const [showBudget, setShowBudget] = useState(false);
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
    if (nextId && nextId === selectedEntityId) {
      setDockOpen(true);
      setShowBudget(false);
    }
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
    if (effectiveSelectedEntityId) {
      setDockOpen(true);
      setShowBudget(false);
    }
  }, [effectiveSelectedEntityId]);

  useEffect(() => {
    if (revealDiagnosticsRequest > 0) {
      setDockOpen(true);
      setShowBudget(true);
    }
  }, [revealDiagnosticsRequest]);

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

  const isPowerModeControlled = controlledActivePowerMode !== undefined;
  const rawPowerMode = isPowerModeControlled
    ? controlledActivePowerMode
    : selectedPowerMode;
  const activePowerMode = useMemo(
    () => (model ? resolveActivePowerMode(model, rawPowerMode) : "normal"),
    [model, rawPowerMode],
  );

  const handlePowerModeChange = (nextMode: string) => {
    if (!isPowerModeControlled) {
      setSelectedPowerMode(nextMode);
    }
    onActivePowerModeChange?.(nextMode);
  };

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
      <h1 title={displayName}>{displayName}</h1>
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

  const editable = mode === "desktop";
  const flowProps = {
    model,
    filter: filterCriteria,
    selectedEntityId: effectiveSelectedEntityId,
    traceChain,
    readonly: !editable,
    onSelectEntity: setSelectedEntityId,
    onSaveNodeLayouts: editable && onSaveNodeLayouts
      ? (updates: Record<string, NodeLayout>) => onSaveNodeLayouts(activeView, updates)
      : undefined,
    onCanvasConnect: editable && onCanvasConnect
      ? (request: CanvasConnection) => onCanvasConnect({ ...request, view: activeView })
      : undefined,
  };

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
            placeholder="Search architecture…"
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

      <div className="arction-view-bar">
        <button type="button" className="arction-view-tab-btn" aria-expanded={explorerOpen} onClick={() => setExplorerOpen(!explorerOpen)}>Explorer</button>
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
          <button type="button" className="arction-view-tab-btn" aria-expanded={dockOpen} onClick={() => setDockOpen(!dockOpen)}>Details</button>
        </div>
      </div>

      <div className="arction-workspace">
        {explorerOpen && (
          <ElementExplorer
            entities={filteredEntities}
            totalCount={entityIndex.length}
            hasActiveFilter={hasActiveFilter}
            selectedEntityId={effectiveSelectedEntityId}
            onSelectEntity={setSelectedEntityId}
          />
        )}

        <section className="arction-canvas-area" aria-label="Architecture Diagram">
          {activeView === "communication" && <CommunicationTopologyView {...flowProps} />}
          {activeView === "logical" && <LogicalInterfacesView {...flowProps} />}
          {activeView === "power" && (
            <PowerTopologyView
              {...flowProps}
              activePowerMode={activePowerMode}
              onPowerModeChange={handlePowerModeChange}
            />
          )}
          {activeView === "allocation" && <AllocationLoadView {...flowProps} />}
        </section>

        <div className="arction-dock" hidden={!dockOpen}>
          {effectiveSelectedEntityId && (
            <div className="arction-dock-tabs">
              <button type="button" className="arction-view-tab-btn" aria-pressed={showBudget} onClick={() => setShowBudget(true)}>Budget</button>
              <button type="button" className="arction-view-tab-btn" aria-pressed={!showBudget} onClick={() => setShowBudget(false)}>Inspector</button>
            </div>
          )}
          {effectiveSelectedEntityId && (
            <div className="arction-dock-content" hidden={showBudget}>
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
                      })
                    : undefined
                }
              />
            </div>
          )}
          <div className="arction-dock-content" hidden={!!effectiveSelectedEntityId && !showBudget}>
            <BudgetDashboard
              model={model}
              powerMode={activePowerMode}
              onPowerModeChange={handlePowerModeChange}
              diagnosticsScrollRequest={revealDiagnosticsRequest}
              visible={dockOpen && (!effectiveSelectedEntityId || showBudget)}
            />
          </div>
        </div>
      </div>

      {mode === "desktop" && bottomPane}

      <div className="arction-footer">
        {statusBar}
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
    </main>
  );
}
