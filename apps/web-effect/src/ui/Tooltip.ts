import type * as Component from "effect/ui/Component";
import * as Command from "effect/ui/Command";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as View from "effect/ui/View";
import * as Html from "effect/ui/html/Html";
import {
  Tooltip as KitTooltip,
  TooltipEvents,
  TooltipProps,
  TooltipProviderProps,
} from "effect/ui/kit";
import * as Positioning from "effect/ui/kit/Positioning";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ClaimHover, TravelHover, watchHover, type HoverGroupView } from "./HoverGroup.ts";
import { HoverIntent, TrackHoverIntent, attrSelector } from "./hoverIntent.ts";
import { POPUP_TYPE_RESET, POSITIONER_SLOT, mergeClasses, withStyle } from "./internal.ts";

// apps/web's tooltip.tsx look and shared-tooltip.tsx timing over ui-kit's `Tooltip`. Call sites:
// `Tooltip.Trigger(h, { label, render: (trigger) => Button(h, { element: trigger(h.button) }) })`.
// Every tooltip and hover card shares the app's HoverGroup, as apps/web's one shared tooltip.

/**
 * A group of tooltips, kept for its call sites: the app's HoverGroup already makes every tooltip
 * one shared popup that opens at once within 400ms of the last, so it adds nothing.
 */
export const Provider = Html.component({
  name: "TooltipGroup",
  props: TooltipProviderProps,
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  restore: false,
}).make({
  init: () => ({}),
  update: {},
  parts: () => ({}),
});

export type TooltipParts = Component.Headless.Parts<typeof KitTooltip>;

export type TooltipSide = "top" | "bottom" | "left" | "right" | "inline-start" | "inline-end";
export type TooltipAlign = "start" | "center" | "end";
export type TooltipVariant = "default" | "glass" | "code";

// shared-tooltip.tsx: open after 600ms, close 100ms after the pointer leaves (time to reach a
// hoverable popup), 4px from the trigger.
const OPEN_DELAY_MS = 600;
const CLOSE_GRACE_MS = 100;
const SIDE_OFFSET = 4;

const POPUP_VARIANTS: Record<TooltipVariant, string> = {
  default:
    "border bg-popover not-dark:bg-clip-padding shadow-md/5 max-w-80 wrap-anywhere whitespace-normal leading-snug",
  glass:
    "dropdown-glass shadow-xl shadow-black/25 before:hidden max-w-80 wrap-anywhere whitespace-normal leading-snug",
  code: "border bg-popover not-dark:bg-clip-padding shadow-md/5 max-w-120 wrap-anywhere text-left font-mono text-[11px] leading-relaxed",
};

/** Whether the wheel over `target` belongs to a scroll area inside the popup. */
const scrollsInside = (popup: HTMLElement, target: EventTarget | null) => {
  for (
    let node = target instanceof Element ? target : null;
    node !== null && popup.contains(node);
    node = node.parentElement
  ) {
    if (
      node.scrollHeight > node.clientHeight &&
      /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * apps/web's shared tooltip: the popup is portaled, so a wheel over it cannot chain to the list
 * under it. It lets the pointer through until the pointer next moves, so the next notch scrolls
 * that list. A zoom, a selection in the popup or a scroll area of its own keeps the wheel.
 */
export const PassWheelThrough = Mount.makeStream(
  "PassTooltipWheelThrough",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const document = node.ownerDocument;
          const restore = () => {
            node.style.removeProperty("pointer-events");
            document.removeEventListener("pointermove", restore, true);
          };
          const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey || scrollsInside(node, event.target)) return;
            const selection = document.getSelection();
            if (selection?.isCollapsed === false && node.contains(selection.anchorNode)) return;
            node.style.pointerEvents = "none";
            document.addEventListener("pointermove", restore, true);
          };
          node.addEventListener("wheel", onWheel, { passive: true });
          return () => {
            node.removeEventListener("wheel", onWheel);
            restore();
          };
        }),
        (stop) => Effect.sync(stop),
      ),
    ),
);

/** The tooltip popup's look, which `PreviewCard.TooltipContent` shares. */
export const popupClass = (variant: TooltipVariant) =>
  mergeClasses(
    POPUP_TYPE_RESET,
    "pointer-events-auto data-closed:pointer-events-none relative flex origin-(--transform-origin) rounded-md text-xs text-popover-foreground transition-[scale,opacity] duration-150 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)] starting:scale-98 starting:opacity-0 data-closed:scale-98 data-closed:opacity-0 data-instant:duration-0",
    POPUP_VARIANTS[variant],
  );

