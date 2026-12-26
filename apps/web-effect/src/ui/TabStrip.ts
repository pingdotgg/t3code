import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Renderer from "effect/ui/Renderer";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { ScrollArea as KitScrollArea, Tabs as KitTabs } from "effect/ui/kit";
import { ChevronLeft, ChevronRight } from "lucide";

import { Icons } from "../components/Icons.ts";
import { Button } from "./Button.ts";
import { mergeClasses } from "./internal.ts";
import { LucideIcon } from "./Lucide.ts";
import * as Tooltip from "./Tooltip.ts";

// Panel and terminal tabs on ui-kit's `Tabs` (roving focus, arrow keys, ARIA). Each tab can close
// and reorder: drag it (the dragged id travels in the drag data, so no drag state lives in the
// caller's Model) or press Alt/Ctrl/Cmd+Shift+ArrowLeft/Right on it. Tabs carry no panels; draw
// the active surface beside the strip.

export interface TabStripTab<M> {
  readonly id: string;
  readonly title: string;
  /** The tab's accessible name where it says more than the title, such as "Explorer, running". */
  readonly label?: string | undefined;
  readonly icon?: View.Input<M> | undefined;
  readonly closable?: boolean | undefined;
  /** Shows a dot in the close slot that becomes the close button on hover. */
  readonly dirty?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  /** The close button's name; "Close {title}" by default. */
  readonly closeLabel?: string | undefined;
  /** A tooltip, such as a full path or cwd; the title by default. */
  readonly hint?: string | undefined;
  /** A richer tooltip than `hint`, such as a device tab's title over its "host · version". */
  readonly tooltip?: View.Content<M> | undefined;
  /** A preview tab, which the next one opened replaces: its title shows in italics. */
  readonly italic?: boolean | undefined;
  /** The title's reading direction, for titles the user wrote such as a side chat's. */
  readonly dir?: "ltr" | "rtl" | undefined;
  /** Part of a Shift-click selection, which apps/web's right panel closes together. */
  readonly selected?: boolean | undefined;
}

/** A tab being renamed in place: its title becomes this field until Enter, Escape or a blur. */
export interface TabStripRename<M> {
  readonly id: string;
  readonly value: string;
  readonly label: string;
  readonly onInput: (value: string) => M;
  readonly onCommit: () => M;
  readonly onCancel: () => M;
}

const RenameInput = Html.ref("TabStripRename", "input");

export const RenameFieldMessage = UiSchema.TaggedEnum({
  TypedName: { value: Schema.String },
  PressedEnter: {},
  PressedEscape: {},
  BlurredField: {},
});

export const RenameFieldEvents = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Committed: {},
  Cancelled: {},
});

/** The rename field; it takes focus with its text selected when it appears. */
export const RenameField = Html.component({
  name: "TabStripRenameField",
  props: Schema.Struct({ value: Schema.String, label: Schema.String }),
  model: Schema.Struct({}),
  message: RenameFieldMessage,
  events: RenameFieldEvents,
  restore: false,
}).make({
  init: ($) =>
    $.set({}).run(
      HtmlCommand.focus(RenameInput, () => Component.noop),
      HtmlCommand.select(RenameInput, () => Component.noop),
    ),
  update: {
    TypedName: ($, { value }) => $.emit(RenameFieldEvents.Typed({ value })),
    PressedEnter: ($) => $.emit(RenameFieldEvents.Committed()),
    PressedEscape: ($) => $.emit(RenameFieldEvents.Cancelled()),
    BlurredField: ($) => $.emit(RenameFieldEvents.Committed()),
  },
  view: (h) =>
    h.input
      .ref(RenameInput)
      .attr("aria-label", h.props.label)
      .attr("dir", textDirection(h.props.value) ?? "auto")
      .class("w-24 min-w-0 rounded-sm bg-background px-1 outline-none ring-1 ring-inset ring-ring")
      .value(h.props.value)
      .on("input", ({ value }) => RenameFieldMessage.TypedName({ value }))
      .on(
        "keydown",
        ({ key, composing }) =>
          composing
            ? undefined
            : key === "Enter"
              ? RenameFieldMessage.PressedEnter()
              : key === "Escape"
                ? RenameFieldMessage.PressedEscape()
                : undefined,
        { preventDefault: true },
      )
      .on("blur", RenameFieldMessage.BlurredField()),
});

