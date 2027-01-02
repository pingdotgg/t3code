import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as View from "effect/ui/View";
import * as Html from "effect/ui/html/Html";
import {
  PreviewCard as KitPreviewCard,
  PreviewCardDismissReason,
  PreviewCardEvents,
  PreviewCardOpenReason,
  PreviewCardProps,
  PreviewCardTrigger as KitPreviewCardTrigger,
} from "effect/ui/kit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ClaimHoverOver,
  IsHovered,
  TravelHover,
  watchHover,
  type HoverGroupView,
} from "./HoverGroup.ts";
import { HoverIntent, TrackHoverIntent, attrSelector } from "./hoverIntent.ts";
import { ANCHOR_HIDDEN, POSITIONER_SLOT, mergeClasses, withStyle } from "./internal.ts";
import { popupClass, type TooltipVariant } from "./Tooltip.ts";

// apps/web's preview-card.tsx look over ui-kit's `PreviewCard`, which opens on hover or focus of
// its trigger link. Draw the link with `previewCard.trigger({ element: h.a... })`.

const RootMessage = UiSchema.TaggedEnum({
  RequestedOpenCard: {
    triggerId: Schema.NullOr(Schema.String),
    reason: PreviewCardOpenReason,
    id: Schema.String,
  },
  RequestedCloseCard: { reason: PreviewCardDismissReason },
  SettledCard: { open: Schema.Boolean },
  Claimed: {
    outcome: Schema.Literals(["opened", "held", "left"]),
    triggerId: Schema.NullOr(Schema.String),
    reason: PreviewCardOpenReason,
  },
  ChangedHover: { replaced: Schema.Boolean, held: Schema.Boolean, queued: Schema.Boolean },
  FoundHovered: { triggerId: Schema.String, hovered: Schema.Boolean },
  DepartedTrigger: {},
  ReachedPopup: {},
  LeftSafePolygon: { over: Schema.NullOr(Schema.String) },
});

// The kit's own close requests carry an Escape's or outside press's reason, so `Dismissed` is moot.
const fromHoverIntent = (intent: HoverIntent) =>
  intent._tag === "Departed"
    ? RootMessage.DepartedTrigger()
    : intent._tag === "Reached"
      ? RootMessage.ReachedPopup()
      : intent._tag === "Left"
        ? RootMessage.LeftSafePolygon({ over: intent.over })
        : Component.noop;

// apps/web's shared tooltip: open 600ms after the pointer rests on a trigger, unless warm.
const OPEN_DELAY_MS = 600;

const claim = (
  id: string,
  triggerId: string | null,
  reason: PreviewCardOpenReason,
  delay: number,
) =>
  ClaimHoverOver.make({ id, delay, over: reason === "trigger-hover" ? triggerId : null }).pipe(
    Command.map((outcome) => RootMessage.Claimed({ outcome, triggerId, reason })),
  );

const RootProps = Schema.Struct({
  ...PreviewCardProps.fields,
  /** Milliseconds a hover rests on a trigger before the card opens when the popup is cold. */
  delay: Schema.optional(Schema.Number),
});

const changedHover = (view: HoverGroupView) => RootMessage.ChangedHover(view);

/**
 * ui-kit's `PreviewCard` as one HoverGroup popup, as apps/web's hover cards share its tooltip: it
 * opens by claiming the popup, and a row it gave up while hovered (`waiting`) gets it back. After
 * the pointer leaves the trigger, TrackHoverIntent's verdict decides who has the card next.
 */