/** apps/web's TooltipPath: a path label that wraps at its directory separators, not mid-name. */
export const Path = <M>(h: Html.H<M>, path: string) =>
  h.span
    .attr("dir", "ltr")
    .class("whitespace-pre-wrap")
    .children(
      Array.from(path.matchAll(/[^\\/]*[\\/]+|[^\\/]+/gu), (segment) =>
        h.span
          .key(String(segment.index))
          .class("inline-block max-w-full align-top")
          .children(segment[0]),
      ),
    );

const popupOf = <M>(
  h: Html.H<M>,
  options: {
    readonly variant?: TooltipVariant | undefined;
    readonly popupClass?: string | undefined;
  },
) =>
  h.div
    .attr("data-slot", "tooltip-popup")
    .class(mergeClasses(popupClass(options.variant ?? "default"), options.popupClass ?? ""));

/**
 * The positioner and popup, drawn only while open (or once `keep` is set), so closed tooltips
 * cost no DOM. The popup fades and scales in through `@starting-style`, and out while the
 * positioner's `display` lingers when kept, as Base UI's starting/ending styles do.
 */
export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  tooltip: Pick<TooltipParts, "positioner" | "popup" | "open">,
  options: {
    readonly variant?: TooltipVariant | undefined;
    /** Layout only, such as a width. */
    readonly popupClass?: string | undefined;
    /** Keep the popup drawn while closed, for its fade-out or a `describesTrigger` id. */
    readonly keep?: boolean | undefined;
    /** Clicks reach what the popup covers, such as the row above. Resting on it keeps it open. */
    readonly clickThrough?: boolean | undefined;
    readonly children: C;
  },
) =>
  !tooltip.open && options.keep !== true
    ? null
    : tooltip
        .positioner(
          h.div
            .attr("data-slot", POSITIONER_SLOT)
            .class(
              "pointer-events-none z-[140] max-w-(--available-width) transition-[display,overlay] transition-discrete duration-150 has-[[data-instant]]:duration-0",
            ),
        )
        .children(
          tooltip
            .popup(
              options.clickThrough === true
                ? popupOf(h, {
                    ...options,
                    popupClass: mergeClasses(options.popupClass ?? "", "pointer-events-none"),
                  })
                : // Only an open popup can be under the pointer.
                  tooltip.open
                  ? popupOf(h, options).onMount(PassWheelThrough({}))
                  : popupOf(h, options),
            )
            .children(
              h.div
                .attr("data-slot", "tooltip-viewport")
                .class(
                  options.variant === "code"
                    ? "min-w-0 px-2 py-1"
                    : "min-w-0 px-2 py-1 [unicode-bidi:plaintext]",
                )
                .children(options.children),
            ),
        );

const SelfProps = Schema.Struct({
  side: Schema.optional(
    Schema.Literals(["top", "bottom", "left", "right", "inline-start", "inline-end"]),
  ),
  align: Schema.optional(Schema.Literals(["start", "center", "end"])),
  sideOffset: Schema.optional(Schema.Number),
  disabled: Schema.optional(Schema.Boolean),
  describesTrigger: Schema.optional(Schema.Boolean),
  /**
   * apps/web's `holdPositionOnExit`: once the pointer leaves the trigger, the popup stops following
   * it, for a trigger that moves when its row loses hover.
   */
  holdPositionOnExit: Schema.optional(Schema.Boolean),
  /** Clicks reach what the popup covers, such as the row above. Resting on it keeps it open. */
  clickThrough: Schema.optional(Schema.Boolean),
});

const RootMessage = UiSchema.TaggedEnum({
  RequestedOpenTooltip: { id: Schema.String, triggerId: Schema.NullOr(Schema.String) },
  RequestedCloseTooltip: {},
  Claimed: { opened: Schema.Boolean },
  ChangedHover: { replaced: Schema.Boolean, held: Schema.Boolean, queued: Schema.Boolean },
  DepartedTrigger: {},
  ReachedPopup: {},
  LeftSafePolygon: {},
  Dismissed: {},
  HoveredTrigger: { hovered: Schema.Boolean, id: Schema.String },
});

const fromHoverIntent = (intent: HoverIntent) =>
  intent._tag === "Departed"
    ? RootMessage.DepartedTrigger()
    : intent._tag === "Reached"
      ? RootMessage.ReachedPopup()
      : intent._tag === "Left"
        ? RootMessage.LeftSafePolygon()
        : RootMessage.Dismissed();

const claim = (id: string, delay: number) =>
  ClaimHover.make({ id, delay }).pipe(Command.map((opened) => RootMessage.Claimed({ opened })));

const changedHover = (view: HoverGroupView) => RootMessage.ChangedHover(view);

