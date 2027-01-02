import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import {
  Menu as KitMenu,
  type MenuChangeReason,
  MenuEvents,
  type MenuHighlightReason,
} from "effect/ui/kit";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { Icons } from "../components/Icons.ts";
import { windowControlsOverlayHeight } from "../lib/nativeTitlebar.ts";
import { TrackHoverIntent, attrSelector } from "./hoverIntent.ts";
import { LucideIcon, type LucideIconNode } from "./Lucide.ts";
import {
  POPUP_SURFACE,
  POPUP_TRANSITION,
  ANCHOR_HIDDEN,
  POSITIONER_SLOT,
  mergeClasses,
  POPUP_SIDE_OFFSET,
  HIGHLIGHTED_FORCED_COLORS,
} from "./internal.ts";

// apps/web's menu.tsx look over ui-kit's headless `Menu`, which owns open-state wiring, focus,
// typeahead, placement and ARIA. Draw the trigger with `Button(h, { element: menu.trigger(...) })`
// and the popup with `Popup` + `Item`; `ContextMenu` parts work with every helper here.

// The hover closes a trip toward a submenu holds: the kit's own, and the parent highlighting
// another item. Escape, presses and focus still close it.
const heldClose = (event: MenuEvents) =>
  event._tag === "RequestedClose" &&
  (event.reason === "trigger-hover" || event.reason === "sibling-open");

// The kit's own padding from the viewport's edges.
const EDGE_PADDING = 5;

/**
 * apps/web contextMenuFallback: a menu at the pointer stays below the window controls overlay,
 * which Windows and Linux draw over the page whatever the menu's z-index.
 */
export const clearOfWindowControls = <P extends { readonly collisionPadding?: unknown }>(
  props: P,
): P => {
  if (props.collisionPadding !== undefined) return props;
  const overlay = windowControlsOverlayHeight();
  return overlay === 0
    ? props
    : {
        ...props,
        collisionPadding: {
          top: overlay + EDGE_PADDING,
          right: EDGE_PADDING,
          bottom: EDGE_PADDING,
          left: EDGE_PADDING,
        },
      };
};

/**
 * ui-kit's `Menu`, 4px from its trigger unless `sideOffset` says otherwise. A submenu
 * (`parentItem`) gets apps/web's hover intent. Its events go straight to the caller: a wrapping
 * component's extra message step loses a pick to the root menu closing first.
 */
export const Root = <Msg, RV = never, RF = never>(
  h: View.HelperBase<Msg, unknown>,
  options: Parameters<typeof KitMenu<Msg, RV, RF>>[1],
) => {
  const withOffset = {
    ...options.props,
    sideOffset: options.props.sideOffset ?? POPUP_SIDE_OFFSET,
  };
  // A rect anchor is a point the caller opened the menu at, as a right-click.
  const props =
    typeof withOffset.anchor === "object" ? clearOfWindowControls(withOffset) : withOffset;
  const { onEmit, view } = options;
  const parentItem = props.parentItem;
  if (parentItem === undefined || onEmit === undefined) {
    return KitMenu<Msg, RV, RF>(h, { ...options, props });
  }
  const emit = (event: MenuEvents) => {
    if (typeof onEmit === "function") return onEmit(event);
    switch (event._tag) {
      case "RequestedOpen":
        return onEmit.RequestedOpen(event);
      case "RequestedClose":
        return onEmit.RequestedClose(event);
      case "Picked":
        return onEmit.Picked(event);
      case "Highlighted":
        return onEmit.Highlighted(event);
      case "RequestedQuery":
        return onEmit.RequestedQuery(event);
      case "Settled":
        return onEmit.Settled(event);
    }
  };
  const submenuKey = `${options.key ?? ""}:${parentItem}`;
  // Hosts without a DOM (stories, SSR) have no pointer trip to hold for.
  const traveling = () =>
    typeof document !== "undefined" &&
    document.querySelector(
      `${attrSelector("data-hover-intent-submenu", submenuKey)}[data-hover-intent-traveling]`,
    ) !== null;
  const closeOnLeave = TrackHoverIntent({
    trigger: "",
    group: null,
    submenu: true,
    hoverId: null,
  }).pipe(
    Mount.map((intent) =>
      intent._tag === "Left"
        ? (emit(MenuEvents.RequestedClose({ reason: "trigger-hover" })) ?? Component.noop)
        : Component.noop,
    ),
  );
  return KitMenu<Msg, RV, RF>(h, {
    ...options,
    props,
    // Read at emit time: the trip starts in the same pointer event as the kit's close request.
    onEmit: (event) => (props.open && heldClose(event) && traveling() ? undefined : emit(event)),
    view: (submenu) =>
      view({
        ...submenu,
        popup: View.wrapPart(submenu.popup, <B extends View.PartTarget<"div">>(builder: B) =>
          submenu.open
            ? submenu
                .popup(builder)
                .attr("data-hover-intent-submenu", submenuKey)
                .onMount(closeOnLeave)
            : submenu.popup(builder),
        ),
      }),
  });
};

