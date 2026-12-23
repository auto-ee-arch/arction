import type { CheckStatus } from "./types";
import { statusBadgeClass } from "./format";

export interface EdgeTooltipDetail {
  label: string;
  value: string;
}

export interface EdgeTooltipContent {
  title: string;
  id: string;
  kindLabel: string;
  status?: CheckStatus;
  details: EdgeTooltipDetail[];
}

export interface EdgeTooltipState {
  content: EdgeTooltipContent;
  x: number;
  y: number;
}

export interface EdgeTooltipProps {
  tooltip: EdgeTooltipState | null;
}

export function computeTooltipPosition(
  clientX: number,
  clientY: number,
  containerRect: DOMRect,
): { x: number; y: number } {
  const offsetX = 14;
  const offsetY = 14;
  const estimatedWidth = 290;
  const estimatedHeight = 160;
  const rawX = clientX - containerRect.left + offsetX;
  const rawY = clientY - containerRect.top + offsetY;
  const maxX = Math.max(8, containerRect.width - estimatedWidth - 8);
  const maxY = Math.max(8, containerRect.height - estimatedHeight - 8);
  return {
    x: Math.max(8, Math.min(rawX, maxX)),
    y: Math.max(8, Math.min(rawY, maxY)),
  };
}

export function EdgeTooltip({ tooltip }: EdgeTooltipProps) {
  if (!tooltip) {
    return null;
  }

  const { content, x, y } = tooltip;

  return (
    <div
      className="arction-edge-tooltip"
      role="tooltip"
      data-testid="edge-tooltip"
      style={{ left: `${x}px`, top: `${y}px` }}
    >
      <div className="arction-edge-tooltip__head">
        <span className="arction-edge-tooltip__kind">{content.kindLabel}</span>
        {content.status && (
          <span className={statusBadgeClass(content.status)}>{content.status}</span>
        )}
      </div>
      <div className="arction-edge-tooltip__title">{content.title}</div>
      <div className="arction-edge-tooltip__id arction-mono">{content.id}</div>
      {content.details.length > 0 && (
        <dl className="arction-edge-tooltip__details">
          {content.details.map((row) => (
            <div key={row.label} className="arction-edge-tooltip__row">
              <dt>{row.label}</dt>
              <dd className="arction-mono">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
