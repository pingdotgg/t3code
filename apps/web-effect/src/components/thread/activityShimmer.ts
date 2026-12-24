import type * as Html from "effect/ui/html/Html";

import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";

/**
 * apps/web ActivityShimmerOverlay: a running label with a light sweeping across it. The sweep
 * pauses whenever the label is off screen.
 */
export function shimmerLabel<M>(h: Html.H<M>, label: string, className = "") {
  return h.span
    .class("relative overflow-hidden whitespace-nowrap", className)
    .onMount(ObserveVisibleAnimation({}))
    .children(
      h.span.class("block truncate").children(label),
      h.span
        .attr("aria-hidden", "true")
        .class("live-activity-focus pointer-events-none absolute inset-y-0 select-none")
        .children(
          h.span
            .class("live-activity-focus-counter block")
            .children(
              h.span.class("live-activity-focus-aligned block text-foreground").children(label),
            ),
        ),
    );
}
