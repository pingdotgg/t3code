import { Command, Component, Mount, Subscription, UiSchema, View } from "effect/ui";
import { Html } from "effect/ui/html";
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
  ClaimHover,
  IsHovered,
  TravelHover,
  watchHover,
  type HoverGroupView,
} from "./HoverGroup.ts";
import { HoverIntent, TrackHoverIntent, attrSelector } from "./hoverIntent.ts";
import { ANCHOR_HIDDEN, POSITIONER_SLOT, mergeClasses, withStyle } from "./internal.ts";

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
    opened: Schema.Boolean,
    triggerId: Schema.NullOr(Schema.String),
    reason: PreviewCardOpenReason,
  },
  ChangedHover: { replaced: Schema.Boolean, held: Schema.Boolean },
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

const claim = (id: string, triggerId: string | null, reason: PreviewCardOpenReason) =>
  ClaimHover.make({ id, delay: 0 }).pipe(
    Command.map((opened) => RootMessage.Claimed({ opened, triggerId, reason })),
  );

const changedHover = (view: HoverGroupView) => RootMessage.ChangedHover(view);

/**
 * ui-kit's `PreviewCard` as one HoverGroup popup, as apps/web's hover cards share its tooltip: it
 * opens by claiming the popup, and a row it gave up while hovered (`waiting`) gets it back. After
 * the pointer leaves the trigger, TrackHoverIntent's verdict decides who has the card next.
 */
export const Root = Html.component({
  name: "HoverIntentPreviewCard",
  props: PreviewCardProps,
  model: Schema.Struct({
    self: Schema.NullOr(Schema.String),
    onTrigger: Schema.Boolean,
    traveling: Schema.Boolean,
    waiting: Schema.NullOr(Schema.String),
    replaced: Schema.Boolean,
  }),
  message: RootMessage,
  events: PreviewCardEvents,
  restore: false,
}).make({
  init: () => ({ self: null, onTrigger: false, traveling: false, waiting: null, replaced: false }),
  update: {
    // A hover that switches triggers arrives in the same pointer event that leaves the old one,
    // before the verdict on that leave: the verdict hands the card over instead.
    RequestedOpenCard: ($, { triggerId, reason, id }) =>
      !$.props.open
        ? $.evolve({ self: id }).run(claim(id, triggerId, reason))
        : reason === "trigger-hover" &&
            triggerId !== ($.props.triggerId ?? null) &&
            ($.model.onTrigger || $.model.traveling)
          ? $.model
          : $.evolve({ onTrigger: reason === "trigger-hover", traveling: false }).emit(
              PreviewCardEvents.RequestedOpen({ triggerId, reason }),
            ),
    Claimed: ($, { opened, triggerId, reason }) =>
      opened
        ? $.evolve({
            onTrigger: reason === "trigger-hover",
            traveling: false,
            waiting: null,
            replaced: false,
          }).emit(PreviewCardEvents.RequestedOpen({ triggerId, reason }))
        : $.evolve({ waiting: triggerId }),
    RequestedCloseCard: ($, { reason }) =>
      $.props.open && ($.model.onTrigger || $.model.traveling) && reason === "trigger-hover"
        ? $.model
        : $.evolve({ onTrigger: false, traveling: false })
            .run(Command.interrupt(ClaimHover))
            .emit(PreviewCardEvents.RequestedClose({ reason })),
    SettledCard: ($, { open }) =>
      $.evolve(open ? {} : { onTrigger: false, traveling: false }).emit(
        PreviewCardEvents.Settled({ open }),
      ),
    // Another popup took over: the card closes, keeping its row's turn. Once the shared popup is
    // free, a row still under the pointer gets the card back, as apps/web's hovered ancestor does.
    ChangedHover: ($, { replaced, held }) =>
      $.props.open && replaced
        ? $.evolve({
            onTrigger: false,
            traveling: false,
            waiting: $.props.triggerId ?? null,
            replaced: true,
          }).emit(PreviewCardEvents.RequestedClose({ reason: "trigger-hover" }))
        : $.model.waiting !== null && !replaced && !held
          ? $.run(
              IsHovered.make({ id: $.model.waiting }).pipe(
                Command.map((hovered) =>
                  RootMessage.FoundHovered({ triggerId: $.model.waiting ?? "", hovered }),
                ),
              ),
            )
          : $.model,
    FoundHovered: ($, { triggerId, hovered }) =>
      $.model.waiting !== triggerId || $.props.open
        ? $.model
        : !hovered || $.model.self === null
          ? $.evolve({ waiting: null })
          : $.run(claim($.model.self, triggerId, "trigger-hover")),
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
        ? $.evolve({ onTrigger: false, traveling: false })
        : $.evolve({ onTrigger: false, traveling: false }).run(
            TravelHover.make({ id: $.model.self, traveling: false }),
          ),
    LeftSafePolygon: ($, { over }) => {
      if (!$.props.open || !($.model.onTrigger || $.model.traveling)) return $.model;
      const left = $.evolve({ onTrigger: over !== null, traveling: false });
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
    // A card another popup took over goes at once, as apps/web's one popup moves to the next.
    const handOff = p.part("div", (b, replaced: boolean) =>
      replaced
        ? b.forward((node) =>
            node.attr("style", withStyle(node.elementAttrs.style, "transition:none")),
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
    return p.child(KitPreviewCard, {
      props: p.props,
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
          popup: View.wrapPart(previewCard.popup, <B extends View.PartTarget<"div">>(builder: B) =>
            active === null
              ? handOff(previewCard.popup(builder), model.replaced)
              : trackTrip(previewCard.popup(builder), active),
          ),
        };
      },
    });
  },
});

/** A trigger link drawn outside the card's `view`, given the card's `open` and popup id. */
export const Trigger = KitPreviewCardTrigger;

/**
 * `Trigger` on any element, such as a whole sidebar card, as apps/web's hover cards open over
 * their row. ui-kit types the trigger as a link but only reads its pointer and focus events.
 */
export const TriggerOn = <E>(
  element: E,
  props: Parameters<typeof KitPreviewCardTrigger>[1]["props"],
): E => KitPreviewCardTrigger({ a: element as never }, { element: element as never, props }) as E;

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
