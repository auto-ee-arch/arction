import { useEffect, useMemo, useRef, useState } from "react";
import {
  flattenBudgetDeltas,
  formatBudgetMetrics,
  formatBudgetResource,
  formatFieldValue,
} from "./diffFormatting";
import {
  ENTITY_KIND_LABELS,
  ENTITY_LAYER_LABELS,
  type BudgetDeltas,
  type ChangeKind,
  type ComparisonManifest,
  type ComparisonPairSummary,
  type DiffReport,
  type EntityLayer,
} from "./types";

export interface VersionComparisonViewProps {
  manifest: ComparisonManifest | null;
  loadDiff?: (pair: ComparisonPairSummary) => Promise<DiffReport>;
  currentEntityIds: ReadonlySet<string>;
  onSelectEntity?: (entityId: string) => void;
}

function shortCommit(sha?: string | null): string | null {
  return sha ? sha.slice(0, 7) : null;
}

function BudgetDeltaList({ budgets }: { budgets: BudgetDeltas }) {
  const rows = flattenBudgetDeltas(budgets);

  return (
    <div className="arction-comparison-list">
      {rows.map((budget) => {
        const resource = formatBudgetResource(budget);
        const stateLabel = budget.state_change.replaceAll("_", " ");
        const metrics = formatBudgetMetrics(budget);

        return (
          <article
            key={`${budget.section}:${budget.kind}:${resource}`}
            className="arction-comparison-card"
          >
            <div className="arction-comparison-card__head">
              <strong>{resource}</strong>
              <span className="arction-comparison-pill">{budget.section}</span>
              <span
                className="arction-comparison-state"
                data-state={budget.state_change}
              >
                {stateLabel}
              </span>
            </div>
            <div className="arction-comparison-metrics">
              {metrics.map((metric) => (
                <span key={metric.key} className="arction-comparison-metric">
                  {metric.label}: {metric.value}
                </span>
              ))}
            </div>
            {budget.section === "Network Budget" &&
              budget.added_interfaces &&
              budget.added_interfaces.length > 0 && (
                <div className="arction-muted">
                  Added interfaces: {budget.added_interfaces.join(", ")}
                </div>
              )}
            {budget.section === "Network Budget" &&
              budget.removed_interfaces &&
              budget.removed_interfaces.length > 0 && (
                <div className="arction-muted">
                  Removed interfaces: {budget.removed_interfaces.join(", ")}
                </div>
              )}
          </article>
        );
      })}
    </div>
  );
}