const travel = (id: string, traveling: boolean) => TravelHover.make({ id, traveling });

/**
 * ui-kit's `Tooltip` as one HoverGroup popup, for a consumer that owns `open`: it opens after
 * `delay` unless the popup is warm, waits while the pointer heads to another, and holds the kit's
 * closes on its own way out (`traveling`) until TrackHoverIntent's verdict.
 */
export const Root = Html.component({
  name: "HoverIntentTooltip",
  props: TooltipProps,
  model: Schema.Struct({
    self: Schema.NullOr(Schema.String),
    // The kit trigger the pending open is for, re-emitted once the HoverGroup grants it.
    triggerId: Schema.NullOr(Schema.String),
    traveling: Schema.Boolean,
    hovered: Schema.Boolean,
    waiting: Schema.Boolean,
    replaced: Schema.Boolean,
    queued: Schema.Boolean,
  }),
  message: RootMessage,
  events: TooltipEvents,
  restore: false,
}).make({
  init: () => ({
    self: null,
    triggerId: null,
    traveling: false,
    hovered: false,
    waiting: false,
    replaced: false,
    queued: false,
  }),
  update: {
    RequestedOpenTooltip: ($, { id, triggerId }) =>
      $.props.open || $.props.disabled === true
        ? $.model
        : $.evolve({ self: id, triggerId }).run(
            claim(id, $.model.hovered ? ($.props.delay ?? 600) : 0),
          ),
    Claimed: ($, { opened }) =>
      !opened
        ? $.evolve({ waiting: true })
        : $.props.disabled === true
          ? $.model
          : $.evolve({ waiting: false, replaced: false }).emit(
              TooltipEvents.RequestedOpen({ triggerId: $.model.triggerId }),
            ),
    RequestedCloseTooltip: ($) =>
      $.props.open && $.model.traveling
        ? $.model
        : $.evolve({ traveling: false })
            .run(Command.interrupt(ClaimHover))
            .emit(TooltipEvents.RequestedClose()),
    // Leaving the trigger of an open tooltip starts the trip at once, so a close the kit sends in
    // the same pointer event waits for the verdict.
    HoveredTrigger: ($, { hovered, id }) =>
      hovered
        ? $.evolve({ hovered, self: id })
        : $.props.open
          ? $.evolve({ hovered, waiting: false, traveling: true }).run(travel(id, true))
          : $.evolve({ hovered, waiting: false }).run(Command.interrupt(ClaimHover)),
    // Another popup took over: this one closes, and waits for its turn while still hovered. A
    // waiting one opens once the shared popup is free.
    ChangedHover: ($, { replaced, held, queued }) =>
      $.props.open && replaced
        ? $.evolve({ traveling: false, waiting: $.model.hovered, replaced: true, queued }).emit(
            TooltipEvents.RequestedClose(),
          )
        : $.model.waiting && !replaced && !held && $.model.self !== null
          ? $.model.hovered
            ? $.evolve({ queued }).run(claim($.model.self, 0))
            : $.evolve({ waiting: false, queued })
          : $.evolve({ queued }),
    DepartedTrigger: ($) =>
      !$.props.open
        ? $.model
        : $.model.self === null
          ? $.evolve({ traveling: true })
          : $.evolve({ traveling: true }).run(travel($.model.self, true)),
    ReachedPopup: ($) =>
      $.model.self === null
        ? $.evolve({ traveling: false })
        : $.evolve({ traveling: false }).run(travel($.model.self, false)),
    LeftSafePolygon: ($) =>
      $.model.traveling
        ? $.evolve({ traveling: false }).emit(TooltipEvents.RequestedClose())
        : $.model,
    // The kit asks to close on these too, but its request was refused while traveling.
    Dismissed: ($) =>
      $.model.traveling
        ? $.evolve({ traveling: false }).emit(TooltipEvents.RequestedClose())
        : $.model,
  },
  // Only a tooltip that shows or waits listens, each to its own view of the shared popup.
  subscriptions: ({ model, props }) =>
    model.self === null || !(props.open || model.waiting)
      ? []
      : [
          Subscription.make("hover-group", [model.self, props.open] as const, ([id, showing]) =>
            watchHover(id, showing).pipe(Stream.map(changedHover)),
          ),
        ],
  parts: (p, model) => {
    const tripId = p.id("hover-intent");
    // A popup another one took over goes at once, as apps/web's one popup moves to the next. It
    // hides as soon as it learns, not when its parent closes it, so it never paints beside the next.
    // One that closes while another waits for the shared popup goes at once too.
    const handOff = p.part("div", (b, hide: boolean) =>
      hide
        ? b.forward((node) =>
            node.attr(
              "style",
              withStyle(node.elementAttrs.style, "transition:none;visibility:hidden"),
            ),
          )
        : b,
    );
    const markTrigger = p.part(["button", "a"], (b) =>
      b
        .attr("data-hover-intent-trigger", tripId)
        .on("pointerenter", ({ pointerType }) =>
          pointerType === "touch"
            ? undefined
            : RootMessage.HoveredTrigger({ hovered: true, id: tripId }),
        )
        .on("pointerleave", ({ pointerType }) =>
          pointerType === "touch"
            ? undefined
            : RootMessage.HoveredTrigger({ hovered: false, id: tripId }),
        ),
    );
    const trackTrip = p.part("div", (b) =>
      b.onMount(
        TrackHoverIntent({
          trigger: attrSelector("data-hover-intent-trigger", tripId),
          group: null,
          submenu: false,
          hoverId: tripId,
        }).pipe(Mount.map(fromHoverIntent)),
      ),
    );
    return p.child(KitTooltip, {
      // The HoverGroup times the opening, so the kit asks at once.
      props: { ...p.props, delay: 0 },
      onEmit: {
        RequestedOpen: ({ triggerId }) =>
          RootMessage.RequestedOpenTooltip({ id: tripId, triggerId }),
        RequestedClose: () => RootMessage.RequestedCloseTooltip(),
      },
      parts: (tooltip) => ({
        ...tooltip,
        trigger: View.wrapPart(
          tooltip.trigger,
          <B extends View.PartTarget<"button" | "a">>(builder: B) =>
            tooltip.trigger(markTrigger(builder)),
        ),
        popup: View.wrapPart(tooltip.popup, <B extends View.PartTarget<"div">>(builder: B) =>
          handOff(
            tooltip.open ? trackTrip(tooltip.popup(builder)) : tooltip.popup(builder),
            model.replaced || (!tooltip.open && model.queued),
          ),
        ),
      }),
    });
  },
});

