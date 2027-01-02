import * as Stream from "effect/Stream";
import type * as View from "effect/ui/View";
import * as Subscription from "effect/ui/Subscription";
import type * as Html from "effect/ui/html/Html";

/** Each fold with the search targets (row ids) inside it. */
export type FoldTargets<Fold extends string> = ReadonlyArray<
  readonly [fold: Fold, targets: ReadonlyArray<string>]
>;

/** The folds holding the row a settings search jumped to. */
export const foldsHoldingTarget = <Fold extends string>(
  searchTarget: string | undefined,
  folds: FoldTargets<Fold>,
): ReadonlyArray<Fold> =>
  searchTarget === undefined
    ? []
    : folds.filter(([, targets]) => targets.includes(searchTarget)).map(([fold]) => fold);

/**
 * apps/web's folds watch every search jump, not just the first: keyed by the target, a repeat jump
 * to the same row reopens a fold the user closed since.
 */
export const openFoldsOnSearchJump = <Fold extends string, Msg>(
  searchTarget: string | undefined,
  folds: FoldTargets<Fold>,
  opened: (fold: Fold) => Msg,
) => {
  const hit = foldsHoldingTarget(searchTarget, folds);
  return (
    hit.length > 0 &&
    Subscription.make(`search-jump:${searchTarget}`, Stream.fromIterable(hit.map(opened)))
  );
};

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
