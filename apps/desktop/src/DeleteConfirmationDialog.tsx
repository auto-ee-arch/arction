import { formatImpactIds, type DeleteImpactSummary } from "./deleteImpact";

export interface DeleteConfirmationDialogProps {
  entityId: string;
  impact: DeleteImpactSummary;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function DeleteConfirmationDialog({
  entityId,
  impact,
  busy = false,
  onConfirm,
  onCancel,
}: DeleteConfirmationDialogProps) {
  return (
    <div
      className="arction-delete-confirm"
      data-testid="delete-confirmation"
      role="alertdialog"
      aria-label={`Confirm delete ${entityId}`}
    >
      {impact.totalReferences > 0 ? (
        <div className="arction-delete-confirm__warning">
          <strong>
            Warning: deleting <span className="arction-mono">{entityId}</span>{" "}
            affects {impact.totalReferences} referencing{" "}
            {impact.totalReferences === 1 ? "entity" : "entities"}:
          </strong>
          <ul className="arction-delete-confirm__list">
            {impact.groups.map((grp) => (
              <li key={grp.label}>
                {grp.ids.length}{" "}
                {grp.ids.length === 1 ? grp.singular : grp.label} (
                <span className="arction-mono">
                  {formatImpactIds(grp.ids)}
                </span>
                )
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="arction-delete-confirm__safe">
          No other entities reference{" "}
          <span className="arction-mono">{entityId}</span>.
        </div>
      )}
      {impact.nestedPartitions.length > 0 && (
        <div className="arction-delete-confirm__nested">
          Also removes {impact.nestedPartitions.length} nested{" "}
          {impact.nestedPartitions.length === 1
            ? "ComputePartition"
            : "ComputePartitions"}{" "}
          (
          <span className="arction-mono">
            {formatImpactIds(impact.nestedPartitions)}
          </span>
          ).
        </div>
      )}
      <div className="arction-authoring-section__quick-actions">
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
          disabled={busy}
          onClick={onConfirm}
        >
          Confirm Delete
        </button>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