const SelfMessage = UiSchema.TaggedEnum({
  Claimed: { opened: Schema.Boolean },
  ChangedHover: { replaced: Schema.Boolean, held: Schema.Boolean, queued: Schema.Boolean },
  DepartedTrigger: {},
  ReachedPopup: {},
  LeftSafePolygon: {},
  Dismissed: {},
  ScrolledAway: {},
  EnteredTrigger: { id: Schema.String },
  HoveredTrigger: { hovered: Schema.Boolean, id: Schema.String },
  FocusedTrigger: { visible: Schema.Boolean, id: Schema.String },
  BlurredTrigger: {},
  PressedTrigger: {},
  ClickedTrigger: {},
  LeftHoverArea: {},
  ReturnedToHoverArea: {},
  CompletedWaitBeforeClosing: {},
  ChangedPlacement: { placement: Positioning.Placement },
});

const selfFromHoverIntent = (intent: HoverIntent) =>
  intent._tag === "Departed"
    ? SelfMessage.DepartedTrigger()
    : intent._tag === "Reached"
      ? SelfMessage.ReachedPopup()
      : intent._tag === "Left"
        ? SelfMessage.LeftSafePolygon()
        : SelfMessage.Dismissed();

const claimSelf = (id: string, delay: number) =>
  ClaimHover.make({ id, delay }).pipe(Command.map((opened) => SelfMessage.Claimed({ opened })));

const WaitBeforeClosingSelf = Command.make(
  "WaitBeforeClosingTooltipSelf",
  { args: { delay: Schema.Number }, mode: "switch" },
  ({ delay }) => Effect.as(Effect.sleep(delay), SelfMessage.CompletedWaitBeforeClosing()),
);

const changedSelfHover = (view: HoverGroupView) => SelfMessage.ChangedHover(view);

/**
 * Marks a scrolling area whose scroll closes the tooltips inside it, as apps/web's
 * `TooltipScrollDismissArea`: `.attr(Tooltip.scrollDismissArea, "")`.
 */
export const scrollDismissArea = "data-tooltip-scroll-dismiss";
const SCROLL_DISMISS_AREA = `[${scrollDismissArea}]`;

const flagAttr = (value: boolean | undefined) => (value === true ? "" : undefined);

