import type { Component, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
  PreviewCard as KitPreviewCard,
  PreviewCardTrigger as KitPreviewCardTrigger,
  type PreviewCardEvents,
} from "effect/ui/kit";

import { ANCHOR_HIDDEN, POSITIONER_SLOT, mergeClasses } from "./internal.ts";

// apps/web's preview-card.tsx look over ui-kit's `PreviewCard`, which opens on hover or focus of
// its trigger link. Draw the link with `previewCard.trigger({ element: h.a... })`.

export const Root = KitPreviewCard;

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
