/**
 * @title Hydrating server-rendered pages
 *
 * Hydrate server-rendered pages in the browser with `HtmlHydrate.hydrate`.
 */
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Router } from "effect/ui"
import { BrowserRouter, HtmlHydrate } from "effect/ui/html"
import { App } from "../fixtures/App.ts"
import { AppRoute } from "../fixtures/routes.ts"

// The state the server embedded with `HtmlServer.serializeState`.
const state = JSON.parse(document.getElementById("state")!.textContent!)

// `hydrate` takes the place of `BrowserHost.mount`, so only a server-rendered
// app carries hydration code. Pass the same component and the same props the
// server rendered with. `Router.props` reads the route from the browser's URL,
// which is the URL the server rendered, so both sides agree without shipping
// the props. A root whose props the client can't rebuild is rendered with
// `includeProps: true` and hydrated with `HtmlHydrate.decodeProps(App, state)`.
//
// Each instance adopts its server Model, query results and DOM nodes. The
// shipped query results aren't fetched again.
const Main = HtmlHydrate.hydrate(
  App,
  Router.props(AppRoute),
  document.getElementById("app")!,
  state
).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute }),
    FetchHttpClient.layer
  ])
)

// A Layer that can never be ready on the server, such as a WebSocket feed, is
// kept off it with `Component.provide(C, layer, { server: false })`. The
// server renders that child's `fallback` and the browser builds it fresh.
//
// Clicks and submits made before an instance adopts are dropped (typed field
// values are kept). If that matters, record them with a capture-phase
// listener from an inline script, remove it, hydrate with `hydrateEffect`,
// and replay what is still connected after `yield* root.adopted`.
Layer.launch(Main).pipe(Effect.runFork)