const TrackSelfTooltip = Mount.makeStream(
  "TrackSelfTooltip",
  {
    args: Schema.Struct({
      position: Positioning.TrackPositionArgs,
      trigger: Schema.String,
      clickThrough: Schema.Boolean,
    }),
  },
  (node: HTMLElement, initial, changes) =>
    Stream.merge(
      Stream.callback<typeof SelfMessage.Type>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const controller = new AbortController();
            const { signal } = controller;
            let triggerSelector = initial.trigger;
            let inside = true;
            const doc = node.ownerDocument;
            const win = doc.defaultView ?? window;
            const onMouseDown = (event: MouseEvent) => {
              const target = event.target instanceof Element ? event.target : null;
              if (
                target === null ||
                (!node.contains(target) && target.closest(triggerSelector) === null)
              ) {
                Queue.offerUnsafe(queue, SelfMessage.Dismissed());
              }
            };
            const onKeyDown = (event: KeyboardEvent) => {
              if (event.key === "Escape") Queue.offerUnsafe(queue, SelfMessage.Dismissed());
            };
            const setInside = (nowInside: boolean) => {
              if (nowInside === inside) return;
              inside = nowInside;
              Queue.offerUnsafe(
                queue,
                nowInside ? SelfMessage.ReturnedToHoverArea() : SelfMessage.LeftHoverArea(),
              );
            };
            // A click-through popup is never the target, so the pointer is on it by position.
            const overPopup = (event: PointerEvent) => {
              if (!initial.clickThrough) return false;
              const box = node.getBoundingClientRect();
              return (
                event.clientX >= box.left &&
                event.clientX <= box.right &&
                event.clientY >= box.top &&
                event.clientY <= box.bottom
              );
            };
            // apps/web's TooltipScrollDismissArea: a scroll inside the trigger's area closes it.
            const onScroll = (event: Event) => {
              const area = doc.querySelector(triggerSelector)?.closest(SCROLL_DISMISS_AREA);
              if (area != null && event.target instanceof Node && area.contains(event.target)) {
                Queue.offerUnsafe(queue, SelfMessage.ScrolledAway());
              }
            };
            const onPointerMove = (event: PointerEvent) => {
              if (event.pointerType === "touch") return;
              const target = event.target instanceof Element ? event.target : null;
              setInside(
                (target !== null &&
                  (node.contains(target) || target.closest(triggerSelector) !== null)) ||
                  overPopup(event),
              );
            };
            // Leaving the page from a click-through popup sends no further move.
            const onPointerOut = (event: PointerEvent) => {
              if (event.relatedTarget === null) setInside(false);
            };
            doc.addEventListener("mousedown", onMouseDown, { capture: true, signal });
            doc.addEventListener("keydown", onKeyDown, { capture: true, signal });
            doc.addEventListener("scroll", onScroll, { capture: true, passive: true, signal });
            win.addEventListener("pointermove", onPointerMove, { passive: true, signal });
            if (initial.clickThrough) {
              doc.addEventListener("pointerout", onPointerOut, { passive: true, signal });
            }
            return {
              controller,
              updateTrigger: (next: string) => {
                triggerSelector = next;
              },
            };
          }),
          ({ controller }) => Effect.sync(() => controller.abort()),
        ),
      ),
      Positioning.trackPosition(
        node,
        initial.position,
        Stream.map(changes, (next) => next.position),
      ).pipe(Stream.map((placement) => SelfMessage.ChangedPlacement({ placement }))),
    ),
);

/** Whether the popup stays where it is: it holds once the pointer left for it. */
export const holdsPosition = (
  props: { readonly holdPositionOnExit?: boolean | undefined },
  model: {
    readonly hovered?: boolean | undefined;
    readonly traveling?: boolean | undefined;
    readonly inArea?: boolean | undefined;
  },
) =>
  props.holdPositionOnExit === true &&
  model.hovered !== true &&
  (model.traveling === true || model.inArea === true);

/**
 * Single-actor tooltip owning trigger interaction, HoverGroup coordination, and lazy top-layer
 * Positioning directly (no nested KitTooltip child component or TooltipProvider ancestor walk).
 */
