import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { ChevronDown, ChevronUp, type IconNode } from "lucide";

import { LucideIcon } from "../../ui/index.ts";

// apps/web threadDetailsPanelStyles and ThreadDetailsControl's parts, shared by the details card's
// rows.

const HOVER =
  "hover:!bg-black/[0.035] data-pressed:!bg-black/[0.035] dark:hover:!bg-white/[0.08] dark:data-pressed:!bg-white/[0.08]";
const SPLIT_BUTTON_SURFACE = `bg-transparent shadow-none ${HOVER} data-popup-open:!bg-black/[0.035] dark:data-popup-open:!bg-white/[0.08]`;

const CONTROL_BASE =
  "relative inline-flex shrink-0 cursor-pointer items-center whitespace-nowrap border outline-none transition-[box-shadow,scale] [&:active:not([aria-haspopup])]:scale-[0.97] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background [&_svg]:pointer-events-none [&_svg]:shrink-0 disabled:pointer-events-none disabled:opacity-64 aria-disabled:cursor-not-allowed aria-disabled:opacity-64";
const CONTROL =
  "h-8 min-w-0 rounded-lg border-transparent gap-2.5 px-2.5 text-left text-[13px] font-medium text-foreground/80";

export const ROW = `${CONTROL_BASE} ${CONTROL} w-full justify-start bg-transparent shadow-none ${HOVER}`;
/** A row whose text wraps to two lines, as the pull request title row. */
export const TITLE_ROW = `${ROW} h-auto min-h-8 items-start pt-1.5 pb-0 disabled:opacity-100 [&>svg]:mt-px [&>span:first-child]:mt-px`;
export const SPLIT = `group/details-split flex w-full items-center rounded-lg ${HOVER} has-[[data-popup-open]]:bg-black/[0.035] dark:has-[[data-popup-open]]:bg-white/[0.08]`;
export const SPLIT_PRIMARY = `${CONTROL_BASE} ${CONTROL} flex-1 justify-start rounded-e-none ${SPLIT_BUTTON_SURFACE}`;
export const SPLIT_SECONDARY = `${CONTROL_BASE} ${CONTROL} h-auto min-h-8 w-8 self-stretch justify-center rounded-s-none px-0 ${SPLIT_BUTTON_SURFACE}`;
export const SPLIT_DIVIDER =
  "h-4 w-px shrink-0 bg-transparent group-hover/details-split:bg-border/65 group-has-[[data-popup-open]]/details-split:bg-border/65";
// apps/web's inlinePrimary and inlineMeta parts: a row's main button and a control at its end.
const INLINE = `${CONTROL_BASE} ${CONTROL} border-0 px-2 bg-transparent shadow-none`;
export const INLINE_PRIMARY = `${INLINE} flex-1 justify-start hover:text-foreground max-sm:h-auto max-sm:min-h-8 max-sm:py-1.5`;
export const INLINE_META = `${INLINE} min-w-8 justify-center`;
const META_BASE = `${CONTROL_BASE} gap-1 rounded-md border-transparent px-1.5 text-xs font-medium shadow-none`;
export const META = `${META_BASE} h-6 text-muted-foreground bg-transparent ${HOVER}`;
// apps/web's checks part: a 20px control whose inset focus ring stays clear of the labels, and
// which shrinks so its count truncates beside the row's action.
const COMPACT = "h-5 focus-visible:ring-1 focus-visible:ring-offset-0 pointer-coarse:h-8";
export const CHECKS_ROW = `${CONTROL_BASE.replace(" shrink-0", "")} ${COMPACT} min-w-0 shrink gap-1 rounded-md border-0 bg-transparent px-1.5 text-xs font-normal text-muted-foreground shadow-none ${HOVER}`;
export const CHECKS_ROW_FAILING = `${CHECKS_ROW.replace(" text-muted-foreground", "")} text-destructive hover:text-destructive`;
export const ICON_ACTION = `${CONTROL_BASE} size-6 justify-center rounded-md border-transparent bg-transparent p-0 shadow-none ${HOVER}`;
/** apps/web THREAD_DETAILS_PANEL_LABEL_CLASS: trims the label box to its cap height. */
export const LABEL = "[text-box:trim-both_cap_alphabetic] overflow-x-clip overflow-y-visible";
export const ICON_CLASS = "size-4 shrink-0 text-muted-foreground";
export const SECTION = "px-2 pt-2 pb-2.5";
export const SECTION_RULE = "border-t border-border/65";

export const TONE_PRIMARY = `${META_BASE} h-5 focus-visible:ring-1 focus-visible:ring-offset-0 bg-black/[0.035] text-foreground/80 hover:text-foreground hover:!bg-black/[0.06] dark:bg-white/[0.08] dark:hover:!bg-white/[0.12]`;
export const TONE_DESTRUCTIVE = `${META_BASE} h-5 focus-visible:ring-1 focus-visible:ring-offset-0 text-destructive hover:text-destructive bg-destructive/10 hover:!bg-destructive/16 dark:hover:!bg-destructive/16`;
export const TONE_MUTED = "text-muted-foreground hover:text-foreground/80";

export const icon = <M>(h: Html.H<M>, node: IconNode, extra = "") =>
  LucideIcon(h, node, { size: 16 }).attr("class", `${ICON_CLASS} ${extra}`.trim());

/** apps/web ThreadDetailsMoreButton's icon. */
export const moreIcon = <M>(h: Html.H<M>, expanded: boolean) =>
  LucideIcon(h, expanded ? ChevronUp : ChevronDown, { size: 16 }).attr("class", "size-4 shrink-0");

/** apps/web ThreadDetailsSection's heading: a small label, with icon actions at its end. */
export const sectionHeading = <M>(
  h: Html.H<M>,
  id: string,
  title: string,
  actions: ReadonlyArray<View.Content<M>> = [],
) =>
  h.div
    .class("mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5")
    .children(
      h.h3
        .attr("id", id)
        .class("min-w-0 truncate text-2xs font-medium text-muted-foreground select-none")
        .children(title),
      actions.length > 0 && h.div.class("flex shrink-0 items-center gap-0.5").children(...actions),
    );

/** Row actions that appear on hover or focus, and always on touch screens. */
export const HOVER_REVEAL =
  "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100";
