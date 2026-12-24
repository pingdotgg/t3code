import type * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import { ScrollArea as KitScrollArea } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// apps/web's scroll-area.tsx look over ui-kit's `ScrollArea`: a native scroller with thin overlay
// scrollbars that fade in while hovering or scrolling (a one-shot opacity transition).

export const Root = KitScrollArea;

export type ScrollAreaParts = Component.Headless.Parts<typeof KitScrollArea>;

/** The outer box; size it with layout classes (`h-64`, `flex-1`…). */
export const Area = <M>(h: Html.H<M>, scrollArea: Pick<ScrollAreaParts, "root">) =>
  scrollArea.root(
    h.div
      .attr("data-slot", "scroll-area")
      .class(mergeClasses("relative size-full min-h-0 overflow-hidden")),
  );

/** The scrolling element; its native scrollbar is hidden in favour of `Scrollbar`. */
export const Viewport = <M>(h: Html.H<M>, scrollArea: Pick<ScrollAreaParts, "viewport">) =>
  scrollArea.viewport(
    h.div
      .attr("data-slot", "scroll-area-viewport")
      .class(
        mergeClasses(
          "h-full max-h-[inherit] overflow-auto overscroll-contain rounded-[inherit] outline-none [-ms-overflow-style:none] [scrollbar-width:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-scrollbar]:hidden",
        ),
      ),
  );

/**
 * apps/web's `scrollFade`: the viewport's edges fade where more content is scrolled away, from the
 * kit's `--scroll-area-overflow-*` lengths. Add it to `Viewport`.
 */
export const FADE =
  "mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] scroll-p-[var(--fade-size)] focus-visible:mask-none [--fade-size:1.5rem]";

export const Content = <M>(h: Html.H<M>, scrollArea: Pick<ScrollAreaParts, "content">) =>
  scrollArea.content(
    h.div.attr("data-slot", "scroll-area-content").class(mergeClasses("min-w-full")),
  );

export const Thumb = <M>(h: Html.H<M>) =>
  h.div
    .attr("data-slot", "scroll-area-thumb")
    .class(
      mergeClasses(
        "relative flex-1 rounded-full bg-muted-foreground/30 transition-colors hover:bg-muted-foreground/45",
      ),
    );

/** A thin overlay scrollbar with its thumb; `undefined` while there's nothing to scroll. */
export const Scrollbar = <M>(
  h: Html.H<M>,
  scrollArea: Pick<ScrollAreaParts, "scrollbar">,
  options: { readonly orientation?: "vertical" | "horizontal" | undefined } = {},
) =>
  scrollArea.scrollbar({
    element: h.div
      .attr("data-slot", "scroll-area-scrollbar")
      .class(
        mergeClasses(
          "m-px flex opacity-0 transition-opacity delay-300 data-hovering:opacity-100 data-hovering:delay-0 data-scrolling:opacity-100 data-scrolling:delay-0 data-[orientation=horizontal]:h-1.5 data-[orientation=horizontal]:flex-col data-[orientation=vertical]:w-1.5",
        ),
      ),
    thumb: Thumb(h),
    orientation: options.orientation,
  });
