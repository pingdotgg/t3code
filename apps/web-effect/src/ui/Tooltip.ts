import { Command, Mount, Subscription, UiSchema, View, type Component } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  Tooltip as KitTooltip,
  TooltipEvents,
  TooltipProps,
  TooltipProviderProps,
} from "effect/ui/kit";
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
              h.div
                .attr("data-slot", "tooltip-popup")
                .class(
                  mergeClasses(
                    POPUP_TYPE_RESET,
                    "pointer-events-auto relative flex origin-(--transform-origin) rounded-md text-xs text-popover-foreground transition-[scale,opacity] duration-150 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)] starting:scale-98 starting:opacity-0 data-closed:scale-98 data-closed:opacity-0 data-instant:duration-0",
                    POPUP_VARIANTS[options.variant ?? "default"],
                    options.popupClass ?? "",
                  ),
                ),
            )
            .children(
              h.div
                .attr("data-slot", "tooltip-viewport")
                .class("min-w-0 px-2 py-1")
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
});

const RootMessage = UiSchema.TaggedEnum({
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: {},
  Claimed: { opened: Schema.Boolean },
  ChangedHover: { replaced: Schema.Boolean, held: Schema.Boolean },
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
    traveling: Schema.Boolean,
    hovered: Schema.Boolean,
    waiting: Schema.Boolean,
    replaced: Schema.Boolean,
  }),
  message: RootMessage,
  events: TooltipEvents,
  restore: false,
}).make({
  init: () => ({ self: null, traveling: false, hovered: false, waiting: false, replaced: false }),
  update: {
    RequestedOpenTooltip: ($, { id }) =>
      $.props.open || $.props.disabled === true
        ? $.model
        : $.evolve({ self: id }).run(claim(id, $.model.hovered ? ($.props.delay ?? 600) : 0)),
    Claimed: ($, { opened }) =>
      !opened
        ? $.evolve({ waiting: true })
        : $.props.disabled === true
          ? $.model
          : $.evolve({ waiting: false, replaced: false }).emit(TooltipEvents.RequestedOpen()),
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
    ChangedHover: ($, { replaced, held }) =>
      $.props.open && replaced
        ? $.evolve({ traveling: false, waiting: $.model.hovered, replaced: true }).emit(
            TooltipEvents.RequestedClose(),
          )
        : $.model.waiting && !replaced && !held && $.model.self !== null
          ? $.model.hovered
            ? $.run(claim($.model.self, 0))
            : $.evolve({ waiting: false })
          : $.model,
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
    // A popup another one took over goes at once, as apps/web's one popup moves to the next.
    const handOff = p.part("div", (b, replaced: boolean) =>
      replaced
        ? b.forward((node) =>
            node.attr("style", withStyle(node.elementAttrs.style, "transition:none")),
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
        RequestedOpen: () => RootMessage.RequestedOpenTooltip({ id: tripId }),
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
          tooltip.open
            ? trackTrip(tooltip.popup(builder))
            : handOff(tooltip.popup(builder), model.replaced),
        ),
      }),
    });
  },
});

