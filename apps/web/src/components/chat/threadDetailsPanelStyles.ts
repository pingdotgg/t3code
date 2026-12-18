const THREAD_DETAILS_PANEL_RESTING_BUTTON_SURFACE_CLASS = "bg-transparent shadow-none";

const THREAD_DETAILS_PANEL_HOVER_SURFACE_CLASS =
  "transition-colors hover:!bg-foreground/5 data-pressed:!bg-foreground/5 dark:hover:!bg-foreground/8 dark:data-pressed:!bg-foreground/8";

const THREAD_DETAILS_PANEL_HALF_HOVER_SURFACE_CLASS =
  "transition-colors hover:bg-foreground/5 dark:hover:bg-foreground/8";

const THREAD_DETAILS_PANEL_ROW_SURFACE_CLASS = `${THREAD_DETAILS_PANEL_RESTING_BUTTON_SURFACE_CLASS} ${THREAD_DETAILS_PANEL_HOVER_SURFACE_CLASS}`;
const THREAD_DETAILS_PANEL_SPLIT_BUTTON_SURFACE_CLASS = `${THREAD_DETAILS_PANEL_ROW_SURFACE_CLASS} data-popup-open:!bg-foreground/5 dark:data-popup-open:!bg-foreground/8`;
const THREAD_DETAILS_PANEL_SPLIT_GROUP_SURFACE_CLASS = `${THREAD_DETAILS_PANEL_HOVER_SURFACE_CLASS} has-[[data-popup-open]]:bg-foreground/5 dark:has-[[data-popup-open]]:bg-foreground/8`;

export const THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS = "gap-2.5 px-2.5 text-left";

export const THREAD_DETAILS_PANEL_LABEL_CLASS =
  "[text-box:trim-both_cap_alphabetic] overflow-x-clip overflow-y-visible";

const THREAD_DETAILS_PANEL_CONTROL_CLASS = `h-8 min-w-0 rounded-xl border-transparent ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-foreground/90`;

export const THREAD_DETAILS_PANEL_INLINE_CLASS = `${THREAD_DETAILS_PANEL_CONTROL_CLASS} border-0 px-2 ${THREAD_DETAILS_PANEL_RESTING_BUTTON_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_ROW_CLASS = `${THREAD_DETAILS_PANEL_CONTROL_CLASS} w-full justify-start ${THREAD_DETAILS_PANEL_ROW_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_SELECT_ROW_CLASS = `${THREAD_DETAILS_PANEL_ROW_CLASS} gap-0 px-0 [&_[data-slot=select-icon]]:-me-px [&_[data-slot=select-icon]]:relative [&_[data-slot=select-icon]]:flex [&_[data-slot=select-icon]]:h-full [&_[data-slot=select-icon]]:w-8 [&_[data-slot=select-icon]]:shrink-0 [&_[data-slot=select-icon]]:items-center [&_[data-slot=select-icon]]:justify-center [&_[data-slot=select-icon]]:before:absolute [&_[data-slot=select-icon]]:before:-left-px [&_[data-slot=select-icon]]:before:top-1/2 [&_[data-slot=select-icon]]:before:h-4 [&_[data-slot=select-icon]]:before:w-px [&_[data-slot=select-icon]]:before:-translate-y-1/2 [&_[data-slot=select-icon]]:before:bg-transparent hover:[&_[data-slot=select-icon]]:before:bg-border/65 data-popup-open:[&_[data-slot=select-icon]]:before:bg-border/65 [&_[data-slot=select-icon]>svg]:me-0 [&_[data-slot=select-icon]>svg]:size-4 [&_[data-slot=select-icon]>svg]:text-muted-foreground [&_[data-slot=select-icon]>svg]:opacity-100`;

// The row keeps its soft fill while each half stacks a second one, like the split controls nearby.
export const THREAD_DETAILS_PANEL_SELECT_LABEL_CLASS = `flex h-full min-w-0 flex-1 items-center rounded-s-xl ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} ${THREAD_DETAILS_PANEL_HALF_HOVER_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_SELECT_ICON_CLASS = `rounded-e-xl ${THREAD_DETAILS_PANEL_HALF_HOVER_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS = `h-8 w-full min-w-0 justify-start rounded-xl border border-transparent ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-foreground/90 sm:h-8 sm:text-sm`;

export const THREAD_DETAILS_PANEL_ICON_CLASS = "size-4 shrink-0 text-muted-foreground";

export const THREAD_DETAILS_PANEL_CHEVRON_CLASS = "size-4 shrink-0 text-muted-foreground";

export const THREAD_DETAILS_PANEL_ICON_ACTION_CLASS = `size-6 justify-center rounded-lg border-transparent bg-transparent p-0 sm:size-6 ${THREAD_DETAILS_PANEL_ROW_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_META_ACTION_CLASS = `h-6 gap-1 rounded-lg border-transparent px-1.5 text-xs font-medium text-muted-foreground ${THREAD_DETAILS_PANEL_ROW_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS = `group/details-split flex w-full items-center rounded-xl ${THREAD_DETAILS_PANEL_SPLIT_GROUP_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_SPLIT_PRIMARY_CLASS = `${THREAD_DETAILS_PANEL_CONTROL_CLASS} flex-1 justify-start rounded-e-none ${THREAD_DETAILS_PANEL_SPLIT_BUTTON_SURFACE_CLASS}`;

export const THREAD_DETAILS_PANEL_SPLIT_SECONDARY_CLASS = `${THREAD_DETAILS_PANEL_CONTROL_CLASS} h-auto min-h-8 w-8 self-stretch justify-center rounded-s-none px-0 ${THREAD_DETAILS_PANEL_SPLIT_BUTTON_SURFACE_CLASS}`;

// The split hairline shows only while the pair is in use, so resting rows read as plain rows.
export const THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS =
  "h-4 w-px shrink-0 bg-transparent transition-colors group-hover/details-split:bg-border/65 group-has-[[data-popup-open]]/details-split:bg-border/65";

export const BACKGROUND_WORK_TOOLTIP = {
  side: "top",
  align: "center",
  sideOffset: 4,
  collisionAvoidance: { align: "shift", fallbackAxisSide: "none" },
} as const;