export const Self = Html.component({
  name: "Tooltip",
  props: SelfProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    opened: Schema.Boolean,
    self: Schema.optional(Schema.NullOr(Schema.String)),
    traveling: Schema.optional(Schema.Boolean),
    hovered: Schema.optional(Schema.Boolean),
    focused: Schema.optional(Schema.Boolean),
    inArea: Schema.optional(Schema.Boolean),
    waiting: Schema.optional(Schema.Boolean),
    replaced: Schema.optional(Schema.Boolean),
    queued: Schema.optional(Schema.Boolean),
    /** The pointer entered the trigger without moving yet, as when it appeared under a resting pointer. */
    awaitingMove: Schema.optional(Schema.Boolean),
    instant: Schema.optional(Schema.NullOr(Schema.Literals(["focus", "delay", "dismiss"]))),
    placement: Schema.optional(Schema.NullOr(Positioning.Placement)),
  }),
  message: SelfMessage,
  restore: false,
}).make({
  init: () => ({ open: false, opened: false }),
  update: {
    Claimed: ($, { opened }) =>
      !opened
        ? $.evolve({ waiting: true })
        : $.props.disabled === true
          ? $.model
          : $.evolve({
              open: true,
              opened: true,
              waiting: false,
              replaced: false,
              inArea: false,
            }),
    EnteredTrigger: ($, { id }) => $.evolve({ awaitingMove: true, self: id }),
    HoveredTrigger: ($, { hovered, id }) => {
      if (hovered) {
        const next = $.evolve({ hovered: true, awaitingMove: false, self: id });
        if ($.props.disabled === true) return next;
        if ($.model.open) return next.run(Command.interrupt(WaitBeforeClosingSelf));
        return next.run(claimSelf(id, OPEN_DELAY_MS));
      }
      if ($.model.open) {
        return $.evolve({
          hovered: false,
          awaitingMove: false,
          waiting: false,
          traveling: true,
          inArea: true,
        }).run(travel(id, true));
      }
      return $.evolve({ hovered: false, awaitingMove: false, waiting: false }).run(
        Command.interrupt(ClaimHover),
      );
    },
    FocusedTrigger: ($, { visible, id }) => {
      if (!visible) return $.model;
      const next = $.evolve({ focused: true, self: id });
      if ($.props.disabled === true || $.model.open) return next;
      return next.evolve({ instant: "focus" }).run(claimSelf(id, 0));
    },
    BlurredTrigger: ($) => {
      const next = $.evolve({ focused: false });
      return $.model.open && $.model.hovered !== true && $.model.inArea !== true
        ? next
            .evolve({ open: false, traveling: false, inArea: false })
            .run(Command.interrupt(WaitBeforeClosingSelf), Command.interrupt(ClaimHover))
        : next;
    },
    PressedTrigger: ($) => $.run(Command.interrupt(ClaimHover)),
    ClickedTrigger: ($) =>
      $.model.open
        ? $.evolve({ open: false, traveling: false, inArea: false, instant: "dismiss" }).run(
            Command.interrupt(WaitBeforeClosingSelf),
            Command.interrupt(ClaimHover),
          )
        : $.run(Command.interrupt(ClaimHover)),
    LeftHoverArea: ($) => {
      if (!$.model.open || $.model.traveling === true) return $.evolve({ inArea: false });
      const next = $.evolve({ inArea: false });
      if ($.model.focused === true || $.model.hovered === true) return next;
      return next.run(WaitBeforeClosingSelf.make({ delay: CLOSE_GRACE_MS }));
    },
    ReturnedToHoverArea: ($) =>
      $.model.open
        ? $.evolve({ inArea: true }).run(Command.interrupt(WaitBeforeClosingSelf))
        : $.model,
    CompletedWaitBeforeClosing: ($) =>
      $.model.open &&
      $.model.hovered !== true &&
      $.model.inArea !== true &&
      $.model.focused !== true
        ? $.evolve({ open: false, traveling: false, instant: null })
        : $.model,
    ChangedHover: ($, { replaced, held, queued }) =>
      $.model.open && replaced
        ? $.evolve({
            open: false,
            traveling: false,
            inArea: false,
            waiting: $.model.hovered === true,
            replaced: true,
            queued,
          }).run(Command.interrupt(WaitBeforeClosingSelf))
        : $.model.waiting === true && !replaced && !held && $.model.self != null
          ? $.model.hovered === true
            ? $.evolve({ queued }).run(claimSelf($.model.self, 0))
            : $.evolve({ waiting: false, queued })
          : $.evolve({ queued }),
    DepartedTrigger: ($) =>
      !$.model.open
        ? $.model
        : $.model.self == null
          ? $.evolve({ traveling: true })
          : $.evolve({ traveling: true }).run(travel($.model.self, true)),
    ReachedPopup: ($) =>
      $.model.self == null
        ? $.evolve({ traveling: false, inArea: true }).run(Command.interrupt(WaitBeforeClosingSelf))
        : $.evolve({ traveling: false, inArea: true }).run(
            travel($.model.self, false),
            Command.interrupt(WaitBeforeClosingSelf),
          ),
    LeftSafePolygon: ($) =>
      $.model.traveling === true
        ? $.evolve({ open: false, traveling: false, inArea: false }).run(
            Command.interrupt(WaitBeforeClosingSelf),
          )
        : $.model,
    Dismissed: ($) =>
      $.model.open
        ? $.evolve({ open: false, traveling: false, inArea: false, instant: "dismiss" }).run(
            Command.interrupt(WaitBeforeClosingSelf),
            Command.interrupt(ClaimHover),
          )
        : $.model,
    // A tooltip shown for keyboard focus stays, as apps/web's dismissUnfocused.
    ScrolledAway: ($) =>
      $.model.open && $.model.focused !== true
        ? $.evolve({ open: false, traveling: false, inArea: false, instant: "dismiss" }).run(
            Command.interrupt(WaitBeforeClosingSelf),
            Command.interrupt(ClaimHover),
          )
        : $.model,
    ChangedPlacement: ($, { placement }) => $.evolve({ placement }),
  },
  subscriptions: ({ model }) =>
    model.self == null || !(model.open || model.waiting === true)
      ? []
      : [
          Subscription.make("hover-group", [model.self, model.open] as const, ([id, showing]) =>
            watchHover(id, showing).pipe(Stream.map(changedSelfHover)),
          ),
        ],
  parts: (p, model) => {
    const shown = model.open && p.props.disabled !== true;
    const kept = model.opened || p.props.describesTrigger === true;
    const tripId = p.id("hover-intent");
    const popupId =
      p.props.describesTrigger === true && p.props.disabled !== true ? p.id("popup") : null;
    const placement = model.placement ?? null;
    const side = placement?.side ?? p.props.side ?? "top";
    const align = placement?.align ?? p.props.align ?? "center";

    const trigger = p.part(["button", "a"], (b) => {
      const node = b
        .attrs({
          "data-popup-open": flagAttr(shown),
          "data-trigger-disabled": flagAttr(p.props.disabled),
          "aria-describedby": popupId ?? undefined,
          "data-tooltip-trigger": tripId,
          "data-hover-intent-trigger": tripId,
        })
        .on("pointerenter", ({ pointerType }) =>
          pointerType === "touch" ? undefined : SelfMessage.EnteredTrigger({ id: tripId }),
        )
        .on("pointerleave", ({ pointerType }) =>
          pointerType === "touch"
            ? undefined
            : SelfMessage.HoveredTrigger({ hovered: false, id: tripId }),
        )
        .on("mousedown", SelfMessage.PressedTrigger())
        .on("click", SelfMessage.ClickedTrigger())
        .on("focus", ({ focusVisible }) =>
          SelfMessage.FocusedTrigger({ visible: focusVisible, id: tripId }),
        )
        .on("blur", SelfMessage.BlurredTrigger());
      // A trigger that appears under a resting pointer (Save in a popover opening beneath it)
      // gets pointerenter without any move; it opens on the first move over it. The handler
      // lives only until then, so a row around the trigger keeps its own pointermove.
      return model.awaitingMove === true
        ? node.on("pointermove", ({ pointerType }) =>
            pointerType === "touch"
              ? undefined
              : SelfMessage.HoveredTrigger({ hovered: true, id: tripId }),
          )
        : node;
    });

    const positioner = p.part("div", (b) => {
      const triggerSelector = attrSelector("data-tooltip-trigger", tripId);
      const held = holdsPosition(p.props, model);
      const tracked = Positioning.trackArgs(
        {
          side: p.props.side ?? "top",
          align: p.props.align ?? "center",
          sideOffset: p.props.sideOffset ?? SIDE_OFFSET,
          disableAnchorTracking: held,
        },
        {
          side: "top",
          anchorSelector: triggerSelector,
          arrowId: null,
          offsetAsPadding: true,
        },
      );
      const style = Positioning.positionerStyle(tracked.positionMethod);
      const decorated = b
        .attrs({
          "data-open": flagAttr(shown),
          "data-closed": flagAttr(!shown),
          "data-side": side,
          "data-align": align,
          role: "presentation",
          "data-anchor-hidden": flagAttr(shown && placement?.anchorHidden === true),
        })
        .forward((node) => node.attr("style", withStyle(node.elementAttrs.style, style)))
        .popover("manual", shown);
      return shown
        ? decorated.onMount(
            TrackSelfTooltip({
              position: tracked,
              trigger: triggerSelector,
              clickThrough: p.props.clickThrough === true,
            }),
          )
        : decorated;
    });

    const popup = p.part("div", (b) => {
      const base = b.attrs({
        "data-open": flagAttr(shown),
        "data-closed": flagAttr(!shown),
        "data-side": side,
        "data-align": align,
        "data-instant": model.instant ?? undefined,
        ...(popupId === null ? {} : { id: popupId, role: "tooltip" }),
      });
      if (shown) {
        return base.onMount(
          TrackHoverIntent({
            trigger: attrSelector("data-hover-intent-trigger", tripId),
            group: null,
            submenu: false,
            hoverId: tripId,
            clickThrough: p.props.clickThrough === true,
          }).pipe(Mount.map(selfFromHoverIntent)),
        );
      }
      // One another took over, or that closes while another waits for its turn, goes at once.
      return model.replaced === true || model.queued === true
        ? base.forward((node) =>
            node.attr("style", withStyle(node.elementAttrs.style, "transition:none")),
          )
        : base;
    });

    const arrow = p.part("div", (b) =>
      b
        .attrs({
          "data-open": flagAttr(shown),
          "data-closed": flagAttr(!shown),
          "data-side": side,
          "data-align": align,
          "data-instant": model.instant ?? undefined,
          "aria-hidden": "true",
          "data-uncentered": flagAttr(placement?.arrowUncentered === true),
        })
        .forward((node) =>
          node.attr("style", withStyle(node.elementAttrs.style, Positioning.arrowStyle(side))),
        ),
    );

    return {
      open: shown,
      side,
      align,
      trigger,
      positioner,
      popup,
      arrow,
      kept,
    };
  },
});

