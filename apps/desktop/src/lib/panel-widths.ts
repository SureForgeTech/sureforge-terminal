export const SIDEBAR_WIDTH = { min: 188, max: 342 };
export const SESSION_DETAILS_WIDTH = { min: 220, max: 386, default: 250 };

export function restorePanelWidth(value: unknown, bounds: { min: number; max: number }): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(bounds.min, Math.min(bounds.max, Math.round(value)))
    : null;
}
