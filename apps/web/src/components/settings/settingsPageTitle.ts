const TITLE = "[data-settings-page-title]";

/** The page the keyboard opened, until its title is on screen. */
let arriving: string | null = null;

/** Moves the focus to a page's title once it shows, so Tab goes on from there. */
export function focusSettingsPageTitle(pathname: string) {
  const shown = document.querySelector<HTMLElement>(TITLE);
  if (shown?.dataset.settingsPageTitle === pathname) shown.focus({ preventScroll: true });
  else arriving = pathname;
}

/** The `ref` of a page's title. */
export function settingsPageTitleRef(node: HTMLElement | null) {
  if (node === null || arriving === null || node.dataset.settingsPageTitle !== arriving) return;
  arriving = null;
  node.focus({ preventScroll: true });
}
