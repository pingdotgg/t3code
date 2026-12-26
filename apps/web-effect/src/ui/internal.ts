import { extendTailwindMerge } from "tailwind-merge";

/**
 * apps/web portals popups to <body>; the kit's sit in the top layer but still inherit from where
 * the view draws them, so reset the type a trigger's container may set (a `font-medium` header).
 */
export const POPUP_TYPE_RESET = "font-normal not-italic normal-case tracking-normal text-start";

/** The popup surface shared by menus, selects and popovers (apps/web's `dropdown-glass`). */
export const POPUP_SURFACE = `${POPUP_TYPE_RESET} dropdown-glass rounded-lg text-popover-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none will-change-[scale] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]`;

/** Enter/exit transition driven by the kit's `data-starting-style` / `data-ending-style`. */
export const POPUP_TRANSITION =
  "origin-(--transform-origin) transition-[scale,opacity] duration-150 data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0 data-instant:transition-none";

/** The positioner is a manual popover; `index.css` strips the UA popover box off this slot. */
export const POSITIONER_SLOT = "popup-positioner";

/** A positioner whose trigger scrolled out of view hides, keeping its focus, as apps/web's do. */
export const ANCHOR_HIDDEN = "data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0";

type ClassToken = string | false | null | undefined;

// Same extension as apps/web's `cn`, so custom sizes aren't read as colors.
const twMerge = extendTailwindMerge({
  extend: { theme: { text: ["2xs", "3xs", "4xs", "5xs"] } },
});

/** Joins class tokens with later tokens winning conflicts, as apps/web's `cn` does. */
export const mergeClasses = (...tokens: ReadonlyArray<ClassToken>): string =>
  twMerge(tokens.filter((token): token is string => typeof token === "string" && token !== ""));

/** apps/web's popover and menu popups sit 4px from their trigger; the kit defaults to 0. */
export const POPUP_SIDE_OFFSET = 4;

/** apps/web's chosen row in Windows contrast themes: the system highlight, which themes keep. */
export const FORCED_COLORS_SELECTED =
  "forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]!";

/** apps/web's keyboard-highlighted menu item or dropdown option in Windows contrast themes. */
export const HIGHLIGHTED_FORCED_COLORS =
  "forced-colors:data-highlighted:bg-[Highlight]! forced-colors:data-highlighted:text-[HighlightText]! forced-colors:data-highlighted:forced-color-adjust-none forced-colors:data-highlighted:[&_*]:text-[HighlightText]! forced-colors:data-highlighted:[&_[data-slot=kbd]]:bg-transparent!";

/** apps/web's keyboard-highlighted picker row (ComboboxItem) in Windows contrast themes. */
export const PICKER_HIGHLIGHTED_FORCED_COLORS =
  "forced-colors:data-highlighted:bg-[Highlight]! forced-colors:data-highlighted:text-[HighlightText]! forced-colors:data-highlighted:forced-color-adjust-none forced-colors:data-highlighted:[&_*]:text-[HighlightText]! forced-colors:data-highlighted:[&_*]:bg-transparent! forced-colors:data-highlighted:[&_*]:border-[ButtonText]!";

/** apps/web's CommandItem `active` row (the palette's and composer menu's own) in contrast themes. */
export const ACTIVE_ITEM_FORCED_COLORS = `${FORCED_COLORS_SELECTED} forced-colors:[&_[data-slot=kbd]]:bg-transparent!`;

/** `own` after a consumer's inline style, as the kit adds its own. */
export const withStyle = (consumer: unknown, own: string): string =>
  typeof consumer !== "string" || consumer.trim() === ""
    ? own
    : `${consumer.replace(/;\s*$/, "")};${own}`;
