const TITLE = "[data-settings-page-title]";

/** The page the keyboard opened, until its title is on screen. */
let arriving: string | null = null;
const FIRST_PAGE = "*";

/** For opening Settings itself, which may lead to any of its pages. */
export function focusFirstSettingsPageTitle() {
  arriving = FIRST_PAGE;
}

/** Moves the focus to a page's title once it shows, so Tab goes on from there. */
export function focusSettingsPageTitle(pathname: string) {
  const shown = document.querySelector<HTMLElement>(TITLE);
  if (shown?.dataset.settingsPageTitle === pathname) shown.focus({ preventScroll: true });
  else arriving = pathname;
}

/** The `ref` of a page's title. */
export function settingsPageTitleRef(node: HTMLElement | null) {
  if (node === null || arriving === null) return;
  if (arriving !== FIRST_PAGE && node.dataset.settingsPageTitle !== arriving) return;
  arriving = null;
  node.focus({ preventScroll: true });
}

/** An opened item has its own title in place of the page's. */
export function focusSettingsDetailTitle() {
  arriving = null;
  document
    .querySelector<HTMLElement>("[data-settings-detail-title]")
    ?.focus({ preventScroll: true });
}