export type MenuParts = Component.Headless.Parts<typeof KitMenu>;

/** Maps the kit's events onto the ones a caller usually cares about; the rest are ignored. */
export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onOpen?: ((triggerId: string | null) => M | undefined) | undefined;
      /** `reason`: how it closed, such as `"escape-key"` or `"item-press"`. */
      readonly onClose: (reason: MenuChangeReason) => M | undefined;
      readonly onPick?:
        | ((value: string, checked: boolean | undefined) => M | undefined)
        | undefined;
      /** The item the keyboard or pointer now highlights, such as for a shortcut acting on it. */
      readonly onHighlight?:
        | ((value: string | null, reason: MenuHighlightReason) => M | undefined)
        | undefined;
    },
  ) =>
  (event: MenuEvents): M | undefined => {
    switch (event._tag) {
      case "RequestedOpen":
        return handlers.onOpen?.(event.triggerId);
      case "RequestedClose":
        return handlers.onClose(event.reason);
      case "Picked":
        return handlers.onPick?.(event.value, event.checked);
      case "Highlighted":
        return handlers.onHighlight?.(event.value, event.reason);
      default:
        return undefined;
    }
  };

const OPEN_SUBMENU_FORCED_COLORS =
  "forced-colors:data-popup-open:bg-[Highlight]! forced-colors:data-popup-open:text-[HighlightText]! forced-colors:data-popup-open:forced-color-adjust-none forced-colors:data-popup-open:[&_*]:text-[HighlightText]! forced-colors:data-popup-open:[&_[data-slot=kbd]]:bg-transparent!";

const ITEM = `flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-base text-foreground sm:min-h-7 sm:text-sm outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-popup-open:bg-accent data-[variant=destructive]:text-destructive-foreground [&>[aria-hidden]]:shrink-0 [&>[aria-hidden]:not([class*='opacity-'])]:opacity-80 [&>[aria-hidden]:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:[&>[aria-hidden]:not([class*='text-'])]:text-current ${HIGHLIGHTED_FORCED_COLORS} ${OPEN_SUBMENU_FORCED_COLORS}`;

const CHECK_ITEM = `grid min-h-8 cursor-pointer select-none grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 rounded-sm py-1 ps-2 pe-4 text-base text-foreground sm:min-h-7 sm:text-sm outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground ${HIGHLIGHTED_FORCED_COLORS}`;

/**
 * The positioned popup. Chain the items on the result; it sits inside the kit's positioner.
 */
const POPUP_MAX_WIDTHS = {
  "56": "max-w-56",
  "72": "max-w-72",
  "96": "max-w-96",
  "28rem": "max-w-[min(28rem,calc(100vw-2rem))]",
  available: "max-w-[min(24rem,var(--available-width))]",
} as const;

const POPUP_MAX_HEIGHTS = {
  "80": "max-h-80",
  "70vh": "max-h-[70vh]",
  "23rem": "max-h-[min(var(--available-height),23rem)]",
} as const;

const POPUP_MIN_WIDTHS = {
  "60": "min-w-60",
  "176px": "min-w-[min(176px,calc(100vw-0.5rem))]",
  "264px": "min-w-[264px]",
} as const;

export interface PopupOptions {
  /**
   * `content` sizes it to its widest item; `context` is apps/web's 8rem context-menu minimum;
   * `96` is fixed, so rows arriving later don't move a popup anchored at its end.
   */
  readonly width?: "default" | "content" | "context" | "96" | undefined;
  /** Caps narrower than the viewport-wide default; `available` also stays within the anchor's side. */
  readonly maxWidth?: keyof typeof POPUP_MAX_WIDTHS | undefined;
  readonly maxHeight?: keyof typeof POPUP_MAX_HEIGHTS | undefined;
  readonly minWidth?: keyof typeof POPUP_MIN_WIDTHS | undefined;
  /** `none` for a popup whose content brings its own padding, such as a search field over a list. */
  readonly padding?: "none" | undefined;
  /** `contained` when an inner list scrolls instead of the popup. */
  readonly overflow?: "contained" | undefined;
}

