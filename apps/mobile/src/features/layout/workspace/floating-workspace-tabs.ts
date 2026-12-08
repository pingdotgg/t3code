// Keep the native drawing inset out of the visible size and edge margins.
export const FLOATING_TABS = { edge: 16, bottom: 6, gap: 12, shadow: 8 };

export function floatingTabsBarWidth(paneWidth: number, leftInset: number) {
  return paneWidth - (Math.max(leftInset, FLOATING_TABS.edge) - FLOATING_TABS.edge);
}

export function floatingTabsComposePosition(
  bottomInset: number,
  size: number,
  paneWidth?: number,
  endInset = 0,
) {
  const bottom = bottomInset + FLOATING_TABS.bottom;
  return paneWidth === undefined
    ? ({ end: Math.max(FLOATING_TABS.edge, endInset), bottom } as const)
    : ({
        start: 0,
        width: Math.max(56, size, paneWidth - FLOATING_TABS.edge),
        bottom,
      } as const);
}

export function floatingTabsMetrics(
  count: number,
  scale: number,
  fabSize: number,
  paneWidth?: number,
  fillWidth = false,
) {
  const unit = Math.max(1, scale);
  const spacing = 2 * FLOATING_TABS.edge + FLOATING_TABS.gap;
  // Share width evenly when space is tight, retaining Android's 48dp touch target.
  const height =
    paneWidth === undefined
      ? fabSize
      : Math.max(48, Math.min(fabSize, (paneWidth - spacing) / (count + 1)));
  const beside = spacing + height;
  const room = paneWidth === undefined ? count * 60 * unit : paneWidth - beside;
  return {
    // Reserve the compose slot even while its button is hidden.
    pill: Math.max(0, fillWidth ? room : Math.min(count * 72 * unit, room)),
    height,
    row: beside + count * 60 * unit,
  };
}
