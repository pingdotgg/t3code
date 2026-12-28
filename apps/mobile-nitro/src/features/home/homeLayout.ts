// HybridNavigationTabs docks the tab bar outside the content and FloatingChrome reports
// the compose button plus one edge margin on each side as the content's bottom safe area.
const FAB_SIZE = 56;
const FAB_MARGIN = 16;
const COMPOSE_ROW = FAB_SIZE + 2 * FAB_MARGIN;
const PILL_GAP = 8;
export const BUILD_PILL_HEIGHT = 36;

export function hasAndroidComposeRow(bottomInset: number): boolean {
  // The button and each margin are independently rounded to physical pixels.
  return Math.abs(bottomInset - COMPOSE_ROW) <= 2;
}

export function buildPillLayout(input: {
  android: boolean;
  bottomInset: number;
  availableWidth: number;
  floatingBottom: number;
  noticeClearance: number;
}) {
  // Reserve both edges to keep the label centered in either layout direction.
  const side = FAB_MARGIN + FAB_SIZE + PILL_GAP;
  const besideCompose =
    input.android &&
    hasAndroidComposeRow(input.bottomInset) &&
    input.availableWidth >= 2 * side + 144 &&
    input.noticeClearance === 0;
  const bottom = besideCompose
    ? (input.bottomInset - BUILD_PILL_HEIGHT) / 2
    : Math.max(input.floatingBottom, input.noticeClearance);
  return {
    bottom,
    side: besideCompose ? side : 16,
    clearance: besideCompose ? 0 : bottom + BUILD_PILL_HEIGHT + PILL_GAP,
  };
}

// Keep open groups with the other threads. Only closed groups at the end act as a footer.
export function androidFooterKey(
  rows: ReadonlyArray<{ type: string; key: string; expanded?: boolean }>,
): string | undefined {
  let index = rows.length;
  while (index > 0) {
    const row = rows[index - 1]!;
    if (
      row.expanded !== false ||
      (row.type !== "list-working-shelf" &&
        row.type !== "list-snoozed-shelf" &&
        row.type !== "list-settled-shelf")
    )
      break;
    index--;
  }
  return index > 0 ? rows[index]?.key : undefined;
}