export const Root = Html.component({
  name: "HoverIntentPreviewCard",
  props: RootProps,
  model: Schema.Struct({
    self: Schema.NullOr(Schema.String),
    onTrigger: Schema.Boolean,
    traveling: Schema.Boolean,
    waiting: Schema.NullOr(Schema.String),
    replaced: Schema.Boolean,
    queued: Schema.Boolean,
  }),
  message: RootMessage,
  events: PreviewCardEvents,
  restore: false,
}).make({
  init: () => ({
    self: null,
    onTrigger: false,
    traveling: false,
    waiting: null,
    replaced: false,
    queued: false,
  }),
  update: {
    // A hover that switches triggers arrives in the same pointer event that leaves the old one,
    // before the verdict on that leave: the verdict hands the card over instead. A verdict reached
    // before the enter, as the pointer crossed the gap between rows, closes the card, so the row
    // waits its turn: it gets the card once the popup is free, if the pointer is still on it.
    RequestedOpenCard: ($, { triggerId, reason, id }) =>
      !$.props.open
        ? $.evolve({ self: id }).run(
            claim(
              id,
              triggerId,
              reason,
              reason === "trigger-hover" ? ($.props.delay ?? OPEN_DELAY_MS) : 0,
            ),
          )
        : reason === "trigger-hover" &&
            triggerId !== ($.props.triggerId ?? null) &&
            ($.model.onTrigger || $.model.traveling)
          ? $.evolve({ waiting: triggerId })
          : $.evolve({ onTrigger: reason === "trigger-hover", traveling: false }).emit(
              PreviewCardEvents.RequestedOpen({ triggerId, reason }),
            ),
    Claimed: ($, { outcome, triggerId, reason }) =>
      outcome === "opened"
        ? $.evolve({
            onTrigger: reason === "trigger-hover",
            traveling: false,
            waiting: null,
            replaced: false,
          }).emit(PreviewCardEvents.RequestedOpen({ triggerId, reason }))
        : outcome === "held"
          ? $.evolve({ waiting: triggerId })
          : $.model,
    RequestedCloseCard: ($, { reason }) =>
      $.props.open && ($.model.onTrigger || $.model.traveling) && reason === "trigger-hover"
        ? $.model
        : $.evolve({ onTrigger: false, traveling: false })
            .run(Command.interrupt(ClaimHoverOver))
            .emit(PreviewCardEvents.RequestedClose({ reason })),
    SettledCard: ($, { open }) =>
      $.evolve(open ? {} : { onTrigger: false, traveling: false }).emit(
        PreviewCardEvents.Settled({ open }),
      ),
    // Another popup took over: the card closes, keeping its row's turn. Once the shared popup is
    // free, a row still under the pointer gets the card back, as apps/web's hovered ancestor does.
    ChangedHover: ($, { replaced, held, queued }) =>
      $.props.open && replaced
        ? $.evolve({
            onTrigger: false,
            traveling: false,
            waiting: $.props.triggerId ?? null,
            replaced: true,
            queued,
          }).emit(PreviewCardEvents.RequestedClose({ reason: "trigger-hover" }))
        : $.model.waiting !== null && !replaced && !held
          ? $.evolve({ queued }).run(
              IsHovered.make({ id: $.model.waiting }).pipe(
                Command.map((hovered) =>
                  RootMessage.FoundHovered({ triggerId: $.model.waiting ?? "", hovered }),
                ),
              ),
            )
          : $.evolve({ queued }),
    FoundHovered: ($, { triggerId, hovered }) =>
      $.model.waiting !== triggerId || $.props.open
        ? $.model
        : !hovered || $.model.self === null
          ? $.evolve({ waiting: null })
          : $.run(claim($.model.self, triggerId, "trigger-hover", 0)),
    DepartedTrigger: ($) =>
      !$.props.open
        ? $.model
        : $.model.self === null
          ? $.evolve({ onTrigger: false, traveling: true })
          : $.evolve({ onTrigger: false, traveling: true }).run(
              TravelHover.make({ id: $.model.self, traveling: true }),
            ),
    ReachedPopup: ($) =>
      $.model.self === null
        ? $.evolve({ onTrigger: false, traveling: false, waiting: null })
        : $.evolve({ onTrigger: false, traveling: false, waiting: null }).run(
            TravelHover.make({ id: $.model.self, traveling: false }),
          ),
    LeftSafePolygon: ($, { over }) => {
      if (!$.props.open || !($.model.onTrigger || $.model.traveling)) return $.model;
      const left = $.evolve({
        onTrigger: over !== null,
        traveling: false,
        waiting: over === null ? $.model.waiting : null,
      });
      return over === null
        ? left.emit(PreviewCardEvents.RequestedClose({ reason: "trigger-hover" }))
        : over === ($.props.triggerId ?? null)
          ? left
          : left.emit(
              PreviewCardEvents.RequestedOpen({ triggerId: over, reason: "trigger-hover" }),
            );
    },
  },
  // Only a card that shows or waits listens, to its own view of the shared popup.
  subscriptions: ({ model, props }) =>
    model.self === null || !(props.open || model.waiting !== null)
      ? []
      : [
          Subscription.make("hover-group", [model.self, props.open] as const, ([id, showing]) =>
            watchHover(id, showing).pipe(Stream.map(changedHover)),
          ),
        ],
  parts: (p, model) => {
    const hoverId = p.id("hover-intent");
    // A card another popup took over goes at once, as apps/web's one popup moves to the next. It
    // hides as soon as it learns, not when its parent closes it: the kit keeps a closed card opaque
    // until its exit starts, a frame the next popup can already show in. One that closes while
    // another waits for the shared popup goes at once too.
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
    const trackTrip = p.part("div", (b, trigger: string) =>
      b.onMount(
        TrackHoverIntent({
          trigger: attrSelector("id", trigger),
          group: "data-preview-card-trigger",
          submenu: false,
          hoverId,
        }).pipe(Mount.map(fromHoverIntent)),
      ),
    );
    const { delay: _delay, ...kitProps } = p.props;
    return p.child(KitPreviewCard, {
      props: kitProps,
      onEmit: {
        RequestedOpen: ({ triggerId, reason }) =>
          RootMessage.RequestedOpenCard({ triggerId, reason, id: hoverId }),
        RequestedClose: ({ reason }) => RootMessage.RequestedCloseCard({ reason }),
        Settled: ({ open }) => RootMessage.SettledCard({ open }),
      },
      parts: (previewCard) => {
        const active = previewCard.open ? previewCard.triggerId : null;
        return {
          ...previewCard,
          // The HoverGroup times the opening, so the kit asks at once.
          trigger: View.wrapPart(
            previewCard.trigger,
            <B extends View.PartTarget<"a">>(options: {
              readonly element: B;
              readonly delay?: number | undefined;
              readonly closeDelay?: number | undefined;
            }) => previewCard.trigger({ ...options, delay: 0 }),
          ),
          popup: View.wrapPart(previewCard.popup, <B extends View.PartTarget<"div">>(builder: B) =>
            handOff(
              active === null
                ? previewCard.popup(builder)
                : trackTrip(previewCard.popup(builder), active),
              model.replaced || (active === null && model.queued),
            ),
          ),
        };
      },
    });
  },
});

