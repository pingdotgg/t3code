const SCROLLER = "[data-settings-page-scroll]";

/** One entry per list, since a list row can open a page with a list of its own. */
const left = new Map<
  string,
  { readonly key: string; readonly scrollTop: number; readonly query: string }
>();

/** Call as a list row opens its own page, so going back lands on that row. */
export function rememberSettingsListRow(list: string, key: string, query = "") {
  left.set(list, { key, scrollTop: document.querySelector(SCROLLER)?.scrollTop ?? 0, query });
}

/** What the list was filtered by when one of its rows was opened. */
export function rememberedSettingsListQuery(list: string) {
  return left.get(list)?.query ?? "";
}

/** The `ref` of a list row: the one that was open takes back the scroll position and focus. */
export function settingsListRowRef(list: string, key: string) {
  return (row: HTMLElement | null) => {
    const from = left.get(list);
    if (row === null || from?.key !== key) return;
    const scroller = row.closest(SCROLLER);
    if (scroller) {
      scroller.scrollTop = from.scrollTop;
      // The page head can come back right after this commit, which would push the list down.
      requestAnimationFrame(() => {
        scroller.scrollTop = from.scrollTop;
        // It can have moved meanwhile, such as a provider that was turned off.
        const view = scroller.getBoundingClientRect();
        const place = row.getBoundingClientRect();
        if (place.top < view.top || place.bottom > view.bottom)
          row.scrollIntoView({ block: "center" });
      });
    }
    left.delete(list);
    row.querySelector("button")?.focus({ preventScroll: true });
  };
}