export type TabStripSize = "sm" | "default";

const DEFAULT_DRAG_TYPE = "application/x-t3-tab";

const TAB_SIZES: Record<TabStripSize, string> = {
  sm: "h-6 max-w-56 text-[11px]",
  default: "h-7 max-w-64 text-xs",
};

/** Where `fromId` ends up when inserted before `beforeIndex` of the current order. */
const finalIndex = (ids: ReadonlyArray<string>, fromId: string, beforeIndex: number) => {
  const from = ids.indexOf(fromId);
  return from < beforeIndex ? beforeIndex - 1 : beforeIndex;
};

export const TabStrip = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    /** The tablist's accessible name. */
    readonly label: string;
    readonly tabs: ReadonlyArray<TabStripTab<M>>;
    readonly activeId: string | null;
    readonly onSelect: (id: string) => M | undefined;
    readonly onClose?: ((id: string) => M | undefined) | undefined;
    /** `toIndex` is the tab's index in the new order. */
    readonly onReorder?: ((fromId: string, toIndex: number) => M | undefined) | undefined;
    /** A right-click on a tab, at the pointer. */
    readonly onContextMenu?: ((id: string, x: number, y: number) => M | undefined) | undefined;
    /**
     * A Shift-press on a tab, sent before the click that would select it, so the caller can
     * extend a selection instead.
     */
    readonly onShiftPress?: ((id: string) => M | undefined) | undefined;
    readonly onDoubleClick?: ((id: string) => M | undefined) | undefined;
    /** Escape on a tab while some are `selected`, as apps/web's right panel clears a selection. */
    readonly onClearSelection?: (() => M | undefined) | undefined;
    readonly rename?: TabStripRename<M> | null | undefined;
    /** Give each strip its own type so tabs can't be dropped into another strip. */
    readonly dragType?: string | undefined;
    readonly size?: TabStripSize | undefined;
    /**
     * `panel` is apps/web's right-panel tab (RightPanelTabs + PanelTabCloseButton): the icon sits
     * in front and turns into the close button while the tab is hovered.
     */
    readonly variant?: "default" | "panel" | undefined;
    readonly resolve?: Messages | undefined;
  },
) => {
  const panel = options.variant === "panel";
  const resolve = options.resolve ?? mSource;
  const dragType = options.dragType ?? DEFAULT_DRAG_TYPE;
  const ids = options.tabs.map((tab) => tab.id);
  const {
    onClose,
    onReorder,
    onContextMenu,
    onShiftPress,
    onDoubleClick,
    onClearSelection,
    rename,
  } = options;
  const hasSelection = options.tabs.some((tab) => tab.selected === true);
  return KitTabs(h, {
    key: options.key,
    props: {
      value: options.activeId,
      tabs: options.tabs.map((tab) => ({ value: tab.id, disabled: tab.disabled })),
    },
    onEmit: (event) => options.onSelect(event.value),
    view: (tabs) =>
      tabs.root(h.div.class("contents")).children(
        tabs
          .list(
            h.div
              .attr("data-slot", "tab-strip")
              .attr("aria-label", options.label)
              .class(
                mergeClasses(
                  "flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]",
                ),
              ),
          )
          .children(
            options.tabs.map((tab, index) => {
              const wrapper = h.div
                .key(tab.id)
                .attr("data-slot", "tab-strip-tab")
                .attr("data-active", tab.id === options.activeId ? "" : undefined)
                .attr("data-selected", tab.selected === true ? "" : undefined)
                .class(
                  panel
                    ? "group/tab relative isolate flex h-6 max-w-36 shrink-0 cursor-pointer items-center gap-0.5 rounded-md pr-2 pl-1.5 text-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground data-active:bg-accent data-active:text-foreground data-active:hover:bg-accent data-selected:bg-primary/15 data-selected:text-foreground data-selected:ring-1 data-selected:ring-primary/50 data-selected:ring-inset data-selected:hover:bg-primary/20 forced-colors:data-active:outline-2 forced-colors:data-active:-outline-offset-2 forced-colors:data-active:outline-solid forced-colors:data-selected:outline-2 forced-colors:data-selected:-outline-offset-2 forced-colors:data-selected:outline-solid"
                    : "group/tab inline-flex shrink-0 items-center gap-1 rounded-md pr-1 pl-2 text-muted-foreground transition-colors hover:text-foreground data-active:bg-accent data-active:font-medium data-active:text-foreground",
                  panel ? "" : TAB_SIZES[options.size ?? "sm"],
                );
              const shiftWrapper =
                onShiftPress === undefined
                  ? wrapper
                  : wrapper.on("pointerdown", ({ shift, button }) =>
                      shift && button === 0 ? onShiftPress(tab.id) : undefined,
                    );
              // A middle click closes the tab, and cancels the browser's autoscroll.
              const pressWrapper =
                tab.closable === true && onClose !== undefined
                  ? shiftWrapper.on(
                      "mousedown",
                      ({ button }) => (button === 1 ? onClose(tab.id) : undefined),
                      { preventDefault: true },
                    )
                  : shiftWrapper;
              const menuWrapper =
                onContextMenu === undefined
                  ? pressWrapper
                  : pressWrapper.on("contextmenu", ({ x, y }) => onContextMenu(tab.id, x, y), {
                      preventDefault: true,
                    });
              const draggable =
                onReorder === undefined
                  ? menuWrapper
                  : menuWrapper
                      .draggable({ [dragType]: tab.id }, { effectAllowed: "move" })
                      .dropTarget({ accepts: [dragType], dropEffect: "move" })
                      .on("drop", ({ data, x, width }) => {
                        const fromId = data[dragType];
                        if (fromId === undefined || fromId === tab.id || !ids.includes(fromId)) {
                          return undefined;
                        }
                        return onReorder(
                          fromId,
                          finalIndex(ids, fromId, x < width / 2 ? index : index + 1),
                        );
                      });
              const closeLabel = tab.closeLabel ?? resolve(msg`Close ${{ title: tab.title }}`);
              const icon =
                tab.icon === undefined || tab.icon === null
                  ? null
                  : h.span.class("inline-flex shrink-0 items-center").children(tab.icon);
              const panelLead = !panel
                ? null
                : tab.closable === true && onClose !== undefined
                  ? h.button
                      .attr("type", "button")
                      .attr("aria-label", closeLabel)
                      .class(
                        "group/close relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-muted",
                      )
                      .on("click", () => onClose(tab.id))
                      .children(
                        h.span
                          .class(
                            "relative flex size-3 items-center justify-center group-hover/tab:hidden group-focus-visible/close:hidden",
                          )
                          .children(
                            icon,
                            tab.dirty === true
                              ? h.span
                                  .attr("aria-hidden", "true")
                                  .class(
                                    "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-current",
                                  )
                              : null,
                          ),
                        h.span
                          .class(
                            "hidden size-3 group-hover/tab:flex group-focus-visible/close:flex",
                          )
                          .children(Icons.x(h, 12)),
                      )
                  : h.span.class("flex size-4 shrink-0 items-center justify-center").children(icon);
              const close =
                !panel && tab.closable === true && onClose !== undefined
                  ? h.button
                      .attr("type", "button")
                      .attr("aria-label", closeLabel)
                      .class(
                        "group/close relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm opacity-70 outline-none hover:bg-muted hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring",
                      )
                      .on("click", () => onClose(tab.id))
                      .children(
                        tab.dirty === true
                          ? h.span
                              .attr("aria-hidden", "true")
                              .class(
                                "size-1.5 rounded-full bg-current group-hover/tab:hidden group-focus-visible/close:hidden",
                              )
                          : null,
                        h.span
                          .class(
                            tab.dirty === true
                              ? "hidden group-hover/tab:flex group-focus-visible/close:flex"
                              : "flex",
                          )
                          .children(Icons.x(h, 10)),
                      )
                  : null;
              const renaming = rename != null && rename.id === tab.id ? rename : null;
              return draggable.children(
                panelLead,
                renaming !== null
                  ? RenameField(h, {
                      key: `rename:${tab.id}`,
                      props: { value: renaming.value, label: renaming.label },
                      onEmit: (event) =>
                        event._tag === "Typed"
                          ? renaming.onInput(event.value)
                          : event._tag === "Committed"
                            ? renaming.onCommit()
                            : renaming.onCancel(),
                    })
                  : Tooltip.Trigger(h, {
                      key: `tooltip:${tab.id}`,
                      label: tab.tooltip ?? tab.hint ?? tab.title,
                      render: (trigger) =>
                        tabs
                          .tab({
                            element: trigger(h.button)
                              .attr("aria-label", tab.label)
                              .class(
                                "flex min-w-0 cursor-pointer items-center gap-1 outline-none focus-visible:underline disabled:cursor-default disabled:opacity-64",
                                // The whole panel tab is its hit area, as apps/web's RightPanelTab.
                                panel
                                  ? "before:absolute before:inset-0 before:-z-10 before:rounded-md"
                                  : "",
                              )
                              .on(
                                "keydown",
                                ({ key, shift, alt, ctrl, meta }) => {
                                  if (key === "Escape" && hasSelection && onClearSelection) {
                                    return onClearSelection();
                                  }
                                  if (onReorder === undefined || !shift || !(alt || ctrl || meta)) {
                                    return undefined;
                                  }
                                  const to =
                                    key === "ArrowLeft"
                                      ? index - 1
                                      : key === "ArrowRight"
                                        ? index + 1
                                        : -1;
                                  return to < 0 || to >= ids.length
                                    ? undefined
                                    : onReorder(tab.id, to);
                                },
                                { preventDefault: true },
                              )
                              .on("dblclick", ({ shift }) =>
                                shift || onDoubleClick === undefined
                                  ? undefined
                                  : onDoubleClick(tab.id),
                              ),
                            value: tab.id,
                          })
                          .children(
                            panel ? null : icon,
                            h.span
                              .class("truncate", tab.italic === true ? "italic" : "")
                              .attr("dir", tab.dir)
                              .children(tab.title),
                          ),
                    }),
                close,
              );
            }),
          ),
      ),
  });
};