export function VersionComparisonView({
  manifest,
  loadDiff,
  currentEntityIds,
  onSelectEntity,
}: VersionComparisonViewProps) {
  const pairs = useMemo(() => manifest?.pairs ?? [], [manifest]);
  const manifestSignature = useMemo(
    () =>
      pairs
        .map(
          (pair) =>
            `${pair.id}\0${pair.diff_path}\0${pair.base_commit ?? ""}\0${pair.head_commit ?? ""}`,
        )
        .join("\n"),
    [pairs],
  );
  const [selectedPairId, setSelectedPairId] = useState<string>(pairs[0]?.id ?? "");
  const [changeFilter, setChangeFilter] = useState<"" | ChangeKind>("");
  const [layerFilter, setLayerFilter] = useState<"" | EntityLayer>("");
  const [diffCache, setDiffCache] = useState<Record<string, DiffReport>>({});
  const [loadingPairId, setLoadingPairId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const cacheRef = useRef<Record<string, DiffReport>>({});
  const manifestSignatureRef = useRef<string>(manifestSignature);

  const activePair = useMemo(() => {
    if (pairs.length === 0) {
      return null;
    }
    return pairs.find((pair) => pair.id === selectedPairId) ?? pairs[0];
  }, [pairs, selectedPairId]);

  const activeReport = activePair ? (diffCache[activePair.id] ?? null) : null;
  const filteredEntities = useMemo(() => {
    if (!activeReport) {
      return [];
    }
    return activeReport.entities.filter((entity) => {
      if (changeFilter && entity.change !== changeFilter) {
        return false;
      }
      if (layerFilter && entity.layer !== layerFilter) {
        return false;
      }
      return true;
    });
  }, [activeReport, changeFilter, layerFilter]);

  useEffect(() => {
    if (manifestSignatureRef.current === manifestSignature) {
      return;
    }
    manifestSignatureRef.current = manifestSignature;
    cacheRef.current = {};
    setDiffCache({});
    setLoadError(null);
    setLoadingPairId(null);
    setSelectedPairId((prev) =>
      pairs.some((pair) => pair.id === prev) ? prev : (pairs[0]?.id ?? ""),
    );
  }, [manifestSignature, pairs]);

  useEffect(() => {
    if (!activePair) {
      return;
    }
    if (cacheRef.current[activePair.id]) {
      setLoadError(null);
      setLoadingPairId(null);
      return;
    }
    if (!loadDiff) {
      setLoadError(`No diff loader configured for ${activePair.diff_path}`);
      return;
    }

    let cancelled = false;
    setLoadingPairId(activePair.id);
    setLoadError(null);

    void loadDiff(activePair).then(
      (report) => {
        if (cancelled) {
          return;
        }
        cacheRef.current[activePair.id] = report;
        setDiffCache((prev) => ({ ...prev, [activePair.id]: report }));
        setLoadingPairId((current) => (current === activePair.id ? null : current));
      },
      (err: unknown) => {
        if (cancelled) {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : `Failed to load ${activePair.diff_path}`;
        setLoadError(message);
        setLoadingPairId((current) => (current === activePair.id ? null : current));
      },
    );

    return () => {
      cancelled = true;
    };
  }, [activePair, loadDiff, manifestSignature]);

  if (!activePair) {
    return (
      <div className="arction-comparison-view" data-testid="version-comparison-empty">
        <div className="arction-comparison-empty-card">
          <h2>Version Comparison</h2>
          <p>
            This static Pages site was built from a single revision with no precomputed
            version comparisons.
          </p>
          <p className="arction-muted">
            To publish multi-version diffs, run{" "}
            <code>arction-cli build-pages --compare &lt;ref&gt;</code> or configure the{" "}
            <code>compare</code> input in <code>deploy-pages.yml</code>.
          </p>
        </div>
      </div>
    );
  }

  const baseSha = shortCommit(activePair.base_commit);
  const headSha = shortCommit(activePair.head_commit);
  const crossSchema = activePair.base_schema_version !== activePair.head_schema_version;

  return (
    <div className="arction-comparison-view" data-testid="version-comparison-view">
      <div className="arction-comparison-toolbar">
        <label className="arction-comparison-control">
          <span>Comparison pair</span>
          <select
            aria-label="Comparison pair"
            value={activePair.id}
            onChange={(event) => setSelectedPairId(event.target.value)}
          >
            {pairs.map((pair) => (
              <option key={pair.id} value={pair.id}>
                {pair.label}
                {pair.base_schema_version !== pair.head_schema_version
                  ? ` (v${pair.base_schema_version} → v${pair.head_schema_version})`
                  : ""}
              </option>
            ))}
          </select>
        </label>

        <label className="arction-comparison-control">
          <span>Change</span>
          <select
            aria-label="Filter change type"
            value={changeFilter}
            onChange={(event) => setChangeFilter(event.target.value as "" | ChangeKind)}
          >
            <option value="">All changes</option>
            <option value="added">Added</option>
            <option value="modified">Modified</option>
            <option value="removed">Removed</option>
          </select>
        </label>

        <label className="arction-comparison-control">
          <span>Layer</span>
          <select
            aria-label="Filter layer"
            value={layerFilter}
            onChange={(event) => setLayerFilter(event.target.value as "" | EntityLayer)}
          >
            <option value="">All layers</option>
            {(Object.keys(ENTITY_LAYER_LABELS) as EntityLayer[]).map((layer) => (
              <option key={layer} value={layer}>
                {ENTITY_LAYER_LABELS[layer]}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="arction-comparison-summary" data-testid="comparison-summary">
        <div className="arction-comparison-summary__refs">
          <strong>
            <code>{activePair.base_ref}</code>
            {baseSha && <span className="arction-muted"> ({baseSha})</span>} [
            {activePair.base_status}] → <code>{activePair.head_ref}</code>
            {headSha && <span className="arction-muted"> ({headSha})</span>} [
            {activePair.head_status}]
          </strong>
          {crossSchema && (
            <span className="arction-comparison-pill">
              Schema v{activePair.base_schema_version} → v{activePair.head_schema_version}
            </span>
          )}
          {activePair.base_status !== activePair.head_status && (
            <span
              className="arction-comparison-change"
              data-change={activePair.head_status}
            >
              Validation: {activePair.base_status} → {activePair.head_status}
            </span>
          )}
        </div>
        <div className="arction-comparison-summary__counts">
          <span>
            {activePair.summary.added} added · {activePair.summary.modified} modified ·{" "}
            {activePair.summary.removed} removed
          </span>
          <span>{activePair.summary.budget_changes} budget deltas</span>
          <span>
            {activePair.summary.direct_teams ?? 0} direct teams ·{" "}
            {activePair.summary.impacted_teams ?? 0} impacted teams
          </span>
        </div>
      </div>

      {loadError && (
        <div role="alert" className="arction-comparison-error">
          {loadError}
        </div>
      )}

      {!loadError && loadingPairId === activePair.id && !activeReport && (
        <p className="arction-muted">Loading comparison diff for {activePair.label}…</p>
      )}

      {activeReport && (
        <div className="arction-comparison-sections">
          <section data-testid="comparison-entity-changes">
            <h3>
              Entity Changes ({filteredEntities.length}
              {filteredEntities.length !== activeReport.entities.length
                ? ` / ${activeReport.entities.length}`
                : ""}
              )
            </h3>
            {filteredEntities.length === 0 ? (
              <p className="arction-muted">No matching entity changes.</p>
            ) : (
              <div className="arction-comparison-list">
                {filteredEntities.map((entity) => {
                  const canInspect =
                    onSelectEntity &&
                    entity.change !== "removed" &&
                    currentEntityIds.has(entity.id);
                  const entityLabel = entity.name ?? entity.id;
                  return (
                    <article
                      key={`${entity.kind}:${entity.id}:${entity.change}`}
                      className="arction-comparison-card"
                    >
                      <div className="arction-comparison-card__head">
                        <span
                          className="arction-comparison-change"
                          data-change={entity.change}
                        >
                          {entity.change}
                        </span>
                        <strong>{entityLabel}</strong>
                        <span className="arction-muted">
                          {ENTITY_LAYER_LABELS[entity.layer] ?? entity.layer} /{" "}
                          {ENTITY_KIND_LABELS[entity.kind] ?? entity.kind} ·{" "}
                          <code>{entity.id}</code>
                        </span>
                        {canInspect && (
                          <button
                            type="button"
                            className="arction-comparison-inspect-btn"
                            aria-label={`Inspect ${entityLabel}`}
                            onClick={() => onSelectEntity(entity.id)}
                          >
                            Inspect
                          </button>
                        )}
                      </div>
                      <div className="arction-muted">
                        {entity.base_file === entity.head_file
                          ? entity.base_file ?? "—"
                          : `${entity.base_file ?? "—"} → ${entity.head_file ?? "—"}`}
                        {" · Owner: "}
                        {entity.base_owner ?? "—"} → {entity.head_owner ?? "—"}
                      </div>
                      {entity.field_changes && entity.field_changes.length > 0 && (
                        <div className="arction-comparison-fields">
                          {entity.field_changes.map((fc) => (
                            <div className="arction-comparison-field" key={fc.field}>
                              <code>{fc.field}</code>
                              <code>
                                {formatFieldValue(fc.before)} →{" "}
                                {formatFieldValue(fc.after)}
                              </code>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <section data-testid="comparison-budget-deltas">
            <h3>Budget Deltas ({activeReport.summary.budget_changes})</h3>
            {activeReport.summary.budget_changes === 0 ? (
              <p className="arction-muted">No Budget changes between revisions.</p>
            ) : (
              <>
                <p className="arction-muted">
                  Introduced {activeReport.summary.introduced_errors} errors and{" "}
                  {activeReport.summary.introduced_warnings} warnings · Resolved{" "}
                  {activeReport.summary.resolved_errors} errors and{" "}
                  {activeReport.summary.resolved_warnings} warnings
                </p>
                <BudgetDeltaList budgets={activeReport.budgets} />
              </>
            )}
          </section>

          <section data-testid="comparison-direct-changes">
            <h3>Direct Changes ({activeReport.direct_changes.length})</h3>
            {activeReport.direct_changes.length === 0 ? (
              <p className="arction-muted">No direct Team changes.</p>
            ) : (
              <div className="arction-comparison-list">
                {activeReport.direct_changes.map((team) => (
                  <article key={team.team_id} className="arction-comparison-card">
                    <div className="arction-comparison-card__head">
                      <strong>{team.team_name}</strong>
                      <span className="arction-muted">
                        {team.team_id}
                        {team.github_team ? ` · ${team.github_team}` : ""}
                      </span>
                    </div>
                    {team.changes.map((change) => (
                      <div
                        key={`${change.kind}:${change.id}:${change.change}`}
                        className="arction-comparison-subrow"
                      >
                        <span
                          className="arction-comparison-change"
                          data-change={change.change}
                        >
                          {change.change}
                        </span>
                        <span>
                          {ENTITY_KIND_LABELS[change.kind] ?? change.kind} ·{" "}
                          <code>{change.id}</code>
                          {change.name ? ` (${change.name})` : ""}
                        </span>
                      </div>
                    ))}
                  </article>
                ))}
              </div>
            )}
          </section>

          <section data-testid="comparison-impacted-teams">
            <h3>Impacted Teams ({activeReport.impacted_teams.length})</h3>
            {activeReport.impacted_teams.length === 0 ? (
              <p className="arction-muted">No indirect Team impacts.</p>
            ) : (
              <div className="arction-comparison-list">
                {activeReport.impacted_teams.map((team) => (
                  <article key={team.team_id} className="arction-comparison-card">
                    <div className="arction-comparison-card__head">
                      <strong>{team.team_name}</strong>
                      <span className="arction-muted">
                        {team.team_id}
                        {team.github_team ? ` · ${team.github_team}` : ""}
                      </span>
                    </div>
                    {team.reasons.map((reason, idx) => (
                      <div
                        key={`${reason.category}:${reason.via_entity_id}:${reason.affected_entity_id}:${idx}`}
                        className="arction-comparison-reason"
                      >
                        <div>{reason.reason}</div>
                        <small className="arction-muted">
                          {reason.category.replaceAll("_", " ")} ·{" "}
                          <code>{reason.via_entity_id}</code> →{" "}
                          <code>{reason.affected_entity_id}</code>
                        </small>
                      </div>
                    ))}
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
