import { Command, UiSchema, type Component, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip as KitTooltip, TooltipProvider as KitTooltipProvider } from "effect/ui/kit";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { POPUP_TYPE_RESET, POSITIONER_SLOT, withBaseClass } from "./internal.ts";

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
          withBaseClass(
            h.div.attr("data-slot", POSITIONER_SLOT),
            "pointer-events-none z-[140] max-w-(--available-width) transition-[display,overlay] transition-discrete duration-150 has-[[data-instant]]:duration-0",
          ),
        )
        .children(
          tooltip
            .popup(
              withBaseClass(
                h.div.attr("data-slot", "tooltip-popup"),
                POPUP_TYPE_RESET,
                "pointer-events-auto relative flex origin-(--transform-origin) rounded-md text-xs text-popover-foreground transition-[scale,opacity] duration-150 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)] starting:scale-98 starting:opacity-0 data-closed:scale-98 data-closed:opacity-0 data-instant:duration-0",
                POPUP_VARIANTS[options.variant ?? "default"],
                options.popupClass ?? "",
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
  EnteredWrapper: {},
  LeftWrapper: {},
  PressedWrapper: {},
  CompletedWaitToOpen: {},
  CompletedWaitToClose: {},
});

const WaitToOpen = Command.make("WaitToOpen", { args: {}, mode: "switch" }, () =>
  Effect.as(Effect.sleep(Duration.millis(OPEN_DELAY_MS)), SelfMessage.CompletedWaitToOpen()),
);

const WaitToClose = Command.make("WaitToClose", { args: {}, mode: "switch" }, () =>
  Effect.as(Effect.sleep(Duration.millis(CLOSE_GRACE_MS)), SelfMessage.CompletedWaitToClose()),
);

/**
 * A tooltip owning its open state. The popup is drawn from the first open on, for its fade-out.
 * A `<button>` or `<a>` gets the kit's trigger, so the kit's `delay`/`closeDelay` time it. The
 * kit's trigger refuses any other tag, so a wrapper `<span>`/`<div>` (around a disabled button)
 * gets `anchor` instead: hover timing here, and the kit places the popup by its id.
 */
export const Self = Html.component({
  name: "Tooltip",
  props: SelfProps,
  model: Schema.Struct({ open: Schema.Boolean, opened: Schema.Boolean, hovered: Schema.Boolean }),
  message: SelfMessage,
  restore: false,
}).make({
  init: () => ({ open: false, opened: false, hovered: false }),
  update: {
    RequestedOpenTooltip: ($) =>
      $.props.disabled === true ? $.model : $.evolve({ open: true, opened: true }),
    RequestedCloseTooltip: ($) => $.evolve({ open: false }),
    EnteredWrapper: ($) => {
      const hovered = $.evolve({ hovered: true }).run(Command.interrupt(WaitToClose));
      return $.props.disabled === true || $.model.open ? hovered : hovered.run(WaitToOpen.make({}));
    },
    LeftWrapper: ($) => {
      const left = $.evolve({ hovered: false }).run(Command.interrupt(WaitToOpen));
      return $.model.open ? left.run(WaitToClose.make({})) : left;
    },
    PressedWrapper: ($) => $.evolve({ open: false }).run(Command.interrupt(WaitToOpen)),
    CompletedWaitToOpen: ($) =>
      $.model.hovered && $.props.disabled !== true
        ? $.evolve({ open: true, opened: true })
        : $.model,
    CompletedWaitToClose: ($) => ($.model.hovered ? $.model : $.evolve({ open: false })),
  },
  parts: (p, model) => {
    const anchorId = p.id("anchor");
    const anchor = p.part(["button", "span", "div", "a"], (b) => {
      const placed = b.attr("id", anchorId);
      return b.tag === "button" || b.tag === "a"
        ? placed
        : placed
            .on("pointerenter", SelfMessage.EnteredWrapper())
            .on("pointerleave", SelfMessage.LeftWrapper())
            .on("mousedown", SelfMessage.PressedWrapper());
    });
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
        anchor: anchorId,
      },
      onEmit: {
        RequestedOpen: () => SelfMessage.RequestedOpenTooltip(),
        RequestedClose: () => SelfMessage.RequestedCloseTooltip(),
      },
      parts: (tooltip) => ({
        ...tooltip,
        anchor,
        kept: model.opened || p.props.describesTrigger === true,
      }),
    });
  },
});

const isKitTrigger = <B extends View.PartTarget<"button" | "span" | "a" | "div">>(
  builder: B,
): builder is B & View.PartTarget<"button" | "a"> =>
  "tag" in builder && (builder.tag === "button" || builder.tag === "a");

/** A control builder a trigger can go on, for helpers that take the control ready-made. */
export type TriggerTarget<M> = View.PartTarget<"button" | "span" | "a" | "div"> & View.Content<M>;

/** Applies the trigger to a `<button>`, or to a wrapper `<span>` / `<div>` / `<a>`. */
export type TriggerPart = <B extends View.PartTarget<"button" | "span" | "a" | "div">>(
  builder: B,
) => ReturnType<B["attr"]>;

/**
 * A control with a tooltip (apps/web's `SharedTooltipTrigger`). `render` gets the trigger part to
 * apply to the control's root builder. A disabled button gets no pointer events, so put the
 * trigger on a `span` around it, as apps/web does. `key` is required: two unkeyed tooltips under
 * one component crash it, since each is a child component.
 */
export const Trigger = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string | View.Content<M>;
    readonly render: (trigger: TriggerPart) => View.Content<M>;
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
      // Each part returns the builder it is given, so the result keeps the caller's type.
      const trigger: TriggerPart = (builder) =>
        isKitTrigger(builder) ? tooltip.anchor(tooltip.trigger(builder)) : tooltip.anchor(builder);
      return h.span
        .attr("data-slot", "tooltip-trigger-group")
        .class("contents")
        .children(
          options.render(trigger),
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