// apps/web's RightPanelTabs overflow: the strip scrolls sideways with a fade at a clipped edge,
// a vertical mouse wheel scrolls it, and arrow buttons page it while the tabs overflow.

const ScrollerViewport = Html.ref("TabStripScrollViewport", "div");

const ScrollDirection = Schema.Literals([-1, 1]);

const ScrollTabs = Command.make(
  "t3/TabStripScrollTabs",
  { args: { direction: ScrollDirection } },
  ({ direction }) =>
    Effect.gen(function* () {
      const refs = yield* Renderer.Refs;
      const node = yield* refs.lookup(ScrollerViewport);
      // TestHost nodes are not DOM elements.
      if (Option.isSome(node) && typeof node.value.scrollBy === "function") {
        const reduceMotion =
          typeof window !== "undefined" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        node.value.scrollBy({
          left: direction * Math.max(120, node.value.clientWidth * 0.75),
          behavior: reduceMotion ? "auto" : "smooth",
        });
      }
      return Component.noop;
    }),
);

// Html has no wheel event. Only a vertical wheel is translated: horizontal input scrolls natively,
// since consuming it keeps Chromium from starting the swipe-navigation gesture.
const WheelScrollsSideways = Mount.makeStream(
  "t3/TabStripWheelScrollsSideways",
  { args: {} },
  (viewport: HTMLElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
            let delta = event.deltaY;
            if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
            if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= viewport.clientWidth;
            const previous = viewport.scrollLeft;
            viewport.scrollLeft += delta;
            if (viewport.scrollLeft !== previous) event.preventDefault();
          };
          viewport.addEventListener("wheel", onWheel, { passive: false });
          return onWheel;
        }),
        (onWheel) => Effect.sync(() => viewport.removeEventListener("wheel", onWheel)),
      ),
    ),
);

