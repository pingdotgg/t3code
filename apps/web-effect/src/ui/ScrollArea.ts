import type { Component } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { ScrollArea as KitScrollArea } from "@effect/ui-kit";

import { withBaseClass } from "./internal.ts";

// apps/web's scroll-area.tsx look over ui-kit's `ScrollArea`: a native scroller with thin overlay
// scrollbars that fade in while hovering or scrolling (a one-shot opacity transition).

export const Root = KitScrollArea;

export type ScrollAreaParts = Component.Headless.Parts<typeof KitScrollArea>;

/** The outer box; size it with layout classes (`h-64`, `flex-1`…). */
export const Area = <M>(h: Html.H<M>, scrollArea: Pick<ScrollAreaParts, "root">) =>
  scrollArea.root(
    withBaseClass(
      h.div.attr("data-slot", "scroll-area"),
      "relative size-full min-h-0 overflow-hidden",
    ),
  );

/** The scrolling element; its native scrollbar is hidden in favour of `Scrollbar`. */
export const Viewport = <M>(h: Html.H<M>, scrollArea: Pick<ScrollAreaParts, "viewport">) =>
  scrollArea.viewport(
    withBaseClass(
      h.div.attr("data-slot", "scroll-area-viewport"),
      "h-full max-h-[inherit] overflow-auto overscroll-contain rounded-[inherit] outline-none [-ms-overflow-style:none] [scrollbar-width:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-scrollbar]:hidden",
    ),
  );

export const Content = <M>(h: Html.H<M>, scrollArea: Pick<ScrollAreaParts, "content">) =>
  scrollArea.content(withBaseClass(h.div.attr("data-slot", "scroll-area-content"), "min-w-full"));

export const Thumb = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.div.attr("data-slot", "scroll-area-thumb"),
    "relative flex-1 rounded-full bg-muted-foreground/30 transition-colors hover:bg-muted-foreground/45",
  );

/** A thin overlay scrollbar with its thumb; `undefined` while there's nothing to scroll. */
export const Scrollbar = <M>(
  h: Html.H<M>,
  scrollArea: Pick<ScrollAreaParts, "scrollbar">,
  options: { readonly orientation?: "vertical" | "horizontal" | undefined } = {},
) =>
  scrollArea.scrollbar({
    element: withBaseClass(
      h.div.attr("data-slot", "scroll-area-scrollbar"),
      "m-px flex opacity-0 transition-opacity delay-300 data-hovering:opacity-100 data-hovering:delay-0 data-scrolling:opacity-100 data-scrolling:delay-0 data-[orientation=horizontal]:h-1.5 data-[orientation=horizontal]:flex-col data-[orientation=vertical]:w-1.5",
    ),
    thumb: Thumb(h),
    orientation: options.orientation,
  });