export const Popup = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "positioner" | "popup" | "mounted">,
  options: PopupOptions = {},
) => {
  const surface = () =>
    menu.popup(
      h.div
        .attr("data-slot", "menu-popup")
        .class(
          mergeClasses(
            POPUP_SURFACE,
            POPUP_TRANSITION,
            "max-h-(--available-height) max-w-[calc(100vw-2rem)] overflow-y-auto p-1",
            options.width === "content"
              ? "w-max min-w-0"
              : options.width === "context"
                ? "min-w-32 max-w-[min(24rem,calc(100vw-0.5rem))]"
                : options.width === "96"
                  ? "w-96"
                  : "min-w-[min(10rem,calc(100vw-2rem))]",
            options.maxWidth === undefined ? null : POPUP_MAX_WIDTHS[options.maxWidth],
            options.maxHeight === undefined ? null : POPUP_MAX_HEIGHTS[options.maxHeight],
            options.minWidth === undefined ? null : POPUP_MIN_WIDTHS[options.minWidth],
            options.padding === "none" ? "p-0" : null,
            options.overflow === "contained" ? "overflow-hidden" : null,
          ),
        ),
    );
  // As Base UI's menus: the items mount only while the popup shows (its exit transition
  // included), so a closed menu with hundreds of items costs one empty popup.
  return surface().forward((popup) =>
    menu
      .positioner(
        h.div
          .attr("data-slot", POSITIONER_SLOT)
          .class(mergeClasses("z-[130] outline-none", ANCHOR_HIDDEN)),
      )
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
    /** Marks the current choice in a plain item list, such as a picker without radio items. */
    readonly selected?: boolean | undefined;
  },
) =>
  menu.item({
    element: h.div
      .attr("data-slot", "menu-item")
      .attr("data-variant", options.variant ?? "default")
      .attr("data-checked", options.selected ? "" : undefined)
      .class(
        mergeClasses(
          ITEM,
          options.inset ? "ps-8" : "",
          options.selected === undefined ? null : "data-checked:bg-foreground/[0.08]",
        ),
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

/**
 * A checkbox item: a check column, then the children (`end` puts the check after them). It stays
 * open when picked; `checked` comes from its `items` entry.
 */
export const CheckboxItem = <M>(
  h: Html.H<M>,
  menu: Pick<MenuParts, "checkboxItem" | "checkboxItemIndicator">,
  options: {
    readonly value: string;
    readonly closeOnClick?: boolean;
    readonly indicatorPlacement?: "start" | "end" | undefined;
  },
) =>
  menu
    .checkboxItem({
      element: h.div
        .attr("data-slot", "menu-checkbox-item")
        .class(
          mergeClasses(
            CHECK_ITEM,
            options.indicatorPlacement === "end"
              ? "grid-cols-[minmax(0,1fr)_1rem] gap-3 pe-2"
              : null,
          ),
        ),
      value: options.value,
      closeOnClick: options.closeOnClick,
    })
    .children(
      menu
        .checkboxItemIndicator({
          element: h.span.class(
            options.indicatorPlacement === "end"
              ? "col-start-2 row-start-1 flex items-center justify-center data-unchecked:invisible"
              : "col-start-1 flex data-unchecked:invisible",
          ),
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

const RADIO_ITEM = `[&_svg]:-mx-0.5 flex min-h-8 cursor-pointer select-none items-center rounded-sm px-2 py-1 text-base text-foreground sm:min-h-7 sm:text-sm outline-none data-checked:bg-foreground/[0.08] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground ${HIGHLIGHTED_FORCED_COLORS}`;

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
    element: h.div.attr("data-slot", "menu-radio-item").class(mergeClasses(RADIO_ITEM)),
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
    element: h.div
      .attr("data-slot", "menu-label")
      .class(
        mergeClasses(
          "px-2 py-1.5 text-xs font-medium text-muted-foreground",
          options.inset ? "ps-8" : "",
        ),
      ),
    group: options.group,
  });

export const Separator = <M>(h: Html.H<M>, menu: Pick<MenuParts, "separator">) =>
  menu.separator(
    h.div
      .attr("data-slot", "menu-separator")
      .class(mergeClasses("mx-2 my-1 h-px bg-border forced-colors:bg-[GrayText]")),
  );

/** A keyboard hint at the end of an item. */
export const Shortcut = <M>(h: Html.H<M>) =>
  h.kbd
    .attr("data-slot", "menu-shortcut")
    .class(
      mergeClasses("ms-auto font-sans text-xs font-medium tracking-widest text-secondary-label"),
    );

/** A count or short value at the end of an item. */
export const Detail = <M>(h: Html.H<M>) =>
  h.span
    .attr("data-slot", "menu-item-detail")
    .class(mergeClasses("ms-auto shrink-0 ps-4 tabular-nums text-secondary-label"));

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
