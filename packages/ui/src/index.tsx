import { resolveSafeRelativeAssetUrl } from "./assetUrl";
import { CommunicationMatrix } from "./CommunicationMatrix";
import { ReadonlyYamlPane, resolveReadonlySourceTarget } from "./ReadonlyYamlPane";
import type { CanvasConnection } from "./flowInteraction";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AllocationLoadView } from "./AllocationLoadView";
import { BudgetDashboard } from "./BudgetDashboard";
import { CommunicationTopologyView } from "./CommunicationTopologyView";
import { ElementExplorer } from "./ElementExplorer";
import { EntityInspectorDrawer } from "./EntityInspectorDrawer";
import { LogicalInterfacesView } from "./LogicalInterfacesView";
import { PowerTopologyView } from "./PowerTopologyView";
import { VersionComparisonView } from "./VersionComparisonView";
import { resolveActivePowerMode } from "./format";
import { buildEntityIndex, filterEntities } from "./search";
import { computeTraceabilityChain } from "./traceability";
import type {
  ComparisonManifest,
  ComparisonPairSummary,
  DiffReport,
  MatrixExportAssets,
  NodeLayout,
  PagesModelBundle,
  Problem,
} from "./types";
import arctionLogo from "./assets/arction-logo.png";
import "./styles.css";

export * from "./types";
export * from "./assetUrl";
export * from "./diffFormatting";
export * from "./busProtocol";
export * from "./ipAddressing";
export * from "./vlan";
export * from "./format";
export { formatCanHex, formatHexId } from "./communication/serviceFormat";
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
export { VersionComparisonView } from "./VersionComparisonView";

export type ArctionShellMode = "readonly" | "desktop";
export type CanvasViewId = "logical" | "communication" | "power" | "allocation";
export type ArctionViewId = CanvasViewId | "matrix" | "comparison";

export type { CanvasConnection };
export interface CanvasConnectRequest extends CanvasConnection {
  view: CanvasViewId;
}

export interface InspectorAuthoringContext {
  model: PagesModelBundle;
  entityId: string;
  activePowerMode: string;
}

const VIEW_TABS: Array<{ id: ArctionViewId; label: string; readonlyOnly?: boolean }> = [
  { id: "logical", label: "Logical Interfaces" },
  { id: "communication", label: "Communication Topology" },
  { id: "power", label: "Power Topology" },
  { id: "allocation", label: "Allocation & Load" },
  { id: "matrix", label: "Communication Matrix" },
  { id: "comparison", label: "Version Comparison", readonlyOnly: true },
];

