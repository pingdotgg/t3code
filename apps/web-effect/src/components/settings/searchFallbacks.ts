import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

/**
 * apps/web's searchTargetFallbacks: a search result whose row isn't shown lands on the row that
 * leads to it. Each id becomes an invisible anchor over `row`, which the search reveal scrolls to
 * and pulses like the row itself.
 */
export const withSearchFallbacks = <Msg, R>(
  h: Html.H<Msg>,
  row: View.Content<Msg, R>,
  ids: ReadonlyArray<string | false>,
) => {
  const anchors = ids.filter((id): id is string => id !== false);
  // Always wrapped, so the row keeps its element while anchors come and go.
  return h.div.class("relative").children(
    row,
    anchors.map((id) =>
      h.span
        .key(`search-fallback:${id}`)
        .attr("id", id)
        .attr("aria-hidden", "true")
        .class("pointer-events-none absolute inset-0 rounded-xl"),
    ),
  );
};
