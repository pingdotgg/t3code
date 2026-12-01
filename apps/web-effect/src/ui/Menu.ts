import { Mount, type Component, type View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Menu as KitMenu, type MenuEvents } from "@effect/ui-kit";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { Icons } from "../components/Icons.ts";
import { LucideIcon, type LucideIconNode } from "./Lucide.ts";
import {
  POPUP_SURFACE,
  POPUP_TRANSITION,
  POSITIONER_SLOT,
  withBaseClass,
  POPUP_SIDE_OFFSET,
} from "./internal.ts";

// apps/web's menu.tsx look over ui-kit's headless `Menu`, which owns open-state wiring, focus,
// typeahead, placement and ARIA. Draw the trigger with `Button(h, { element: menu.trigger(...) })`
// and the popup with `Popup` + `Item`; `ContextMenu` parts work with every helper here.

/** ui-kit's `Menu`, 4px from its trigger unless `sideOffset` says otherwise. */
export const Root = <Msg, RV = never, RF = never>(
  h: View.HelperBase<Msg, unknown>,
  options: Parameters<typeof KitMenu<Msg, RV, RF>>[1],
) =>
  KitMenu<Msg, RV, RF>(h, {
    ...options,
    props: { ...options.props, sideOffset: options.props.sideOffset ?? POPUP_SIDE_OFFSET },
  });

export type MenuParts = Component.Headless.Parts<typeof KitMenu>;

/** Maps the kit's events onto the three a caller usually cares about; the rest are ignored. */
export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onOpen?: ((triggerId: string | null) => M | undefined) | undefined;
      readonly onClose: () => M | undefined;
      readonly onPick?:
        | ((value: string, checked: boolean | undefined) => M | undefined)
        | undefined;
    },
  ) =>
  (event: MenuEvents): M | undefined => {
    switch (event._tag) {
      case "RequestedOpen":
        return handlers.onOpen?.(event.triggerId);
      case "RequestedClose":
        return handlers.onClose();
      case "Picked":
        return handlers.onPick?.(event.value, event.checked);
      default:
        return undefined;
    }
  };

const ITEM =
  "flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-base text-foreground sm:min-h-7 sm:text-sm outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-popup-open:bg-accent data-[variant=destructive]:text-destructive-foreground [&>[aria-hidden]]:shrink-0 [&>[aria-hidden]:not([class*='opacity-'])]:opacity-80 [&>[aria-hidden]:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:[&>[aria-hidden]:not([class*='text-'])]:text-current";

const CHECK_ITEM =
  "grid min-h-8 cursor-pointer select-none grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 rounded-sm py-1 ps-2 pe-4 text-base text-foreground sm:min-h-7 sm:text-sm outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground";

/**
 * The positioned popup. Chain the items on the result; it sits inside the kit's positioner.
 */
export const Popup = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "positioner" | "popup" | "mounted">,
  options: {
    /** `content` sizes it to its widest item; `context` is apps/web's 8rem context-menu minimum. */
    readonly width?: "default" | "content" | "context";
  } = {},
) => {
  const surface = () =>
    menu.popup(
      withBaseClass(
        h.div.attr("data-slot", "menu-popup"),
        POPUP_SURFACE,
        POPUP_TRANSITION,
        "max-h-(--available-height) max-w-[calc(100vw-2rem)] overflow-y-auto p-1",
        options.width === "content"
          ? "w-max min-w-0"
          : options.width === "context"
            ? "min-w-32 max-w-sm"
            : "min-w-[min(10rem,calc(100vw-2rem))]",
      ),
    );
  // As Base UI's menus: the items mount only while the popup shows (its exit transition
  // included), so a closed menu with hundreds of items costs one empty popup.
  return surface().forward((popup) =>
    menu
      .positioner(withBaseClass(h.div.attr("data-slot", POSITIONER_SLOT), "z-[130] outline-none"))
      .children(menu.mounted ? popup : surface()),
  );
};

/**
 * An action item; `value` must be in the menu's `items`. For a submenu, stack its trigger on the
 * result: `submenu.submenuTrigger(Menu.Item(h, menu, { value, closeOnClick: false }))`.
 */
export const Item = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "item">,
  options: {
    readonly value: string;
    readonly variant?: "default" | "destructive" | undefined;
    readonly inset?: boolean | undefined;
    readonly closeOnClick?: boolean | undefined;
  },
) =>
  menu.item({
    element: withBaseClass(
      h.div.attr("data-slot", "menu-item").attr("data-variant", options.variant ?? "default"),
      ITEM,
      options.inset ? "ps-8" : "",
    ),
    value: options.value,
    closeOnClick: options.closeOnClick,
  });

/**
 * The parent's item that opens a submenu drawn inside the parent's popup: hover opens it, and so
 * does a click (as apps/web's menus do). End it with `SubmenuChevron(h)`.
 */