function resolveMatrixExportAssets(
  assets: MatrixExportAssets,
  baseUrl: string,
): MatrixExportAssets | undefined {
  try {
    return {
      buses: assets.buses?.flatMap((path) => {
        try {
          return [resolveSafeRelativeAssetUrl(baseUrl, path)];
        } catch {
          return [];
        }
      }),
      csv: resolveSafeRelativeAssetUrl(baseUrl, assets.csv),
      xlsx: resolveSafeRelativeAssetUrl(baseUrl, assets.xlsx),
      html: resolveSafeRelativeAssetUrl(baseUrl, assets.html),
    };
  } catch {
    return undefined;
  }
}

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
  revealProblemsRequest?: number;
  locateRequest?: {id: string; createdNode?: boolean};
  renderViewToolbarActions?: (view: ArctionViewId) => ReactNode;
  renderInspectorAuthoring?: (context: InspectorAuthoringContext) => ReactNode;
  renderProblemAction?: (problem: Problem) => ReactNode;
  renderReprogrammingAction?: () => ReactNode;
  matrixExportBaseUrl?: string;
  comparisonManifest?: ComparisonManifest | null;
  loadComparisonDiff?: (pair: ComparisonPairSummary) => Promise<DiffReport>;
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
  revealProblemsRequest = 0, locateRequest,
  renderViewToolbarActions,
  renderInspectorAuthoring,
  renderProblemAction,
  renderReprogrammingAction,
  matrixExportBaseUrl = "./",
  comparisonManifest,
  loadComparisonDiff,
  onSaveNodeLayouts,
  onCanvasConnect,
}: ArctionShellProps) {
  const [uncontrolledActiveView, setUncontrolledActiveView] =
    useState<ArctionViewId>(initialView);
  const isViewControlled = controlledActiveView !== undefined;
  const activeView = isViewControlled ? controlledActiveView : uncontrolledActiveView;
  const setActiveView = (nextView: ArctionViewId) => {
    setRevealedNode(null);
    if (!isViewControlled) {
      setUncontrolledActiveView(nextView);
    }
    onActiveViewChange?.(nextView);
  };
  const [revealedNode, setRevealedNode] = useState<string | null>(null);
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [jump, setJump] = useState({id:"", seq:0});
  const [dockOpen, setDockOpen] = useState(true);
  const [showBudget, setShowBudget] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDomain, setSelectedDomain] = useState("");
  const [selectedTeam, setSelectedTeam] = useState("");
  const [uncontrolledSelectedEntityId, setUncontrolledSelectedEntityId] =
    useState<string | null>(null);
  const [selectedPowerMode, setSelectedPowerMode] = useState<string | null>(null);
  const [diagnosticOverlayActive, setDiagnosticOverlayActive] = useState(false);
  const [readonlyYamlOpen, setReadonlyYamlOpen] = useState(false);
  const [readonlyYamlJumpSeq, setReadonlyYamlJumpSeq] = useState(0);

  function locateOnCanvas(id: string) {
    setSelectedDomain("");
    setSelectedTeam("");
    setSearchQuery("");
    setDockOpen(true);
    setShowBudget(false);
    setJump(prev => ({id, seq:prev.seq + 1}));
  }

  useEffect(() => {
    if (locateRequest?.createdNode) setRevealedNode(locateRequest.id);
    else if (locateRequest) locateOnCanvas(locateRequest.id);
  }, [locateRequest]);

  const isSelectionControlled = controlledSelectedEntityId !== undefined;
  const selectedEntityId = isSelectionControlled
    ? controlledSelectedEntityId
    : uncontrolledSelectedEntityId;

  const setSelectedEntityId = (nextId: string | null) => {
    setRevealedNode(null);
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
  const currentEntityIds = useMemo(
    () => new Set(entityIndex.map((entry) => entry.id)),
    [entityIndex],
  );
  const effectiveComparisonManifest =
    comparisonManifest !== undefined ? comparisonManifest : (model?.comparisons ?? null);
  const visibleViewTabs = useMemo(
    () => VIEW_TABS.filter((tab) => !tab.readonlyOnly || mode === "readonly"),
    [mode],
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
    if (revealProblemsRequest > 0) {
      setDockOpen(true);
      setShowBudget(true);
    }
  }, [revealProblemsRequest]);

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

  // Allocations and routes have no graph element of their own.
  const inspectorChain = useMemo(
    () => model ? computeTraceabilityChain(model, effectiveSelectedEntityId) : null,
    [model, effectiveSelectedEntityId],
  );
  const canvasEntityId = model?.model.function_allocations.find(a => a.id === effectiveSelectedEntityId)?.function
    ?? model?.model.interface_routes.find(r => r.id === effectiveSelectedEntityId)?.interface
    ?? effectiveSelectedEntityId;
  const traceChain = useMemo(
    () => model && canvasEntityId !== effectiveSelectedEntityId ? computeTraceabilityChain(model, canvasEntityId) : inspectorChain,
    [model, canvasEntityId, effectiveSelectedEntityId, inspectorChain],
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
  const activeCanvasView: CanvasViewId | null =
    activeView === "matrix" || activeView === "comparison" ? null : activeView;
  const flowProps = {
    initialFocus: jump.id === effectiveSelectedEntityId ? canvasEntityId : null,
    model,
    filter: filterCriteria,
    selectedEntityId: canvasEntityId,
    revealNodeId: revealedNode === canvasEntityId ? revealedNode : null,
    onDismissReveal: () => setRevealedNode(null),
    traceChain,
    readonly: !editable,
    onSelectEntity: setSelectedEntityId,
    onSaveNodeLayouts: editable && onSaveNodeLayouts
      ? (updates: Record<string, NodeLayout>) => onSaveNodeLayouts(activeView, updates)
      : undefined,
    onCanvasConnect: editable && onCanvasConnect && activeCanvasView
      ? (request: CanvasConnection) => onCanvasConnect({ ...request, view: activeCanvasView })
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
          {visibleViewTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeView === tab.id}
              className={`arction-view-tab-btn${
                activeView === tab.id ? " arction-view-tab-btn--active" : ""
              }`}
              onClick={() => { setJump(prev => ({...prev, id:""})); setActiveView(tab.id); }}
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
            onSelectEntity={id => {
              setSelectedEntityId(id);
              setRevealedNode(id);
            }}
          />
        )}

        <section key={jump.seq} className="arction-canvas-area" aria-label="Architecture Diagram">
          {activeView === "communication" && (
            <CommunicationTopologyView
              {...flowProps}
              diagnosticOverlayActive={diagnosticOverlayActive}
              onDiagnosticOverlayChange={setDiagnosticOverlayActive}
            />
          )}
          {activeView === "logical" && <LogicalInterfacesView {...flowProps} />}
          {activeView === "power" && (
            <PowerTopologyView
              {...flowProps}
              activePowerMode={activePowerMode}
              onPowerModeChange={handlePowerModeChange}
            />
          )}
          {activeView === "allocation" && <AllocationLoadView {...flowProps} />}
          {activeView === "matrix" && (
            <CommunicationMatrix
              bundle={model}
              visible={filteredEntities}
              selected={effectiveSelectedEntityId}
              matrixExports={
                mode === "readonly" && model.matrix_exports
                  ? resolveMatrixExportAssets(model.matrix_exports, matrixExportBaseUrl)
                  : undefined
              }
              onSelect={(id) => {
                setSelectedEntityId(id);
                if (mode === "readonly") {
                  const target = resolveReadonlySourceTarget(model, id);
                  if (target && model.source_files?.[target.file] !== undefined) {
                    setReadonlyYamlOpen(true);
                    setReadonlyYamlJumpSeq((seq) => seq + 1);
                  }
                }
              }}
            />
          )}
          {activeView === "comparison" && mode === "readonly" && (
            <VersionComparisonView
              manifest={effectiveComparisonManifest}
              loadDiff={loadComparisonDiff}
              currentEntityIds={currentEntityIds}
              onSelectEntity={(id) => {
                setSelectedEntityId(id);
              }}
            />
          )}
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
                traceChain={inspectorChain}
                onSelectEntity={setSelectedEntityId}
                onClose={() => setSelectedEntityId(null)}
                onJumpToYaml={
                  mode === "readonly" &&
                  (() => {
                    const target = resolveReadonlySourceTarget(model, effectiveSelectedEntityId);
                    return target && model.source_files?.[target.file] !== undefined;
                  })()
                    ? () => {
                        setReadonlyYamlOpen(true);
                        setReadonlyYamlJumpSeq((seq) => seq + 1);
                      }
                    : undefined
                }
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
              view={activeView}
              onLocate={(id, target) => {
                const kind = entityIndex.find(e => e.id === id)?.kind;
                setActiveView(target ?? (kind === "PowerChannel" || kind === "PowerRail" ? "power" :
                  kind === "Frame" || kind === "ScheduleTable" || kind === "SocketConnection" || kind === "ServiceBinding" ? "matrix" :
                  kind === "ComputePartition" || kind === "FunctionAllocation" || kind === "InterfaceRoute" ? "allocation" :
                  kind === "LogicalFunction" || kind === "Interface" || kind === "DataElement" || kind === "Domain" ? "logical" : "communication"));
                locateOnCanvas(id);
                setSelectedEntityId(id);
              }}
              model={model}
              renderProblemAction={mode === "desktop" ? renderProblemAction : undefined}
              renderReprogrammingAction={mode === "desktop" ? renderReprogrammingAction : undefined}
              powerMode={activePowerMode}
              onPowerModeChange={handlePowerModeChange}
              problemsScrollRequest={revealProblemsRequest}
              visible={dockOpen && (!effectiveSelectedEntityId || showBudget)}
            />
          </div>
        </div>
      </div>

      {mode === "desktop" && bottomPane}
      {mode === "readonly" && readonlyYamlOpen && effectiveSelectedEntityId && (
        <ReadonlyYamlPane
          model={model}
          selectedEntityId={effectiveSelectedEntityId}
          jumpSeq={readonlyYamlJumpSeq}
          onClose={() => setReadonlyYamlOpen(false)}
        />
      )}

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
          {activeView === "matrix" && (
            <>
              {(model.model.frames ?? []).length} Frames ·{" "}
              {(model.model.schedule_tables ?? []).length} ScheduleTables ·{" "}
              {(model.model.socket_connections ?? []).length} SocketConnections ·{" "}
              {(model.model.service_bindings ?? []).length} ServiceBindings
            </>
          )}
          {activeView === "comparison" && mode === "readonly" && (
            <>
              {effectiveComparisonManifest && effectiveComparisonManifest.pairs.length > 0
                ? `${effectiveComparisonManifest.pairs.length} comparison pair${effectiveComparisonManifest.pairs.length === 1 ? "" : "s"}`
                : "Single revision"}
            </>
          )}
        </span>
      </div>
    </main>
  );
}
