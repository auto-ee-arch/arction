/**
 * Clamp window bounds onto active displays so pop-out and main windows
 * remain recoverable after disconnecting an external monitor (UX03-AC3).
 */
function rectOverlapArea(a, b) {
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return xOverlap * yOverlap;
}

function clampBoundsToDisplays(bounds, displays, minVisible = 120) {
  const workAreas = (Array.isArray(displays) ? displays : [])
    .map((d) => d?.workArea ?? d)
    .filter(
      (wa) =>
        wa &&
        typeof wa.x === 'number' &&
        typeof wa.y === 'number' &&
        typeof wa.width === 'number' &&
        typeof wa.height === 'number' &&
        wa.width > 0 &&
        wa.height > 0,
    );

  if (!workAreas.length) {
    return {
      x: Math.max(0, Math.round(bounds?.x ?? 40)),
      y: Math.max(0, Math.round(bounds?.y ?? 40)),
      width: Math.max(360, Math.round(bounds?.width ?? 440)),
      height: Math.max(400, Math.round(bounds?.height ?? 720)),
    };
  }

  const candidate = {
    x: typeof bounds?.x === 'number' ? Math.round(bounds.x) : workAreas[0].x + 40,
    y: typeof bounds?.y === 'number' ? Math.round(bounds.y) : workAreas[0].y + 40,
    width: Math.max(360, Math.round(bounds?.width ?? 440)),
    height: Math.max(400, Math.round(bounds?.height ?? 720)),
  };

  // Pick the display with maximum overlap; fall back to primary display (index 0)
  let target = workAreas[0];
  let bestArea = 0;
  for (const wa of workAreas) {
    const area = rectOverlapArea(candidate, wa);
    if (area > bestArea) {
      bestArea = area;
      target = wa;
    }
  }

  const width = Math.min(candidate.width, target.width);
  const height = Math.min(candidate.height, target.height);
  const maxX = Math.max(target.x, target.x + target.width - Math.min(width, minVisible));
  const maxY = Math.max(target.y, target.y + target.height - Math.min(height, minVisible));

  // If the window had zero overlap with any display (disconnected monitor), center on primary
  if (bestArea === 0) {
    return {
      x: target.x + Math.max(0, Math.round((target.width - width) / 2)),
      y: target.y + Math.max(0, Math.round((target.height - height) / 2)),
      width,
      height,
    };
  }

  return {
    x: Math.min(Math.max(candidate.x, target.x), Math.min(maxX, target.x + target.width - width)),
    y: Math.min(Math.max(candidate.y, target.y), Math.min(maxY, target.y + target.height - height)),
    width,
    height,
  };
}

module.exports = { clampBoundsToDisplays };
