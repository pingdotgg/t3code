import { Mount, UiSchema, View, type Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip as KitTooltip, TooltipProvider as KitTooltipProvider } from "effect/ui/kit";
import * as Schema from "effect/Schema";

import { HoverIntent, TrackHoverIntent, attrSelector } from "./hoverIntent.ts";
import { POPUP_TYPE_RESET, POSITIONER_SLOT, mergeClasses } from "./internal.ts";

// apps/web's tooltip.tsx look and shared-tooltip.tsx timing over ui-kit's `Tooltip`. Call sites:
// `Tooltip.Trigger(h, { label, render: (trigger) => Button(h, { element: trigger(h.button) }) })`.
// Wrap a toolbar or row group in `Tooltip.Provider` so a neighbour opens at once within 400ms of
// the last one closing, as apps/web's app-wide shared tooltip does.

export const Root = KitTooltip;
export const Provider = KitTooltipProvider;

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

const SelfMessage = UiSchema.TaggedEnum({
  RequestedOpenTooltip: {},
  RequestedCloseTooltip: {},
  DepartedTrigger: {},
  ReachedPopup: {},
  LeftSafePolygon: {},
});

const fromHoverIntent = (intent: HoverIntent) =>
  intent._tag === "Departed"
    ? SelfMessage.DepartedTrigger()
    : intent._tag === "Reached"
      ? SelfMessage.ReachedPopup()
      : SelfMessage.LeftSafePolygon();

/**
 * A tooltip owning its open state, timed by the kit's `delay`/`closeDelay`. The popup is drawn
 * from the first open on, for its fade-out. The trigger is a `<button>` or `<a>`: put it on a
 * disabled button with `focusableWhenDisabled`. While the pointer crosses the safe polygon toward
 * the popup (`traveling`), the kit's closes wait until it leaves the polygon.
 */
export const Self = Html.component({
  name: "Tooltip",
  props: SelfProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    opened: Schema.Boolean,
    traveling: Schema.Boolean,
  }),
  message: SelfMessage,
  restore: false,
}).make({
  init: () => ({ open: false, opened: false, traveling: false }),
  update: {
    RequestedOpenTooltip: ($) =>
      $.props.disabled === true
        ? $.model
        : $.evolve({ open: true, opened: true, traveling: false }),
    RequestedCloseTooltip: ($) =>
      $.model.open && $.model.traveling ? $.model : $.evolve({ open: false, traveling: false }),
    DepartedTrigger: ($) => ($.model.open ? $.evolve({ traveling: true }) : $.model),
    ReachedPopup: ($) => $.evolve({ traveling: false }),
    LeftSafePolygon: ($) =>
      $.model.traveling ? $.evolve({ open: false, traveling: false }) : $.model,
  },
  parts: (p, model) => {
    const tripId = p.id("hover-intent");
    const markTrigger = p.part(["button", "a"], (b) => b.attr("data-hover-intent-trigger", tripId));
    const trackTrip = p.part("div", (b) =>
      b.onMount(
        TrackHoverIntent({
          trigger: attrSelector("data-hover-intent-trigger", tripId),
          group: null,
        }).pipe(Mount.map(fromHoverIntent)),
      ),
    );
    return p.child(KitTooltip, {
      props: {
        open: model.open && p.props.disabled !== true,
        disabled: p.props.disabled,
        delay: OPEN_DELAY_MS,
        closeDelay: CLOSE_GRACE_MS,
        side: p.props.side ?? "top",
        align: p.props.align ?? "center",
        sideOffset: p.props.sideOffset ?? SIDE_OFFSET,
        describesTrigger: p.props.describesTrigger,
      },
      onEmit: {
        RequestedOpen: () => SelfMessage.RequestedOpenTooltip(),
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
          tooltip.open ? trackTrip(tooltip.popup(builder)) : tooltip.popup(builder),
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