const SelfMessage = UiSchema.TaggedEnum({
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: {},
  Claimed: { opened: Schema.Boolean },
  ChangedHover: { replaced: Schema.Boolean, held: Schema.Boolean },
  DepartedTrigger: {},
  ReachedPopup: {},
  LeftSafePolygon: {},
  Dismissed: {},
  HoveredTrigger: { hovered: Schema.Boolean, id: Schema.String },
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

const changedSelfHover = (view: HoverGroupView) => SelfMessage.ChangedHover(view);

/**
 * A tooltip owning its open state and HoverGroup coordination directly over ui-kit's `Tooltip`,
 * avoiding a separate `HoverIntentTooltip` wrapper instance per trigger.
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
    waiting: Schema.optional(Schema.Boolean),
    replaced: Schema.optional(Schema.Boolean),
  }),
  message: SelfMessage,
  restore: false,
}).make({
  init: () => ({ open: false, opened: false }),
  update: {
    RequestedOpenTooltip: ($, { id }) =>
      $.model.open || $.props.disabled === true
        ? $.model
        : $.evolve({ self: id }).run(claimSelf(id, $.model.hovered === true ? OPEN_DELAY_MS : 0)),
    Claimed: ($, { opened }) =>
      !opened
        ? $.evolve({ waiting: true })
        : $.props.disabled === true
          ? $.model
          : $.evolve({ open: true, opened: true, waiting: false, replaced: false }),
    RequestedCloseTooltip: ($) =>
      $.model.open && $.model.traveling === true
        ? $.model
        : $.evolve({ open: false, traveling: false }).run(Command.interrupt(ClaimHover)),
    HoveredTrigger: ($, { hovered, id }) =>
      hovered
        ? $.evolve({ hovered, self: id })
        : $.model.open
          ? $.evolve({ hovered, waiting: false, traveling: true }).run(travel(id, true))
          : $.evolve({ hovered, waiting: false }).run(Command.interrupt(ClaimHover)),
    ChangedHover: ($, { replaced, held }) =>
      $.model.open && replaced
        ? $.evolve({
            open: false,
            traveling: false,
            waiting: $.model.hovered === true,
            replaced: true,
          })
        : $.model.waiting === true && !replaced && !held && $.model.self != null
          ? $.model.hovered === true
            ? $.run(claimSelf($.model.self, 0))
            : $.evolve({ waiting: false })
          : $.model,
    DepartedTrigger: ($) =>
      !$.model.open
        ? $.model
        : $.model.self == null
          ? $.evolve({ traveling: true })
          : $.evolve({ traveling: true }).run(travel($.model.self, true)),
    ReachedPopup: ($) =>
      $.model.self == null
        ? $.evolve({ traveling: false })
        : $.evolve({ traveling: false }).run(travel($.model.self, false)),
    LeftSafePolygon: ($) =>
      $.model.traveling === true ? $.evolve({ open: false, traveling: false }) : $.model,
    Dismissed: ($) =>
      $.model.traveling === true ? $.evolve({ open: false, traveling: false }) : $.model,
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
    const tripId = p.id("hover-intent");
    const side = p.props.side ?? "top";
    const align = p.props.align ?? "center";
    const handOff = p.part("div", (b, replaced: boolean) =>
      replaced
        ? b.forward((node) =>
            node.attr("style", withStyle(node.elementAttrs.style, "transition:none")),
          )
        : b,
    );
    const markTrigger = p.part(["button", "a"], (b) =>
      b
        .attr("data-hover-intent-trigger", tripId)
        .on("pointerenter", ({ pointerType }) =>
          pointerType === "touch"
            ? undefined
            : SelfMessage.HoveredTrigger({ hovered: true, id: tripId }),
        )
        .on("pointerleave", ({ pointerType }) =>
          pointerType === "touch"
            ? undefined
            : SelfMessage.HoveredTrigger({ hovered: false, id: tripId }),
        ),
    );
    const trackTrip = p.part("div", (b) =>
      b.onMount(
        TrackHoverIntent({
          trigger: attrSelector("data-hover-intent-trigger", tripId),
          group: null,
          submenu: false,
          hoverId: tripId,
        }).pipe(Mount.map(selfFromHoverIntent)),
      ),
    );
    return p.child(KitTooltip, {
      props: {
        open: model.open && p.props.disabled !== true,
        disabled: p.props.disabled,
        delay: 0,
        closeDelay: CLOSE_GRACE_MS,
        side,
        align,
        sideOffset: p.props.sideOffset ?? SIDE_OFFSET,
        describesTrigger: p.props.describesTrigger,
      },
      onEmit: {
        RequestedOpen: () => SelfMessage.RequestedOpenTooltip({ id: tripId }),
        RequestedClose: () => SelfMessage.RequestedCloseTooltip(),
      },
      parts: (tooltip) => ({
        ...tooltip,
        trigger: View.wrapPart(
          tooltip.trigger,
          <B extends View.PartTarget<"button" | "a">>(builder: B) =>
            tooltip.trigger(markTrigger(builder)),
        ),
        popup: View.wrapPart(tooltip.popup, <B extends View.PartTarget<"div">>(builder: B) =>
          tooltip.open
            ? trackTrip(tooltip.popup(builder))
            : handOff(tooltip.popup(builder), model.replaced === true),
        ),
        kept: model.opened || p.props.describesTrigger === true,
      }),
    });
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

/**
 * A control with a tooltip (apps/web's `SharedTooltipTrigger`). `render` gets the trigger part to
 * apply to the control's root builder; a disabled button keeps its tooltip with
 * `focusableWhenDisabled`. `key` is required: two unkeyed tooltips under
 * one component crash it, since each is a child component.
 */
export const Trigger = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string | View.Content<M>;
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
  },
) =>
  Self(h, {
    key: options.key,
    props: {
      side: options.side,
      align: options.align,
      sideOffset: options.sideOffset,
      disabled: options.disabled,
      describesTrigger: options.describesTrigger,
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
                children: [options.label],
              }),
        );
    },
  });