/** A control builder a trigger can go on, for helpers that take the control ready-made. */
export type TriggerTarget<M> = View.PartTarget<"button" | "a"> & View.Content<M>;

const control = <M>(
  options: {
    readonly control?: TriggerTarget<M> | undefined;
    readonly render?: ((trigger: TriggerPart) => View.Content<M>) | undefined;
  },
  trigger: TriggerPart,
): View.Content<M> | null =>
  options.control !== undefined
    ? (trigger(options.control) as View.Content<M>)
    : (options.render?.(trigger) ?? null);

/** Applies the trigger to a `<button>` or `<a href>`. */
export type TriggerPart = <B extends View.PartTarget<"button" | "a">>(
  builder: B,
) => ReturnType<B["attr"]>;

type TriggerOptions<M> = {
  readonly key: string;
  /**
   * The control, built in the caller's render. Use it for another kit component's trigger
   * (`control: menu.trigger({ element: h.button })`): `render` also runs when only the tooltip
   * redraws, and calling a menu or popover part there counts as a second trigger, so the open
   * popup loses its anchor.
   */
  readonly control?: TriggerTarget<M> | undefined;
  readonly render?: ((trigger: TriggerPart) => View.Content<M>) | undefined;
  readonly side?: TooltipSide | undefined;
  readonly align?: TooltipAlign | undefined;
  readonly sideOffset?: number | undefined;
  readonly variant?: TooltipVariant | undefined;
  readonly popupClass?: string | undefined;
  readonly disabled?: boolean | undefined;
  /** For text that adds to the control's own name, such as a shortcut. */
  readonly describesTrigger?: boolean | undefined;
  readonly holdPositionOnExit?: boolean | undefined;
  /** Clicks reach what the popup covers, such as the row above. Resting on it keeps it open. */
  readonly clickThrough?: boolean | undefined;
};

