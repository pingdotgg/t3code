/**
 * @title Animating navigation with view transitions
 *
 * Slide pages in the direction of navigation with `$.viewTransition`.
 */
import { Schema } from "effect"
import { Router, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { NotePage } from "../fixtures/pages/notes/NotePage.ts"
import { NotesIndex } from "../fixtures/pages/NotesIndex.ts"
import { SearchPage } from "../fixtures/pages/search/SearchPage.ts"
import { AppRoute } from "../fixtures/routes.ts"

type AppRoute = typeof AppRoute.Type

// The direction is app knowledge, so it is a plain function of the route on
// screen and the next one. A navigation that returns no types still animates
// with the browser's default cross-fade. To skip the animation for a pair of
// unrelated pages, don't call `viewTransition` at all.
const directionOf = (from: AppRoute, to: AppRoute): ReadonlyArray<string> => {
  if (from._tag === "Index" && to._tag === "Note") return ["forward"]
  if (from._tag === "Note" && to._tag === "Index") return ["back"]
  return []
}

export const TransitionAppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute }
})

// The same root as `fixtures/App.ts`, cut down to the route. Link clicks,
// back and forward, and `Router.push` from any `update` all arrive as
// `ChangedRoute`, so this one handler animates every navigation. Its Model is
// the route on screen and the message carries the next one, which is all
// `directionOf` needs.
export const TransitionApp = Html.component({
  name: "TransitionApp",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: TransitionAppMessage
}).make({
  init: ($) => ({ route: $.props.route }),
  update: ($, { route }) => $.set({ route }).viewTransition(directionOf($.model.route, route)),
  subscriptions: ({ model }) => [
    Router.subscription(
      AppRoute,
      model.route,
      (route) => TransitionAppMessage.ChangedRoute({ route })
    )
  ],
  view: (h, { route }) =>
    h.main(
      AppRoute.match(route, {
        Index: (route) => NotesIndex(h, { key: AppRoute.printPath(route) }),
        Search: (route) => SearchPage(h, { key: AppRoute.printPath(route), props: { route } }),
        Note: (route) =>
          NotePage(h, {
            key: AppRoute.printPath(route),
            props: { id: route.params.id }
          }),
        NotFound: () => h.h1("Page not found")
      })
    )
})

// The stylesheet picks the animation by type with
// `:active-view-transition-type(...)`:
//
//   :root:active-view-transition-type(forward)::view-transition-new(root) {
//     animation-name: slide-in-from-right;
//   }
//   :root:active-view-transition-type(back)::view-transition-new(root) {
//     animation-name: slide-in-from-left;
//   }
//
// Any component can animate its own updates the same way, not only the root.
// A board that switches between a grid and a list returns
// `$.evolve({ layout }).viewTransition(["layout"])` from that handler and gives
// each card a `viewTransitionName` with the note's id in it, so the browser
// morphs every card from its old box to its new one. Leave fast updates, such
// as typing in a filter field, without a transition so input never lags.