/**
 * A trigger link drawn outside the card's `view`, given the card's `open` and popup id. The card's
 * `delay` and the HoverGroup time its opening, so a `delay` here is ignored.
 */
export const Trigger: typeof KitPreviewCardTrigger = (h, options) =>
  KitPreviewCardTrigger(h, { ...options, props: { ...options.props, delay: 0 } });

/**
 * `Trigger` on any element, such as a whole sidebar card, as apps/web's hover cards open over
 * their row. ui-kit types the trigger as a link but only reads its pointer and focus events.
 */
export const TriggerOn = <E>(
  element: E,
  props: Parameters<typeof KitPreviewCardTrigger>[1]["props"],
): E => Trigger({ a: element as never }, { element: element as never, props }) as E;

export type PreviewCardParts = Component.Headless.Parts<typeof KitPreviewCard>;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: { readonly onOpen: () => M | undefined; readonly onClose: () => M | undefined },
  ) =>
  (event: PreviewCardEvents): M | undefined =>
    event._tag === "RequestedOpen"
      ? handlers.onOpen()
      : event._tag === "RequestedClose"
        ? handlers.onClose()
        : undefined;

export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  previewCard: Pick<PreviewCardParts, "portal" | "positioner" | "popup">,
  options: {
    /** Layout only, such as a width. */
    readonly popupClass?: string | undefined;
    readonly children: C;
  },
) =>
  previewCard
    .portal(h.div)
    ?.children(
      previewCard
        .positioner(
          h.div
            .attr("data-slot", POSITIONER_SLOT)
            .class(mergeClasses("z-[140] max-w-(--available-width)", ANCHOR_HIDDEN)),
        )
        .children(
          previewCard
            .popup(
              h.div
                .attr("data-slot", "preview-card-popup")
                .class(
                  mergeClasses(
                    "w-64 origin-(--transform-origin) rounded-lg border border-border bg-popover p-3 text-sm text-popover-foreground shadow-lg outline-none transition-[scale,opacity] duration-150 data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0",
                    options.popupClass ?? "",
                  ),
                ),
            )
            .children(options.children),
        ),
    ) ?? null;

/**
 * A tooltip's look on a card anchored to a node the app doesn't draw, such as a link in rendered
 * markdown, which can't take a tooltip's trigger part.
 */
export const TooltipContent = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  previewCard: Pick<PreviewCardParts, "portal" | "positioner" | "popup">,
  options: {
    readonly children: C;
    readonly variant?: TooltipVariant | undefined;
    /** Layout only, such as a width. */
    readonly popupClass?: string | undefined;
  },
) =>
  previewCard.portal(h.div)?.children(
    previewCard
      .positioner(
        h.div
          .attr("data-slot", POSITIONER_SLOT)
          .class(
            mergeClasses("pointer-events-none z-[140] max-w-(--available-width)", ANCHOR_HIDDEN),
          ),
      )
      .children(
        previewCard
          .popup(
            h.div
              .attr("data-slot", "tooltip-popup")
              .class(
                mergeClasses(popupClass(options.variant ?? "default"), options.popupClass ?? ""),
              ),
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
      ),
  ) ?? null;