const withTooltip = <M, R>(
  h: Html.H<M>,
  options: TriggerOptions<M>,
  label: string | View.Content<M, R>,
) =>
  Self(h, {
    key: options.key,
    props: {
      side: options.side,
      align: options.align,
      sideOffset: options.sideOffset,
      disabled: options.disabled,
      describesTrigger: options.describesTrigger,
      holdPositionOnExit: options.holdPositionOnExit,
      clickThrough: options.clickThrough,
    },
    view: (tooltip) => {
      const trigger: TriggerPart = (builder) => tooltip.trigger(builder);
      return h.span
        .attr("data-slot", "tooltip-trigger-group")
        .class("contents")
        .children(
          control(options, trigger),
          options.disabled === true
            ? null
            : Content(h, tooltip, {
                variant: options.variant,
                popupClass: options.popupClass,
                keep: tooltip.kept,
                clickThrough: options.clickThrough,
                children: [label],
              }),
        );
    },
  });

/**
 * A control with a tooltip (apps/web's `SharedTooltipTrigger`). `render` gets the trigger part to
 * apply to the control's root builder; a disabled button keeps its tooltip with
 * `focusableWhenDisabled`. `key` is required: two unkeyed tooltips under
 * one component crash it, since each is a child component.
 */
export const Trigger = <M>(
  h: Html.H<M>,
  options: TriggerOptions<M> & { readonly label: string | View.Content<M> },
) => withTooltip(h, options, options.label);

/** A trigger whose label is a component, such as a hover card loaded with `Component.lazy`. */
export const CardTrigger = <M, R>(
  h: Html.H<M>,
  options: TriggerOptions<M> & { readonly card: View.Content<M, R> },
) => withTooltip(h, options, options.card);
