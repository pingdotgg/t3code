import { Component, Mount, UiSchema, View } from "effect/ui";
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

import { HoverIntent, TrackHoverIntent, attrSelector } from "./hoverIntent.ts";
import { ANCHOR_HIDDEN, POSITIONER_SLOT, mergeClasses } from "./internal.ts";

// apps/web's preview-card.tsx look over ui-kit's `PreviewCard`, which opens on hover or focus of
// its trigger link. Draw the link with `previewCard.trigger({ element: h.a... })`.

const RootMessage = UiSchema.TaggedEnum({
  RequestedOpenCard: { triggerId: Schema.NullOr(Schema.String), reason: PreviewCardOpenReason },
  RequestedCloseCard: { reason: PreviewCardDismissReason },
  SettledCard: { open: Schema.Boolean },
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

/**
 * ui-kit's `PreviewCard` with apps/web's hover intent: once the pointer leaves the card's trigger
 * (`onTrigger`), TrackHoverIntent's verdict decides. On its way (`traveling`), crossed triggers
 * and the kit's hover closes wait; leaving the polygon hands the card over or closes it.
 */
export const Root = Html.component({
  name: "HoverIntentPreviewCard",
  props: PreviewCardProps,
  model: Schema.Struct({ onTrigger: Schema.Boolean, traveling: Schema.Boolean }),
  message: RootMessage,
  events: PreviewCardEvents,
  restore: false,
}).make({
  init: () => ({ onTrigger: false, traveling: false }),
  update: {
    // A hover that switches triggers arrives in the same pointer event that leaves the old one,
    // before the verdict on that leave: the verdict hands the card over instead.
    RequestedOpenCard: ($, { triggerId, reason }) =>
      $.props.open &&
      reason === "trigger-hover" &&
      triggerId !== ($.props.triggerId ?? null) &&
      ($.model.onTrigger || $.model.traveling)
        ? $.model
        : $.evolve({ onTrigger: reason === "trigger-hover", traveling: false }).emit(
            PreviewCardEvents.RequestedOpen({ triggerId, reason }),
          ),
    RequestedCloseCard: ($, { reason }) =>
      $.props.open && ($.model.onTrigger || $.model.traveling) && reason === "trigger-hover"
        ? $.model
        : $.evolve({ onTrigger: false, traveling: false }).emit(
            PreviewCardEvents.RequestedClose({ reason }),
          ),
    SettledCard: ($, { open }) =>
      $.evolve(open ? {} : { onTrigger: false, traveling: false }).emit(
        PreviewCardEvents.Settled({ open }),
      ),
    DepartedTrigger: ($) =>
      $.props.open ? $.evolve({ onTrigger: false, traveling: true }) : $.model,
    ReachedPopup: ($) => $.evolve({ onTrigger: false, traveling: false }),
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
  parts: (p) => {
    const trackTrip = p.part("div", (b, trigger: string) =>
      b.onMount(
        TrackHoverIntent({
          trigger: attrSelector("id", trigger),
          group: "data-preview-card-trigger",
          submenu: false,
        }).pipe(Mount.map(fromHoverIntent)),
      ),
    );
    return p.child(KitPreviewCard, {
      props: p.props,
      onEmit: {
        RequestedOpen: ({ triggerId, reason }) =>
          RootMessage.RequestedOpenCard({ triggerId, reason }),
        RequestedClose: ({ reason }) => RootMessage.RequestedCloseCard({ reason }),
        Settled: ({ open }) => RootMessage.SettledCard({ open }),
      },
      parts: (previewCard) => {
        const active = previewCard.open ? previewCard.triggerId : null;
        return {
          ...previewCard,
          popup: View.wrapPart(previewCard.popup, <B extends View.PartTarget<"div">>(builder: B) =>
            active === null
              ? previewCard.popup(builder)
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