const TabScrollerMessage = UiSchema.TaggedEnum({
  PressedScroll: { direction: ScrollDirection },
});

const TabScrollerSelf = Html.component({
  name: "TabStripScroller",
  props: Schema.Struct({
    groupLabel: Schema.String,
    leftLabel: Schema.String,
    rightLabel: Schema.String,
  }),
  model: Schema.Struct({}),
  message: TabScrollerMessage,
  restore: false,
}).make({
  init: () => ({}),
  update: {
    PressedScroll: ($, { direction }) => $.run(ScrollTabs.make({ direction })),
  },
  parts: (p) =>
    p.child(KitScrollArea, {
      props: { overflowEdgeThreshold: 1 },
      parts: (area) => ({
        ...area,
        wheel: p.part("div", (b) => b.ref(ScrollerViewport).onMount(WheelScrollsSideways({}))),
        scrollLeft: p.part("button", (b) =>
          b.on("click", TabScrollerMessage.PressedScroll({ direction: -1 })),
        ),
        scrollRight: p.part("button", (b) =>
          b.on("click", TabScrollerMessage.PressedScroll({ direction: 1 })),
        ),
        groupLabel: p.props.groupLabel,
        leftLabel: p.props.leftLabel,
        rightLabel: p.props.rightLabel,
      }),
    }),
});

