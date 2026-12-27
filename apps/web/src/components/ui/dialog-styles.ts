const DIALOG_BACKDROP_BASE_CLASS =
  "fixed inset-0 z-50 transition-all duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0";

const DIALOG_BACKDROP_CLASS = `dialog-backdrop ${DIALOG_BACKDROP_BASE_CLASS}`;
const DIALOG_MEDIA_BACKDROP_CLASS = `${DIALOG_BACKDROP_BASE_CLASS} bg-black/75 backdrop-blur-none`;

// Electron drag regions ignore z-index, so without no-drag a click over a header drag strip never reaches the page.
const DIALOG_VIEWPORT_CLASS =
  "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]";
const DIALOG_VIEWPORT_MOBILE_SHEET_CLASS = "max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12";

// Placement only, without the open and close motion.
const DIALOG_POPUP_LAYOUT_CLASS =
  "relative flex min-h-0 w-full min-w-0 flex-col outline-none [-webkit-app-region:no-drag]";

const DIALOG_POPUP_BASE_CLASS = `-translate-y-[calc(1.25rem*var(--nested-dialogs))] ${DIALOG_POPUP_LAYOUT_CLASS} scale-[calc(1-0.1*var(--nested-dialogs))] opacity-[calc(1-0.1*var(--nested-dialogs))] transition-[scale,opacity,translate] duration-200 ease-in-out will-change-transform data-nested:data-ending-style:translate-y-8 data-nested:data-starting-style:translate-y-8 data-nested-dialog-open:origin-top data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0`;

const DIALOG_SURFACE_CLASS = "dialog-glass rounded-(--dialog-radius) border";
const DIALOG_POPUP_CLASS = `${DIALOG_SURFACE_CLASS} ${DIALOG_POPUP_BASE_CLASS}`;
// The middle row of the viewport grid, shared by dialogs and alert dialogs.
const DIALOG_POPUP_PLACEMENT_CLASS = "row-start-2 max-h-full text-popover-foreground";
const DIALOG_MEDIA_POPUP_CLASS = `${DIALOG_POPUP_BASE_CLASS} max-h-[92vh] w-auto max-w-[92vw] overflow-visible rounded-none border border-transparent bg-transparent p-0 shadow-none`;

const DIALOG_MOBILE_SHEET_CLASS =
  "max-sm:max-w-none max-sm:rounded-none max-sm:border-x-0 max-sm:border-t max-sm:border-b-0 max-sm:opacity-[calc(1-min(var(--nested-dialogs),1))] max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4";

/**
 * Widths for dialogs and alert dialogs. sm: a short confirmation; md: a form of a few fields;
 * lg (default): a form with a panel; xl and 2xl: forms with side-by-side fields or previews;
 * 3xl and 4xl: browsers and editors.
 */
const DIALOG_SIZE_CLASS = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-lg",
  xl: "max-w-xl",
  "2xl": "max-w-2xl",
  "3xl": "max-w-3xl",
  "4xl": "max-w-4xl",
} as const;

type DialogSize = keyof typeof DIALOG_SIZE_CLASS;

const DIALOG_HEADER_CLASS = "flex flex-col gap-1.5 p-6 max-sm:pb-4";

// On phones the footer stacks, and index.css orders its children: content such as a switch
// first, then the actions with the last (primary) one on top.
const DIALOG_FOOTER_CLASS =
  "flex flex-col gap-2 px-6 sm:flex-row sm:flex-wrap sm:justify-end sm:rounded-b-[calc(var(--dialog-radius)-1px)]";
const DIALOG_FOOTER_BORDER_CLASS = "border-t border-border/60 py-4";

const DIALOG_TITLE_CLASS = "wrap-anywhere font-semibold text-lg leading-snug tracking-tight";
const DIALOG_DESCRIPTION_CLASS = "text-muted-foreground text-sm";

export {
  DIALOG_BACKDROP_CLASS,
  DIALOG_DESCRIPTION_CLASS,
  DIALOG_FOOTER_BORDER_CLASS,
  DIALOG_FOOTER_CLASS,
  DIALOG_HEADER_CLASS,
  DIALOG_MEDIA_BACKDROP_CLASS,
  DIALOG_MOBILE_SHEET_CLASS,
  DIALOG_POPUP_CLASS,
  DIALOG_POPUP_LAYOUT_CLASS,
  DIALOG_POPUP_PLACEMENT_CLASS,
  DIALOG_MEDIA_POPUP_CLASS,
  DIALOG_SIZE_CLASS,
  DIALOG_SURFACE_CLASS,
  DIALOG_TITLE_CLASS,
  DIALOG_VIEWPORT_CLASS,
  DIALOG_VIEWPORT_MOBILE_SHEET_CLASS,
  type DialogSize,
};
