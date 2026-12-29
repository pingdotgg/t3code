// Closed popups can stay mounted; match only open or closing layers.
export const OPEN_MODAL_DIALOG_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"]:not([aria-modal="false"]):not([data-closed]):not([hidden])',
  "dialog[open]",
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="media-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sidebar"][data-mobile="true"]:is([data-open],[data-ending-style])',
].join(",");
export const OPEN_SHEET_SELECTOR = '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])';

/** Whether a key belongs to a dialog: pressed inside one, or while a modal is open or closing. */
export function isKeyForDialog({ target }: KeyboardEvent): boolean {
  return (
    (target instanceof Element &&
      target.closest('[role="dialog"], [role="alertdialog"]') !== null) ||
    document.querySelector(`${OPEN_MODAL_DIALOG_SELECTOR},${OPEN_SHEET_SELECTOR}`) !== null
  );
}
