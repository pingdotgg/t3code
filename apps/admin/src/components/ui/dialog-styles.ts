/** Shared by the forms, which are dialogs, and the confirmations, which are alert dialogs. */
export const DIALOG_BACKDROP =
  "dialog-backdrop fixed inset-0 z-50 transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0";
export const DIALOG_VIEWPORT =
  "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12";
export const DIALOG_SURFACE =
  "dialog-glass relative flex min-h-0 w-full min-w-0 flex-col rounded-2xl border text-foreground outline-none transition-[scale,opacity,translate] duration-200 ease-in-out data-ending-style:scale-98 data-ending-style:opacity-0 data-starting-style:scale-98 data-starting-style:opacity-0";
/** A sheet along the bottom edge on a phone. */
export const DIALOG_POPUP = `${DIALOG_SURFACE} row-start-2 max-h-full max-w-lg max-sm:max-w-none max-sm:rounded-none max-sm:border-x-0 max-sm:border-b-0 max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4`;
export const DIALOG_HEADER = "flex flex-col gap-2 p-6 max-sm:pb-4";
export const DIALOG_TITLE = "text-xl leading-snug font-semibold wrap-anywhere";
export const DIALOG_DESCRIPTION = "text-sm text-muted-foreground";
export const DIALOG_PANEL = "flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pt-1 pb-6";
export const DIALOG_FOOTER =
  "flex flex-col-reverse gap-2 border-t bg-muted/72 px-6 py-4 sm:flex-row sm:justify-end sm:rounded-b-[calc(var(--radius-2xl)-1px)]";
