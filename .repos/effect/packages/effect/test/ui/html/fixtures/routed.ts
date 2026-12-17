/**
 * The routed example: a root that holds the route, a home page, a person
 * page that reads its bio through a query, a search route and a slow page
 * whose provided Layer takes a second to build.
 */
import { Context, Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Head, Query, Route, Router, UiSchema } from "effect/ui"
import { Html, HtmlHead } from "effect/ui/html"

export const AppRoute = Route.union({
  Home: Route.make("/"),
  Person: Route.make("/people/:id", { params: { id: Schema.Number } }),
  Search: Route.make("/search", { search: { q: Schema.String } }),
  Slow: Route.make("/slow"),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type

export const Home = Html.component({
  name: "Home",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title("Home"),
    HtmlHead.meta({ name: "description", content: "Home page" })
  ],
  view: (h) => h.h1("Home")
})

/** Where person pages read their bio. Tests swap in a slow one. */
export class People extends Context.Service<People, {
  readonly bio: (id: number) => Effect.Effect<string>
}>()("test/People") {
  static readonly layer = Layer.succeed(People, {
    bio: (id: number) => Effect.succeed(`Bio of person ${id}`)
  })
}

/** Route data: read on the server, so the page's HTML holds it. */
export class GetBio extends Query.Service<GetBio>()("GetBio", {
  args: { id: Schema.Number },
  success: Schema.String,
  error: Schema.Never,
  staleTime: "30 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.map(People, (people) => ({ id }) => people.bio(id))
  )
}

export const Person = Html.component({
  name: "Person",
  props: Schema.Struct({ id: Schema.Number }),
  model: Schema.Struct({ id: Schema.Number }),
  message: Schema.Never,
  queries: { bio: { query: GetBio, args: ({ props }) => ({ id: props.id }) } }
}).make({
  init: ($) => ({ id: $.props.id }),
  update: ($) => $.model,
  head: ({ model }) => [
    Head.title(`Person ${model.id}`),
    HtmlHead.meta({ name: "description", content: `About person ${model.id}` }),
    HtmlHead.jsonLd({ "@type": "Person", identifier: model.id })
  ],
  view: (h, model) =>
    h.div(
      h.h1(`Person ${model.id}`),
      h.p.attr("id", "bio").children(
        AsyncResult.isSuccess(h.queries.bio) ? h.queries.bio.value : "Loading"
      )
    )
}).pipe(Component.provide(GetBio.layer))

export class SlowData extends Context.Service<SlowData, string>()("test/SlowData") {}

/** A page whose provided Layer takes a second of the TestClock to build. */
export const Slow = Html.component({
  name: "Slow",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [Head.title("Slow")],
  view: (h) => h.h1("Slow")
}).pipe(
  Component.provide(
    Layer.effect(SlowData, Effect.as(Effect.sleep("1 second"), "ready"))
  )
)

export const Message = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  Block: {},
  Guard: {},
  Attempted: { attempt: Schema.Unknown },
  Filter: {}
})

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({
    route: AppRoute,
    blocked: Schema.Boolean,
    guarded: Schema.Boolean,
    attempts: Schema.Array(Schema.Unknown)
  }),
  message: Message
}).make({
  init: ($) => ({
    route: $.props.route,
    blocked: false,
    guarded: false,
    attempts: []
  }),
  update: ($, message) =>
    Message.match(message, {
      ChangedRoute: ({ route }) => ({ ...$.model, route }),
      Block: () => ({ ...$.model, blocked: true }),
      Guard: () => ({ ...$.model, guarded: true }),
      Attempted: ({ attempt }) => ({
        ...$.model,
        attempts: [...$.model.attempts, attempt]
      }),
      Filter: () => $.model
    }),
  subscriptions: ({ model }) => [
    Router.subscription(
      AppRoute,
      model.route,
      (route) => Message.ChangedRoute({ route })
    ),
    model.blocked && Router.blocked("editing"),
    model.guarded &&
    Router.blocked("guard", (attempt) => Message.Attempted({ attempt }))
  ],
  head: () => [
    Head.titleTemplate((title) => `${title} · App`),
    HtmlHead.lang("en"),
    HtmlHead.htmlClass("routed")
  ],
  view: (h, { route }) =>
    h.div(
      h.nav(
        h.a.attr("href", AppRoute.print(AppRoute.Home())).children("Home"),
        h.a.attr("href", AppRoute.print(AppRoute.Person({ params: { id: 1 } })))
          .children("Person 1"),
        h.a.attr(
          "href",
          `${AppRoute.print(AppRoute.Person({ params: { id: 2 } }))}#bio`
        ).children(
          "Person 2 bio"
        ),
        h.a.attr("href", "https://example.com/").children("Elsewhere"),
        h.a.attr("href", AppRoute.print(AppRoute.Slow())).children("Slow"),
        h.button.on("click", Message.Block()).children("Block"),
        h.button.on("click", Message.Guard()).children("Guard"),
        h.form
          .attrs({
            method: "get",
            action: "/search",
            "aria-label": "Search"
          }).children(
            h.input.attrs({ name: "q", value: "ada" }),
            h.button.attr("type", "submit").children("Search")
          ),
        h.form
          .attrs({
            method: "get",
            action: "/search",
            "aria-label": "Filter"
          })
          .on("submit", Message.Filter()).children(
            h.input.attrs({ name: "q", value: "x" }),
            h.button.attr("type", "submit").children("Filter")
          ),
        h.form
          .attrs({
            method: "post",
            action: "/sign-out",
            "aria-label": "Sign out"
          }).children(
            h.button.attr("type", "submit").children("Sign out")
          )
      ),
      AppRoute.match(route, {
        Home: (route) => Home(h, { key: AppRoute.print(route), props: {} }),
        Person: (route) =>
          Person(h, {
            key: AppRoute.print(route),
            props: { id: route.params.id }
          }),
        Search: (route) => h.h1(`Search ${route.search.q}`),
        Slow: (route) => Slow(h, { key: AppRoute.print(route), props: {} }),
        NotFound: () => h.h1("Not found")
      })
    )
})