export const SubmenuTrigger = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "item">,
  submenu: Pick<MenuParts, "submenuTrigger">,
  options: {
    readonly value: string;
    readonly variant?: "default" | "destructive" | undefined;
    /**
     * The submenu's open message. The kit opens a hover-enabled submenu only on hover or the
     * keyboard, ignoring a mouse click; this makes a click open it too, as apps/web's do.
     */
    readonly onOpen?: M | undefined;
  },
) => {
  const { onOpen } = options;
  const trigger = submenu.submenuTrigger(
    Item(h, menu, { value: options.value, variant: options.variant, closeOnClick: false }),
  );
  return onOpen === undefined ? trigger : trigger.on("click", () => onOpen);
};

/** The chevron a submenu's trigger item ends with. */
export const SubmenuChevron = <M>(h: Html.H<M>) =>
  h.span.class("ms-auto inline-flex opacity-70").children(Icons.chevronRight(h, 12));

// apps/web's menu check: its own path, not lucide's `check`.
const MENU_CHECK: LucideIconNode = [["path", { d: "M5.252 12.7 10.2 18.63 18.748 5.37" }]];

/** A checkbox item: a check column, then the children. It stays open when picked; `checked` comes from its `items` entry. */
export const CheckboxItem = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "checkboxItem" | "checkboxItemIndicator">,
  options: { readonly value: string; readonly closeOnClick?: boolean },
) =>
  menu
    .checkboxItem({
      element: withBaseClass(h.div.attr("data-slot", "menu-checkbox-item"), CHECK_ITEM),
      value: options.value,
      closeOnClick: options.closeOnClick,
    })
    .children(
      menu
        .checkboxItemIndicator({
          element: h.span.class("col-start-1 flex data-unchecked:invisible"),
          value: options.value,
          keepMounted: true,
        })
        ?.children(
          LucideIcon(h, MENU_CHECK, { size: 16 }).attr(
            "class",
            "pointer-events-none size-4.5 shrink-0 sm:size-4",
          ),
        ) ?? null,
    );

const RADIO_ITEM =
  "[&_svg]:-mx-0.5 flex min-h-8 cursor-pointer select-none items-center rounded-sm px-2 py-1 text-base text-foreground sm:min-h-7 sm:text-sm outline-none data-checked:bg-foreground/[0.08] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground";

/**
 * A radio item inside `menu.radioGroup(h.div)`, checked by its `items` entry. As apps/web's, the checked row is tinted and has no
 * check column; put `RadioItemIndicator` in the children where a row wants a check.
 */
export const RadioItem = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "radioItem">,
  options: { readonly value: string; readonly closeOnClick?: boolean },
) =>
  menu.radioItem({
    element: withBaseClass(h.div.attr("data-slot", "menu-radio-item"), RADIO_ITEM),
    value: options.value,
    closeOnClick: options.closeOnClick,
  });

/** The check apps/web's `MenuRadioItemIndicator` draws inside a radio item while it's checked. */
export const RadioItemIndicator = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "radioItemIndicator">,
  options: { readonly value: string },
) =>
  menu
    .radioItemIndicator({
      element: h.span
        .attr("data-slot", "menu-radio-item-indicator")
        .attr("aria-hidden", "true")
        .class("flex shrink-0"),
      value: options.value,
    })
    ?.children(Icons.check(h, 14)) ?? null;

export const GroupLabel = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "groupLabel">,
  options: { readonly group: string; readonly inset?: boolean },
) =>
  menu.groupLabel({
    element: withBaseClass(
      h.div.attr("data-slot", "menu-label"),
      "px-2 py-1.5 text-xs font-medium text-muted-foreground",
      options.inset ? "ps-8" : "",
    ),
    group: options.group,
  });

export const Separator = <M>(h: Html.H<M>, menu: Pick<MenuParts, "separator">) =>
  menu.separator(
    withBaseClass(h.div.attr("data-slot", "menu-separator"), "mx-2 my-1 h-px bg-border"),
  );

/** A keyboard hint at the end of an item. */
export const Shortcut = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.kbd.attr("data-slot", "menu-shortcut"),
    "ms-auto font-sans text-xs font-medium tracking-widest text-secondary-label",
  );

/** A count or short value at the end of an item. */
export const Detail = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.span.attr("data-slot", "menu-item-detail"),
    "ms-auto shrink-0 ps-4 tabular-nums text-secondary-label",
  );

// The kit can close the menu before its own guard cancels the field's Escape, and an enclosing
// dialog then takes the same key and closes too. Cancelling it on the field keeps it to the menu.
/** Mount it on the field drawn with `menu.input`: `h.input.onMount(Menu.KeepEscapeInMenu({}))`. */
export const KeepEscapeInMenu = Mount.makeStream(
  "KeepEscapeInMenu",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !event.isComposing) event.preventDefault();
          };
          node.addEventListener("keydown", onKeyDown);
          return onKeyDown;
        }),
        (onKeyDown) => Effect.sync(() => node.removeEventListener("keydown", onKeyDown)),
      ),
    ),
);
