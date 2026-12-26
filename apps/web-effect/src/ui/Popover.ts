import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { Popover as KitPopover, type PopoverEvents } from "effect/ui/kit";
import * as Dismissal from "effect/ui/kit/Dismissal";

import {
  POPUP_SURFACE,
  POPUP_TRANSITION,
  ANCHOR_HIDDEN,
  POSITIONER_SLOT,
  mergeClasses,
  POPUP_SIDE_OFFSET,
} from "./internal.ts";

// apps/web's popover.tsx look over ui-kit's `Popover`, which anchors the popup to its trigger and
// owns dismissal, focus and ARIA. Stack the trigger on a Button: `Button(h, { element: popover.trigger(...) })`.

/** ui-kit's `Popover`, 4px from its trigger unless `sideOffset` says otherwise. */
export const Root = <Msg, RV = never, RF = never>(
  h: View.HelperBase<Msg, unknown>,
  options: Parameters<typeof KitPopover<Msg, RV, RF>>[1],
) =>
  KitPopover<Msg, RV, RF>(h, {
    ...options,
    props: { ...options.props, sideOffset: options.props.sideOffset ?? POPUP_SIDE_OFFSET },
  });

export type PopoverParts = Component.Headless.Parts<typeof KitPopover>;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: { readonly onOpen: () => M | undefined; readonly onClose: () => M | undefined },
  ) =>
  (event: PopoverEvents): M | undefined =>
    event._tag === "RequestedOpen"
      ? handlers.onOpen()
      : event._tag === "RequestedClose"
        ? handlers.onClose()
        : undefined;

/** The positioned popup. `padding: "none"` is for content that draws its own sections. */
export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  popover: Pick<PopoverParts, "portal" | "positioner" | "popup">,
  options: {
    readonly padding?: "default" | "none" | undefined;
    /** Layout only, such as a width. */
    readonly popupClass?: string | undefined;
    /** Attributes on the popup itself, such as an `aria-label` when it has no Title. */
    readonly popupAttributes?: Readonly<Record<string, string>> | undefined;
    readonly children: C;
  },
) =>
  popover.portal(h.div)?.children(
    popover
      .positioner(
        h.div
          .attr("data-slot", POSITIONER_SLOT)
          .class(mergeClasses("z-[130] outline-none", ANCHOR_HIDDEN)),
      )
      .children(
        popover
          .popup(
            h.div
              .attrs(options.popupAttributes ?? {})
              .attr("data-slot", "popover-popup")
              .class(
                mergeClasses(
                  POPUP_SURFACE,
                  POPUP_TRANSITION,
                  "relative max-h-(--available-height) max-w-(--available-width) overflow-y-auto [-webkit-app-region:no-drag] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
                  options.padding === "none" ? "" : "px-4 py-4",
                  options.popupClass ?? "",
                ),
              ),
          )
          .children(options.children),
      ),
  ) ?? null;

export const Title = <M>(h: Html.H<M>, popover: Pick<PopoverParts, "title">) =>
  popover.title(
    h.h2
      .attr("data-slot", "popover-title")
      .class(mergeClasses("text-sm font-semibold leading-none")),
  );

export const Description = <M>(h: Html.H<M>, popover: Pick<PopoverParts, "description">) =>
  popover.description(
    h.p
      .attr("data-slot", "popover-description")
      .class(mergeClasses("text-xs text-muted-foreground")),
  );

/**
 * A press outside a popup's content and outside `insideSelector`, such as the field it completes,
 * for a popup that is not its trigger's. Mount it on an element inside the popup.
 */
export const TrackOutsidePress = (insideSelector: string) =>
  Dismissal.TrackDismissal({ insideSelector, reasons: ["outside-press"] });
