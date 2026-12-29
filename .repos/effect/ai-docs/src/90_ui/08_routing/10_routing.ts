/**
 * @title Mounting a routed app
 *
 * Typed routes, per-page head, and search state in the URL with
 * `Router.patchSearch`.
 */
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
// This is the browser entry module. The routing code lives in the fixtures,
// laid out as in a real app. Read them in this order:
//
// - `fixtures/routes.ts`: the `Route.union`. It has its own file because
//   pages import it to print links and `App` imports the pages.
// - `fixtures/App.ts`: the root. It holds the route in its Model, follows it
//   with `Router.subscription`, picks the page with `AppRoute.match` keyed by
//   `printPath`, and sets the title template and `lang` in its `head`.
// - `fixtures/pages/NotesIndex.ts`: a page that sets its title and a meta
//   tag, and links with `AppRoute.Note.href(...)`. Plain anchors are enough,
//   the browser Router intercepts clicks on URLs the routes parse.
// - `fixtures/pages/search/SearchPage.ts`: URL state. The page takes its whole
//   route as props, reads the text, order and page number from
//   `route.search`, and writes them with `Router.patchSearch`. No Model holds
//   a copy, so a link or a reload shows the same results.
import { App } from "../fixtures/App.ts"
import { AppRoute } from "../fixtures/routes.ts"

// `Router.props(AppRoute)` reads the root's `{ route }` from the Router when
// it mounts. It dies if the URL doesn't parse, which the `/*` catch-all
// route rules out, so always end the union with one.
//
// `BrowserRouter.layer` provides the `Router` and every navigation Command,
// including the `PatchSearch` the search page requires. Use `layerHash` for
// static hosting without server-side rewrites. After a navigation it scrolls,
// moves focus and announces the new page title to screen readers, so give a
// loading state a real title too.
//
// Only the platform Layers are provided here. Each page provides its own
// domain Layers with `Component.provide`, so the entry module stays small.
const Main = BrowserHost.mount(
  App,
  Router.props(AppRoute),
  document.getElementById("app")!
).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute }),
    FetchHttpClient.layer
  ])
)

Layer.launch(Main).pipe(Effect.runFork)
