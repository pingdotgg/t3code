const SCROLLER = "[data-settings-page-scroll]";

let left: {
  readonly key: string;
  readonly scrollTop: number;
  readonly query: string;
} | null = null;

/** Call as a list row opens its own page, so going back lands on that row. */
export function rememberSettingsListRow(key: string, query = "") {
  left = { key, scrollTop: document.querySelector(SCROLLER)?.scrollTop ?? 0, query };
}

/** What the list was filtered by when one of its rows was opened. */
export function rememberedSettingsListQuery() {
  return left?.query ?? "";
}

/** The `ref` of a list row: the one that was open takes back the scroll position and focus. */
export function settingsListRowRef(key: string) {
  return (row: HTMLElement | null) => {
    if (row === null || left?.key !== key) return;
    const scroller = row.closest(SCROLLER);
    if (scroller) scroller.scrollTop = left.scrollTop;
    left = null;
    row.querySelector("button")?.focus({ preventScroll: true });
  };
}