/**
 * The scrolling row a `TabStrip` (and what follows it, such as an add button) sits in. `children`
 * go in one non-wrapping row; the arrows show only while it overflows.
 */
export const TabStripScroller = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly children: View.Children<M, never>;
    readonly resolve?: Messages | undefined;
  },
) => {
  const resolve = options.resolve ?? mSource;
  return TabScrollerSelf(h, {
    key: options.key,
    props: {
      groupLabel: resolve(msg("Scroll panel tabs")),
      leftLabel: resolve(msg("Scroll tabs left")),
      rightLabel: resolve(msg("Scroll tabs right")),
    },
    view: (scroller) => {
      const arrow = (
        id: "left" | "right",
        label: string,
        enabled: boolean,
        part: typeof scroller.scrollLeft,
      ) =>
        Tooltip.Trigger(h, {
          key: `scroll-${id}`,
          label,
          disabled: !enabled,
          render: (trigger) =>
            Button(h, {
              variant: "ghost",
              size: "icon-xs",
              disabled: !enabled,
              focusableWhenDisabled: true,
              element: trigger(part(h.button)),
            })
              .attr("aria-label", label)
              .children(
                LucideIcon(h, id === "left" ? ChevronLeft : ChevronRight, { size: 14 }).attr(
                  "class",
                  "pointer-events-none size-3.5",
                ),
              ),
        });
      return h.div.class("flex h-full min-w-0 flex-1 items-center gap-1").children(
        scroller
          .root(
            h.div.attr("data-slot", "tab-strip-scroller").class("relative h-full min-w-0 flex-1"),
          )
          .children(
            scroller
              .viewport(
                scroller.wheel(
                  h.div.class(
                    // apps/web's ScrollArea scrollFade: the clipped edges fade out.
                    "h-full overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden data-overflow-x-start:[mask-image:linear-gradient(to_right,transparent,black_24px)] data-overflow-x-end:[mask-image:linear-gradient(to_left,transparent,black_24px)] data-overflow-x-start:data-overflow-x-end:[mask-image:linear-gradient(to_right,transparent,black_24px,black_calc(100%-24px),transparent)]",
                  ),
                ),
              )
              .children(
                scroller
                  .content(h.div.class("flex h-full w-max min-w-full items-center gap-1"))
                  .children(...options.children),
              ),
          ),
        scroller.hasOverflowX
          ? h.div
              .attr("role", "group")
              .attr("aria-label", scroller.groupLabel)
              .class("flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]")
              .children(
                arrow("left", scroller.leftLabel, scroller.overflowXStart, scroller.scrollLeft),
                arrow("right", scroller.rightLabel, scroller.overflowXEnd, scroller.scrollRight),
              )
          : null,
      );
    },
  });
};
